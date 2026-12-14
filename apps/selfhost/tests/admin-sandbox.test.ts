import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import {
  BridgeConnectError,
  createSandboxBridge,
  formatDeadLetterLine,
  listDeadLetters,
  parseDeadLetterArgs,
  parseReplayArgs,
  replayDeadLetter,
  replayRows,
  runAdminQueueStatus,
  runSandboxList,
  runSandboxReclaim,
  type DeadLetterRow,
  type SandboxBridge,
} from "../bin/admin";
import { diagnoseSelfHost } from "../src/admin/doctor";
import { parseSelfHostConfig, type SelfHostConfig } from "../src/config";
import { SelfHostD1Database } from "../src/d1/client";
import { createTestD1Pair } from "./helpers/d1-pair";

const MIGRATION_DIR = join(import.meta.dir, "../../../pkgs/db/drizzle");
const migrationFile = readdirSync(MIGRATION_DIR)
  .filter((name) => name.includes("queue-delivery") && name.endsWith(".sql"))
  .sort()[0];
if (!migrationFile) throw new Error("queue_delivery migration not found");
const QUEUE_DELIVERY_SQL = readFileSync(join(MIGRATION_DIR, migrationFile), "utf8");
const SETUP_SQL =
  QUEUE_DELIVERY_SQL +
  "\nCREATE TABLE api_command (id TEXT PRIMARY KEY, status TEXT NOT NULL, last_error_code TEXT, last_error_message TEXT);\n";

const LOCAL_MIGRATION_NAMES = readdirSync(MIGRATION_DIR)
  .filter((name) => name.endsWith(".sql") && !name.startsWith("."))
  .sort();

function freshDb(): { db: SelfHostD1Database; close: () => void } {
  const { client, close } = createTestD1Pair({ setupSql: SETUP_SQL });
  return { db: client, close };
}

async function seedRow(
  db: SelfHostD1Database,
  row: { id: string; queueName?: string; state: string; attempts: number; visibleAt: number },
  payload: string = "{}",
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO queue_delivery
         (id, queue_name, payload, state, attempts, visible_at, last_error, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      row.id,
      row.queueName ?? "api-command",
      payload,
      row.state,
      row.attempts,
      row.visibleAt,
      null,
      row.visibleAt,
      row.visibleAt,
    )
    .run();
}

function getRow(db: SelfHostD1Database, id: string): Promise<Record<string, unknown> | null> {
  return db.prepare("SELECT * FROM queue_delivery WHERE id = ?").bind(id).first();
}

describe("admin queue ops", () => {
  test("queue-status groups by queue_name/state", async () => {
    const { db, close } = freshDb();
    await seedRow(db, { id: "p1", state: "pending", attempts: 0, visibleAt: 1000 });
    await seedRow(db, { id: "p2", state: "pending", attempts: 1, visibleAt: 2000 });
    await seedRow(db, { id: "d1", state: "dead", attempts: 5, visibleAt: 50 });
    const rows = await runAdminQueueStatus(db);
    expect(rows).toEqual([
      { queueName: "api-command", state: "pending", count: 2, oldest: 1000 },
      { queueName: "api-command", state: "dead", count: 1, oldest: 50 },
    ]);
    close();
  });

  test("queue-status on an empty table returns []", async () => {
    const { db, close } = freshDb();
    expect(await runAdminQueueStatus(db)).toEqual([]);
    close();
  });

  test("queue-replay clamps --limit into 1..500 (ruling m7)", () => {
    expect(() =>
      parseReplayArgs(["--queue", "api-command", "--state", "dead", "--limit", "0"]),
    ).toThrow(/limit/);
    expect(() =>
      parseReplayArgs(["--queue", "api-command", "--state", "dead", "--limit", "abc"]),
    ).toThrow(/limit/);
    expect(
      parseReplayArgs(["--queue", "api-command", "--state", "dead", "--limit", "9000"]).limit,
    ).toBe(500);
    expect(parseReplayArgs(["--queue", "api-command", "--state", "dead"]).limit).toBe(500);
    expect(parseReplayArgs(["--queue", "q", "--state", "dead", "--limit", "7"])).toEqual({
      queueName: "q",
      state: "dead",
      limit: 7,
    });
  });

  test("queue-replay SQL resets attempts and stamps audit (M12-2)", async () => {
    const { db, close } = freshDb();
    await seedRow(db, { id: "r1", state: "dead", attempts: 6, visibleAt: 300 });
    const changed = await replayRows(db, { queueName: "api-command", state: "dead", limit: 10 });
    expect(changed).toBe(1);
    const row = await getRow(db, "r1");
    expect(row).toMatchObject({ state: "pending", attempts: 0, last_error: "replayed via admin" });
    close();
  });

  test("queue-replay is scoped to queue_name+state and respects limit", async () => {
    const { db, close } = freshDb();
    await seedRow(db, {
      id: "a1",
      queueName: "api-command",
      state: "dead",
      attempts: 5,
      visibleAt: 10,
    });
    await seedRow(db, {
      id: "a2",
      queueName: "api-command",
      state: "dead",
      attempts: 5,
      visibleAt: 20,
    });
    await seedRow(db, {
      id: "b1",
      queueName: "other-queue",
      state: "dead",
      attempts: 5,
      visibleAt: 15,
    });
    await seedRow(db, {
      id: "c1",
      queueName: "api-command",
      state: "retry",
      attempts: 2,
      visibleAt: 12,
    });
    const changed = await replayRows(db, { queueName: "api-command", state: "dead", limit: 1 });
    expect(changed).toBe(1); // oldest-first single row (a1)
    expect(await getRow(db, "a1")).toMatchObject({
      state: "pending",
      last_error: "replayed via admin",
    });
    expect(await getRow(db, "a2")).toMatchObject({ state: "dead", attempts: 5 });
    expect(await getRow(db, "b1")).toMatchObject({ state: "dead", attempts: 5 });
    expect(await getRow(db, "c1")).toMatchObject({ state: "retry", attempts: 2 });
    close();
  });

  test("dead-letter lists last_error and joins api_command", async () => {
    const { db, close } = freshDb();
    await seedRow(db, { id: "d1", state: "dead", attempts: 6, visibleAt: 1000 });
    await db
      .prepare("UPDATE queue_delivery SET last_error = 'attempts exhausted' WHERE id = 'd1'")
      .run();
    await db
      .prepare(
        "INSERT INTO api_command (id, status, last_error_code, last_error_message) VALUES (?, 'queued', ?, ?)",
      )
      .bind("cmd-1", "daemon.http_502", "DaemonRequestError: POST /api/execute 502")
      .run();
    // Re-seed with commandId in payload to trigger the join
    await db
      .prepare("UPDATE queue_delivery SET payload = '{\"commandId\":\"cmd-1\"}' WHERE id = 'd1'")
      .run();
    const row = (await listDeadLetters(db, 20)).find((r) => r.id === "d1")!;
    expect(row.commandErrorCode).toBe("daemon.http_502");
    expect(row.commandStatus).toBe("queued");
    expect(row.commandErrorMessage).toBe("DaemonRequestError: POST /api/execute 502");
    expect(row.lastError).toBe("attempts exhausted");
    close();
  });

  test("dead-letter: invalid JSON / no commandId / non api-command queue ⇒ null fields, no throw", async () => {
    const { db, close } = freshDb();
    // Invalid JSON payload
    await seedRow(db, { id: "d2", state: "dead", attempts: 3, visibleAt: 100 }, "not-json");
    // Valid JSON but no commandId
    await seedRow(
      db,
      { id: "d3", state: "dead", attempts: 3, visibleAt: 200 },
      '{"other":"field"}',
    );
    // Non api-command queue
    await seedRow(db, {
      id: "d4",
      queueName: "other-queue",
      state: "dead",
      attempts: 3,
      visibleAt: 300,
    });
    const rows = await listDeadLetters(db, 20);
    const r2 = rows.find((r) => r.id === "d2")!;
    const r3 = rows.find((r) => r.id === "d3")!;
    const r4 = rows.find((r) => r.id === "d4")!;
    expect(r2.commandErrorCode).toBeNull();
    expect(r2.commandStatus).toBeNull();
    expect(r2.commandErrorMessage).toBeNull();
    expect(r3.commandErrorCode).toBeNull();
    expect(r4.commandErrorCode).toBeNull();
    close();
  });

  test("dead-letter: ledger has no such commandId ⇒ null fields, row still listed", async () => {
    const { db, close } = freshDb();
    await seedRow(
      db,
      { id: "d5", state: "dead", attempts: 4, visibleAt: 500 },
      '{"commandId":"missing-cmd"}',
    );
    const rows = await listDeadLetters(db, 20);
    const r5 = rows.find((r) => r.id === "d5")!;
    expect(r5.commandErrorCode).toBeNull();
    expect(r5.commandStatus).toBeNull();
    expect(r5.commandErrorMessage).toBeNull();
    expect(r5.attempts).toBe(4);
    close();
  });

  test("replayDeadLetter: dead row ⇒ 1, state=retry, attempts=0, last_error stamp; non-dead ⇒ 0", async () => {
    const { db, close } = freshDb();
    await seedRow(db, { id: "r1", state: "dead", attempts: 6, visibleAt: 1000 });
    const changed = await replayDeadLetter(db, "r1");
    expect(changed).toBe(1);
    const row = await getRow(db, "r1");
    expect(row).toMatchObject({ state: "retry", attempts: 0, last_error: "replayed via admin" });
    // Non-dead row
    await seedRow(db, { id: "r2", state: "pending", attempts: 0, visibleAt: 2000 });
    const changed2 = await replayDeadLetter(db, "r2");
    expect(changed2).toBe(0);
    close();
  });

  test("formatDeadLetterLine: includes id/queue/attempts, last_error, cmd_status/cmd_error, payload truncation", () => {
    const base: DeadLetterRow = {
      id: "d1",
      queueName: "api-command",
      attempts: 5,
      payload: "{}",
      lastError: "attempts exhausted",
      commandStatus: "queued",
      commandErrorCode: "daemon.http_502",
      commandErrorMessage: "DaemonRequestError: POST /api/execute 502",
    };
    const line = formatDeadLetterLine(base);
    expect(line).toContain("id=d1");
    expect(line).toContain("queue=api-command");
    expect(line).toContain("attempts=5");
    expect(line).toContain("last_error=attempts exhausted");
    expect(line).toContain("cmd_status=queued");
    expect(line).toContain("cmd_error=daemon.http_502: DaemonRequestError: POST /api/execute 502");
    // Payload truncation to 200 chars
    const longPayload = "x".repeat(300);
    const truncated: DeadLetterRow = {
      ...base,
      payload: longPayload,
      commandStatus: null,
      commandErrorCode: null,
      commandErrorMessage: null,
      lastError: null,
    };
    const line2 = formatDeadLetterLine(truncated);
    expect(line2).toContain("x".repeat(200));
    expect(line2).not.toContain("x".repeat(201));
  });
});

type RecordedFetch = { url: string; method: string | undefined; headers: Headers };

function fakeBridge(calls: string[]): SandboxBridge {
  return {
    async listSandboxes() {
      calls.push("GET /sandbox");
      return [{ sandboxId: "sb1", state: "running" }];
    },
    async deleteSandbox(sandboxId: string) {
      calls.push(`DELETE /sandbox/${sandboxId}`);
      return { removed: true };
    },
  };
}

describe("admin sandbox ops", () => {
  test("sandbox-reclaim without --yes refuses; with --yes calls bridge DELETE", async () => {
    await expect(runSandboxReclaim({ sandboxId: "sb1", yes: false })).rejects.toThrow(/--yes/);
    const calls: string[] = [];
    await runSandboxReclaim({ sandboxId: "sb1", yes: true, bridge: fakeBridge(calls) });
    expect(calls).toEqual(["DELETE /sandbox/sb1"]);
  });

  test("sandbox-list passes through the bridge summary rows", async () => {
    const calls: string[] = [];
    expect(await runSandboxList(fakeBridge(calls))).toEqual([
      { sandboxId: "sb1", state: "running" },
    ]);
    expect(calls).toEqual(["GET /sandbox"]);
  });

  test("createSandboxBridge: GET/DELETE carry x-mosoo-selfhost-token and map the reply", async () => {
    const seen: RecordedFetch[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push({
        url: String(input),
        method: init?.method,
        headers: new Headers(init?.headers),
      });
      return Response.json({ sandboxes: [{ sandboxId: "sb1", state: "exited" }], removed: true });
    }) as unknown as typeof fetch;
    const bridge = createSandboxBridge("http://127.0.0.1:8792", "tok-0123456789", fetchImpl);
    expect(await bridge.listSandboxes()).toEqual([{ sandboxId: "sb1", state: "exited" }]);
    expect(await bridge.deleteSandbox("sb1")).toEqual({ removed: true });
    expect(seen.map((s) => `${s.method} ${s.url}`)).toEqual([
      "GET http://127.0.0.1:8792/sandbox",
      "DELETE http://127.0.0.1:8792/sandbox/sb1",
    ]);
    for (const s of seen) expect(s.headers.get("x-mosoo-selfhost-token")).toBe("tok-0123456789");
  });

  test("createSandboxBridge: connection failure ⇒ BridgeConnectError; non-2xx ⇒ plain Error (R-P2-21)", async () => {
    const unreachable = createSandboxBridge("http://127.0.0.1:8792", "t", (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch);
    await expect(unreachable.listSandboxes()).rejects.toBeInstanceOf(BridgeConnectError);

    const unauthorized = createSandboxBridge("http://127.0.0.1:8792", "t", (async () =>
      Response.json({ error: "unauthorized" }, { status: 401 })) as unknown as typeof fetch);
    const err = await unauthorized.deleteSandbox("sb1").then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(BridgeConnectError);
    expect((err as Error).message).toContain("401");
  });

  test("createSandboxBridge: sandboxId with slashes is path-encoded", async () => {
    const seen: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      seen.push(String(input));
      return Response.json({ removed: true });
    }) as unknown as typeof fetch;
    const bridge = createSandboxBridge("http://127.0.0.1:8792", "t", fetchImpl);
    await bridge.deleteSandbox("sb/1");
    expect(seen).toEqual(["http://127.0.0.1:8792/sandbox/sb%2F1"]);
  });
});

// ---- doctor sandbox legs ----

function makeSandboxConfig(
  overrides: {
    endpointHost?: string;
    controlOrigin?: string;
    egressMode?: "proxy" | "none";
  } = {},
): SelfHostConfig {
  return parseSelfHostConfig({
    stateDir: "/tmp/mosoo-admin-sandbox-test",
    internalToken: "0123456789abcdef0123",
    api: { host: "127.0.0.1", port: 8787, publicOrigin: "http://127.0.0.1:8787" },
    sidecar: { host: "127.0.0.1", port: 8790 },
    emailBridge: { host: "127.0.0.1", port: 8791 },
    objectStorage: {
      endpoint: `http://${overrides.endpointHost ?? "127.0.0.1"}:9000`,
      region: "us-east-1",
      accessKeyId: "ak",
      secretAccessKey: "sk",
      buckets: { file: "mosoo-file", backup: "mosoo-sandbox-state" },
    },
    queue: {},
    email: { provider: "file", dir: "/tmp/mosoo-admin-sandbox-test/outbox" },
    sandbox: {
      image: "mosoo-driver:plan2",
      docker: { endpoint: "tcp://127.0.0.1:2375", apiVersion: "v1.43" },
      egress:
        overrides.egressMode === "none"
          ? { mode: "none" }
          : { mode: "proxy", proxyOrigin: "http://127.0.0.1:3128" },
      ...(overrides.controlOrigin !== undefined ? { controlOrigin: overrides.controlOrigin } : {}),
    },
    secrets: {
      betterAuthSecret: "a".repeat(32),
      runtimeActionTokenSecret: "b".repeat(32),
      vaultRootSecret: "c".repeat(32),
    },
  })!;
}

type SandboxFetchOverrides = {
  dockerReject?: boolean;
  bridgeReject?: boolean;
  imageStatus?: number;
  networks?: string[];
  squid?: "running" | "exited" | "absent";
};

const S3_EMPTY_XML = (bucket: string) =>
  `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>${bucket}</Name>` +
  `<KeyCount>0</KeyCount><IsTruncated>false</IsTruncated></ListBucketResult>`;

const D1_META = {
  changes: 0,
  changed_db: false,
  duration: 0,
  last_row_id: 0,
  rows_read: 0,
  rows_written: 0,
  size_after: 0,
};

/** Full-stack routing fetch: base six-check ports plus the docker engine (2375) and bridge (8792). */
function sandboxRoutingFetch(over: SandboxFetchOverrides = {}): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const u = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    );

    if (u.port === "2375") {
      if (over.dockerReject === true) {
        throw new TypeError("fetch failed: docker daemon unreachable (ECONNREFUSED)");
      }
      if (u.pathname === "/_ping") return new Response("OK");
      if (u.pathname === "/version") {
        return Response.json({ ApiVersion: "1.43", ServerVersion: "27.4.1" });
      }
      if (u.pathname === "/v1.43/images/mosoo-driver:plan2/json") {
        const status = over.imageStatus ?? 200;
        return new Response(null, { status });
      }
      if (u.pathname === "/v1.43/networks") {
        const names = over.networks ?? ["bridge", "mosoo-control"];
        return Response.json(names.map((name) => ({ Name: name })));
      }
      if (u.pathname === "/v1.43/containers/mosoo-squid/json") {
        const squid = over.squid ?? "running";
        if (squid === "absent")
          return Response.json({ message: "no such container" }, { status: 404 });
        return Response.json({
          Id: "sq1",
          State: { Status: squid, Running: squid === "running" },
          NetworkSettings: { Networks: {} },
        });
      }
      return new Response(`fake-unhandled docker ${u.pathname}`, { status: 500 });
    }

    if (u.port === "8792") {
      if (over.bridgeReject === true) {
        throw new TypeError("fetch failed: lifecycle bridge unreachable (ECONNREFUSED)");
      }
      if (u.pathname === "/health") return Response.json({ ok: true });
      return new Response("not found", { status: 404 });
    }

    if (u.port === "8790") {
      if (u.pathname === "/v1/ping") return Response.json({ pong: true });
      if (u.pathname === "/v1/query") {
        return Response.json({
          results: LOCAL_MIGRATION_NAMES.map((name) => ({ name })),
          meta: D1_META,
          success: true,
        });
      }
      return new Response("not found", { status: 404 });
    }
    if (u.port === "9000") {
      const bucket = u.pathname.replace(/^\/+/u, "");
      return new Response(S3_EMPTY_XML(bucket), { headers: { "content-type": "application/xml" } });
    }
    if (u.port === "8791") {
      if (u.pathname === "/health") return Response.json({ provider: "file" });
      return new Response("not found", { status: 404 });
    }
    if (u.port === "8787") {
      if (u.pathname === "/api/health") return Response.json({ status: "ok" });
      return new Response("not found", { status: 404 });
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
}

function checkByName(
  result: { checks: { name: string; ok: boolean; detail: string }[] },
  name: string,
) {
  const found = result.checks.find((c) => c.name === name);
  expect(found, `leg ${name} present`).toBeDefined();
  return found!;
}

describe("doctor sandbox legs", () => {
  test("no sandbox block ⇒ the original six legs, no sandbox legs", async () => {
    const cfg = parseSelfHostConfig({
      stateDir: "/tmp/mosoo-admin-sandbox-test",
      internalToken: "0123456789abcdef0123",
      api: { host: "127.0.0.1", port: 8787, publicOrigin: "http://127.0.0.1:8787" },
      sidecar: { host: "127.0.0.1", port: 8790 },
      emailBridge: { host: "127.0.0.1", port: 8791 },
      objectStorage: {
        endpoint: "http://127.0.0.1:9000",
        region: "us-east-1",
        accessKeyId: "ak",
        secretAccessKey: "sk",
        buckets: { file: "mosoo-file", backup: "mosoo-sandbox-state" },
      },
      queue: {},
      email: { provider: "file", dir: "/tmp/mosoo-admin-sandbox-test/outbox" },
      secrets: {
        betterAuthSecret: "a".repeat(32),
        runtimeActionTokenSecret: "b".repeat(32),
        vaultRootSecret: "c".repeat(32),
      },
    })!;
    const result = await diagnoseSelfHost(cfg, sandboxRoutingFetch());
    expect(result.checks.map((c) => c.name)).toEqual([
      "config",
      "sidecar-ping",
      "migrations",
      "buckets",
      "email-bridge",
      "workerd-health",
      "credential-hygiene",
    ]);
  });

  test("proxy-mode sandbox block ⇒ six extra legs, all green", async () => {
    const cfg = makeSandboxConfig();
    const result = await diagnoseSelfHost(cfg, sandboxRoutingFetch());
    expect(result.ok).toBe(true);
    expect(result.checks.map((c) => c.name)).toEqual([
      "config",
      "sidecar-ping",
      "migrations",
      "buckets",
      "email-bridge",
      "workerd-health",
      "credential-hygiene",
      "docker-ping",
      "sandbox-image",
      "control-network",
      "egress-squid",
      "lifecycle-bridge",
      "presign-origin",
    ]);
    expect(checkByName(result, "docker-ping").detail).toContain("27.4.1");
  });

  test("egress none ⇒ no egress-squid leg", async () => {
    const cfg = makeSandboxConfig({ egressMode: "none" });
    const result = await diagnoseSelfHost(cfg, sandboxRoutingFetch());
    expect(result.checks.map((c) => c.name)).not.toContain("egress-squid");
    expect(result.checks).toHaveLength(12);
    expect(result.ok).toBe(true);
  });

  test("docker daemon unreachable ⇒ all four docker legs fail, bridge/presign legs still run", async () => {
    const cfg = makeSandboxConfig();
    const result = await diagnoseSelfHost(cfg, sandboxRoutingFetch({ dockerReject: true }));
    expect(result.ok).toBe(false);
    for (const leg of ["docker-ping", "sandbox-image", "control-network", "egress-squid"]) {
      expect(checkByName(result, leg).ok, leg).toBe(false);
    }
    expect(checkByName(result, "lifecycle-bridge").ok).toBe(true);
    expect(checkByName(result, "presign-origin").ok).toBe(true);
  });

  test("image absent ⇒ sandbox-image fails with the ref", async () => {
    const cfg = makeSandboxConfig();
    const result = await diagnoseSelfHost(cfg, sandboxRoutingFetch({ imageStatus: 404 }));
    const leg = checkByName(result, "sandbox-image");
    expect(leg.ok).toBe(false);
    expect(leg.detail).toContain("mosoo-driver:plan2");
  });

  test("control network missing ⇒ control-network fails with the name", async () => {
    const cfg = makeSandboxConfig();
    const result = await diagnoseSelfHost(cfg, sandboxRoutingFetch({ networks: ["bridge"] }));
    const leg = checkByName(result, "control-network");
    expect(leg.ok).toBe(false);
    expect(leg.detail).toContain("mosoo-control");
  });

  test("squid exited ⇒ egress-squid fails with the state; absent ⇒ fails as absent", async () => {
    const cfg = makeSandboxConfig();
    const exited = await diagnoseSelfHost(cfg, sandboxRoutingFetch({ squid: "exited" }));
    expect(checkByName(exited, "egress-squid").ok).toBe(false);
    expect(checkByName(exited, "egress-squid").detail).toContain("exited");
    const absent = await diagnoseSelfHost(cfg, sandboxRoutingFetch({ squid: "absent" }));
    expect(checkByName(absent, "egress-squid").ok).toBe(false);
  });

  test("bridge /health unreachable ⇒ lifecycle-bridge fails", async () => {
    const cfg = makeSandboxConfig();
    const result = await diagnoseSelfHost(cfg, sandboxRoutingFetch({ bridgeReject: true }));
    expect(result.ok).toBe(false);
    expect(checkByName(result, "lifecycle-bridge").ok).toBe(false);
  });

  test("bare hostnames ⇒ presign-origin warns but stays ok", async () => {
    const cfg = makeSandboxConfig({
      endpointHost: "minio.internal",
      controlOrigin: "http://agent.local:8787",
    });
    const result = await diagnoseSelfHost(cfg, sandboxRoutingFetch());
    const leg = checkByName(result, "presign-origin");
    expect(leg.ok).toBe(true); // warn, not fail
    expect(leg.detail).toContain("endpoint host 'minio.internal' is a bare hostname");
    expect(leg.detail).toContain("containers may not resolve it; use IP or host.docker.internal");
    expect(leg.detail).toContain("controlOrigin host 'agent.local'");
  });

  test("IP-literal hosts ⇒ presign-origin ok without warn", async () => {
    const cfg = makeSandboxConfig({ controlOrigin: "http://172.30.0.1:8787" });
    const result = await diagnoseSelfHost(cfg, sandboxRoutingFetch());
    const leg = checkByName(result, "presign-origin");
    expect(leg.ok).toBe(true);
    expect(leg.detail).not.toContain("warn");
  });

  test("host.docker.internal counts as container-reachable", async () => {
    const cfg = makeSandboxConfig({ endpointHost: "host.docker.internal" });
    const result = await diagnoseSelfHost(cfg, sandboxRoutingFetch());
    const leg = checkByName(result, "presign-origin");
    expect(leg.ok).toBe(true);
    expect(leg.detail).not.toContain("warn");
  });
});

describe("parseDeadLetterArgs", () => {
  test("defaults limit to 20", () => {
    expect(parseDeadLetterArgs([])).toEqual({ replayId: undefined, limit: 20 });
  });
  test("keeps a valid limit", () => {
    expect(parseDeadLetterArgs(["--limit", "7"]).limit).toBe(7);
  });
  test("clamps above the ceiling", () => {
    expect(parseDeadLetterArgs(["--limit", "9000"]).limit).toBe(500);
  });
  test("rejects non-integer limit values", () => {
    expect(() => parseDeadLetterArgs(["--limit", "abc"])).toThrow(/limit/u);
    expect(() => parseDeadLetterArgs(["--limit", "7x"])).toThrow(/limit/u);
    expect(() => parseDeadLetterArgs(["--limit", "0"])).toThrow(/limit/u);
    expect(() => parseDeadLetterArgs(["--limit", "-5"])).toThrow(/limit/u);
  });
  test("rejects missing limit value", () => {
    expect(() => parseDeadLetterArgs(["--limit"])).toThrow(/limit/u);
  });
  test("takes a replay id", () => {
    expect(parseDeadLetterArgs(["--replay", "id-1"]).replayId).toBe("id-1");
  });
  test("rejects --replay without id", () => {
    expect(() => parseDeadLetterArgs(["--replay"])).toThrow(/replay/u);
  });
});
