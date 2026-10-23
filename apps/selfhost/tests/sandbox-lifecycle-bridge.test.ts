import { describe, expect, spyOn, test } from "bun:test";

import { parseSelfHostConfig } from "../src/config";
import type { SandboxBlock, SelfHostConfig } from "../src/config";
import {
  buildContainerCreateBody,
  buildNetworkBody,
  SANDBOX_ID_LABEL,
  SANDBOX_MANAGED_LABEL,
  sessionNetworkName,
} from "../src/sandbox/create-spec";
import { EngineApiError } from "../src/sandbox/docker-client";
import type { DockerClient, DockerInspect } from "../src/sandbox/docker-client";
import {
  ensureSessionNetwork,
  reconcileSandboxNets,
  startSandboxLifecycleBridge,
} from "../src/sandbox/lifecycle-bridge";

// base fixture replicated from tests/config.test.ts `base` + sandbox key (same family as
// sandbox-create-spec.test.ts); lifecycleBridge port 0 ⇒ ephemeral so tests never clash.
const cfg: SelfHostConfig = parseSelfHostConfig(
  JSON.stringify({
    stateDir: "/tmp/ms",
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
    email: { provider: "file", dir: "/tmp/ms/outbox" },
    sandbox: { image: "mosoo-driver:plan2", lifecycleBridge: { host: "127.0.0.1", port: 0 } },
    secrets: {
      betterAuthSecret: "a".repeat(32),
      runtimeActionTokenSecret: "b".repeat(32),
      vaultRootSecret: "c".repeat(32),
    },
  }),
)!;
const sandbox: SandboxBlock = cfg.sandbox!;

// ---- fake DockerClient: records the call sequence + key arguments (controller note:
// bridge-route tests stub the client; real-client legs live in sandbox-docker-client.test.ts)

type ManagedRow = { containerId: string; sandboxId: string; state: string };

type FakeSpec = {
  rows?: ManagedRow[];
  inspect?: DockerInspect | null;
  // Task 27: ordered inspect results for stacked inspect legs (adopt pre/post-start,
  // post-start re-inspect); the LAST entry repeats once the list is exhausted.
  inspects?: (DockerInspect | null)[];
  createId?: string;
  createThrows?: unknown;
  // Task 6 pull fallback: throw only on the first createContainer call (404 no such image).
  createThrowsFirst?: unknown;
  removeThrows?: unknown;
  stopThrows?: unknown;
  execResult?: { exitCode: number; stdout: string; stderr: string };
  netNames?: string[];
  attachments?: Record<string, string[]>;
  // Session address pool: what GET /networks would report (name + IPv4 subnets).
  networksWithSubnets?: { name: string; subnets: string[] }[];
  // Ordered ensureNetwork failures, shifted one per call — the 409 overlap race.
  ensureNetworkThrows?: unknown[];
  // R-P2-36: archive route overrides — throws surface through the route's status mapping.
  archiveGetThrows?: unknown;
  archivePutThrows?: unknown;
};

function makeFake(spec: FakeSpec = {}) {
  const calls: string[] = [];
  let inspectIndex = 0; // Task 27: cursor for spec.inspects
  const ensureNetworkArgs: { name: string; body?: Record<string, unknown> }[] = [];
  const createArgs: { body: Record<string, unknown>; name: string }[] = [];
  const execCalls: { containerId: string; argv: string[] }[] = [];
  const putFileArgs: {
    containerId: string;
    dirPath: string;
    fileName: string;
    contents: string;
  }[] = [];
  const removedNetworks: string[] = [];
  const removeArgs: { id: string; opts?: { force?: boolean } }[] = [];
  // R-P2-36: archive legs state — putFileBytes seeds the map getArchiveBytes reads from.
  const archives = new Map<string, Uint8Array>();
  const putFileBytesArgs: {
    containerId: string;
    dirPath: string;
    fileName: string;
    contents: Uint8Array;
  }[] = [];
  const archiveGetArgs: { containerId: string; path: string }[] = [];
  const fake = {
    calls,
    ensureNetworkArgs,
    createArgs,
    execCalls,
    putFileArgs,
    putFileBytesArgs,
    archiveGetArgs,
    archives,
    removedNetworks,
    removeArgs,
    client: {
      ensureNetwork: async (name: string, body?: Record<string, unknown>) => {
        calls.push(`ensureNetwork:${name}`);
        ensureNetworkArgs.push(body === undefined ? { name } : { name, body });
        if (spec.ensureNetworkThrows !== undefined && spec.ensureNetworkThrows.length > 0)
          throw spec.ensureNetworkThrows.shift();
      },
      createContainer: async (body: Record<string, unknown>, name: string) => {
        calls.push(`createContainer:${name}`);
        createArgs.push({ body, name });
        if (spec.createThrowsFirst !== undefined && createArgs.length === 1)
          throw spec.createThrowsFirst;
        if (spec.createThrows !== undefined) throw spec.createThrows;
        return spec.createId ?? "container-1";
      },
      start: async (id: string) => {
        calls.push(`start:${id}`);
      },
      stop: async (id: string) => {
        calls.push(`stop:${id}`);
        if (spec.stopThrows !== undefined) throw spec.stopThrows;
      },
      // D1 fix (2026-11-05 egress hardening): provisioning no longer joins session
      // containers to the control net; these legs stay wired for call-sequence assertions.
      connectNetwork: async (id: string, net: string) => {
        calls.push(`connectNetwork:${id}:${net}`);
      },
      disconnectNetwork: async (id: string, net: string) => {
        calls.push(`disconnectNetwork:${id}:${net}`);
      },
      pull: async (ref: string) => {
        calls.push(`pull:${ref}`);
      },
      remove: async (id: string, opts?: { force?: boolean }) => {
        calls.push(`remove:${id}`);
        removeArgs.push(opts === undefined ? { id } : { id, opts });
        if (spec.removeThrows !== undefined) throw spec.removeThrows;
      },
      removeNetwork: async (name: string) => {
        calls.push(`removeNetwork:${name}`);
        removedNetworks.push(name);
      },
      inspect: async () => {
        calls.push("inspect");
        if (spec.inspects !== undefined) {
          // Task 27: stacked legs consume the sequence in order; the last entry repeats.
          const at = Math.min(inspectIndex, spec.inspects.length - 1);
          inspectIndex += 1;
          return spec.inspects[at] ?? null;
        }
        return spec.inspect ?? null;
      },
      listManaged: async (id?: string) => {
        calls.push(id === undefined ? "listManaged" : `listManaged:${id}`);
        const rows = spec.rows ?? [];
        return id === undefined ? rows : rows.filter((row) => row.sandboxId === id);
      },
      // R-P2-34: exec has no stdin anymore; bodies travel through putFile (archive API).
      putFile: async (containerId: string, dirPath: string, fileName: string, contents: string) => {
        calls.push(`putFile:${containerId}`);
        putFileArgs.push({ containerId, dirPath, fileName, contents });
      },
      // R-P2-36: binary archive legs — the host-mediated backup/restore byte transport.
      putFileBytes: async (
        containerId: string,
        dirPath: string,
        fileName: string,
        contents: Uint8Array,
      ) => {
        calls.push(`putFileBytes:${containerId}`);
        putFileBytesArgs.push({ containerId, dirPath, fileName, contents });
        if (spec.archivePutThrows !== undefined) throw spec.archivePutThrows;
        archives.set(`${dirPath}/${fileName}`, contents);
      },
      getArchiveBytes: async (containerId: string, path: string) => {
        calls.push(`getArchiveBytes:${containerId}`);
        archiveGetArgs.push({ containerId, path });
        if (spec.archiveGetThrows !== undefined) throw spec.archiveGetThrows;
        const bytes = archives.get(path);
        if (bytes === undefined) {
          throw new EngineApiError(
            `docker archive read ${path} failed: HTTP 404 no such file`,
            404,
          );
        }
        return bytes;
      },
      exec: async (containerId: string, argv: string[]) => {
        calls.push(`exec:${containerId}`);
        execCalls.push({ containerId, argv });
        return spec.execResult ?? { exitCode: 0, stdout: "", stderr: "" };
      },
      listNetworkNames: async () => spec.netNames ?? [],
      listNetworksWithSubnets: async () => spec.networksWithSubnets ?? [],
      listNetworkAttachments: async (name: string) => spec.attachments?.[name] ?? [],
    } as unknown as DockerClient,
  };
  return fake;
}

function auth(extra: Record<string, string> = {}): Record<string, string> {
  return { "x-mosoo-selfhost-token": cfg.internalToken, ...extra };
}

function req(path: string, init?: RequestInit): Request {
  return new Request(`http://lifecycle.test${path}`, init);
}

function jsonReq(path: string, body: unknown, headers: Record<string, string> = auth()): Request {
  return req(path, { method: "POST", headers: { ...headers }, body: JSON.stringify(body) });
}

async function withBridge<T>(
  fake: DockerClient,
  fn: (handle: (request: Request) => Promise<Response>) => Promise<T>,
): Promise<T> {
  const bridge = startSandboxLifecycleBridge(cfg, { client: fake });
  try {
    return await fn(bridge.handle);
  } finally {
    bridge.stop();
  }
}

describe("lifecycle bridge — token guard (R-P2-6)", () => {
  test("GET /health is exempt and answers {ok:true}", async () => {
    const f = makeFake();
    await withBridge(f.client, async (handle) => {
      const res = await handle(req("/health"));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
      expect(f.calls.length).toBe(0);
    });
  });

  test("missing token → 401 on every guarded route", async () => {
    const f = makeFake();
    await withBridge(f.client, async (handle) => {
      const res = await handle(req("/sandbox", { method: "POST", body: "{}" }));
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "unauthorized" });
      expect(f.calls.length).toBe(0); // guard rejects before any engine call
    });
  });

  test("wrong token → 401", async () => {
    const f = makeFake();
    await withBridge(f.client, async (handle) => {
      const res = await handle(
        req("/sandbox", { headers: auth({ "x-mosoo-selfhost-token": "wrong" }) }),
      );
      expect(res.status).toBe(401);
    });
  });

  test("unknown path with token → 404 {error:'not found'}", async () => {
    const f = makeFake();
    await withBridge(f.client, async (handle) => {
      const res = await handle(req("/nope", { headers: auth() }));
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "not found" });
    });
  });
});

describe("POST /sandbox", () => {
  const inspectBody: DockerInspect = {
    containerId: "container-1",
    state: "running",
    running: true,
    networks: {
      "mosoo-sbx-01A": { ipAddress: "172.28.0.5" },
      "mosoo-control": { ipAddress: "172.29.0.9" },
    },
  };

  test("create sequence: ensureNetwork(session net, buildNetworkBody) → create(mosoo-sandbox-<id>) → start → inspect → 201 {containerId, sessionIp}", async () => {
    const f = makeFake({ inspect: inspectBody });
    await withBridge(f.client, async (handle) => {
      const res = await handle(jsonReq("/sandbox", { sandboxId: "01A" }));
      expect(res.status).toBe(201);
      expect(await res.json()).toEqual({ containerId: "container-1", sessionIp: "172.28.0.5" });
      expect(f.calls).toEqual([
        "ensureNetwork:mosoo-sbx-01A",
        "createContainer:mosoo-sandbox-01A",
        "start:container-1",
        "inspect",
      ]);
      // D1 fix: the container joins ONLY its session net (create-spec NetworkMode). A
      // control-net connect would steal the default route and bypass source-matched
      // egress enforcement entirely (evidence 2026-11-05 §4).
      expect(f.calls.some((c) => c.startsWith("connectNetwork:"))).toBe(false);
      expect(f.calls.some((c) => c.startsWith("disconnectNetwork:"))).toBe(false);
      expect(sessionNetworkName(sandbox, "01A")).toBe("mosoo-sbx-01A"); // prefix literal pin
    });
  });

  test("R-P2-20/R-P2-39: ensureNetwork receives buildNetworkBody(session net) + explicit /24 (routed/ICC-off)", async () => {
    const f = makeFake({ inspect: inspectBody });
    await withBridge(f.client, async (handle) => {
      await handle(jsonReq("/sandbox", { sandboxId: "01A" }));
      // Task 3 (pool plan): provisioning now pins the first free /24 from the pool
      // (empty fake ⇒ 172.16.0.0/24 under the default 172.16.0.0/12 pool).
      expect(f.ensureNetworkArgs[0]!.body).toEqual(
        buildNetworkBody("mosoo-sbx-01A", "172.16.0.0/24"),
      );
      // R-P2-39 (supersedes R-P2-20 internal-flag element): the session net must be routed so
      // the driver can dial controlOrigin; probe6b shows Internal:true gives it no route.
      expect((f.ensureNetworkArgs[0]!.body as Record<string, unknown>)["Internal"]).toBe(false);
    });
  });

  test("create body comes from buildContainerCreateBody: image + managed/sandbox-id labels", async () => {
    const f = makeFake({ inspect: inspectBody });
    await withBridge(f.client, async (handle) => {
      await handle(jsonReq("/sandbox", { sandboxId: "01A" }));
      const body = f.createArgs[0]!.body;
      expect(body["Image"]).toBe("mosoo-driver:plan2");
      const labels = body["Labels"] as Record<string, string>;
      expect(labels[SANDBOX_MANAGED_LABEL]).toBe("true");
      expect(labels[SANDBOX_ID_LABEL]).toBe("01A");
      expect(body).toEqual(buildContainerCreateBody(sandbox, "01A"));
      expect(f.createArgs[0]!.name).toBe("mosoo-sandbox-01A");
    });
  });

  test("missing sandboxId → 400, no engine call", async () => {
    const f = makeFake();
    await withBridge(f.client, async (handle) => {
      const res = await handle(jsonReq("/sandbox", {}));
      expect(res.status).toBe(400);
      expect(f.calls.length).toBe(0);
    });
  });

  test("invalid JSON → 400", async () => {
    const f = makeFake();
    await withBridge(f.client, async (handle) => {
      const res = await handle(
        req("/sandbox", { method: "POST", headers: auth(), body: "{ oops" }),
      );
      expect(res.status).toBe(400);
      expect(f.calls.length).toBe(0);
    });
  });

  test("engine failure surfaces as 500 with error message", async () => {
    const f = makeFake({
      createThrows: new EngineApiError(
        "docker create mosoo-sandbox-01A failed: HTTP 500 boom",
        500,
      ),
    });
    await withBridge(f.client, async (handle) => {
      const res = await handle(jsonReq("/sandbox", { sandboxId: "01A" }));
      expect(res.status).toBe(500);
      const body = (await res.json()) as { error: string };
      expect(body.error).toContain("HTTP 500");
    });
    expect(f.calls.some((c) => c.startsWith("pull:"))).toBe(false); // non-404 never triggers a pull
  });

  // Task 6: 404→pull→retry-once. Discriminated via EngineApiError.status (R-P2-21), never text.
  test("create 404 no such image ⇒ pull sandbox.image once, retry create, 201", async () => {
    const f = makeFake({
      inspect: inspectBody,
      createThrowsFirst: new EngineApiError(
        "docker create mosoo-sandbox-01A failed: HTTP 404 no such image",
        404,
      ),
    });
    await withBridge(f.client, async (handle) => {
      const res = await handle(jsonReq("/sandbox", { sandboxId: "01A" }));
      expect(res.status).toBe(201);
      expect(await res.json()).toEqual({ containerId: "container-1", sessionIp: "172.28.0.5" });
      expect(f.calls).toEqual([
        "ensureNetwork:mosoo-sbx-01A",
        "createContainer:mosoo-sandbox-01A",
        "pull:mosoo-driver:plan2",
        "createContainer:mosoo-sandbox-01A",
        "start:container-1",
        "inspect",
      ]);
    });
  });

  test("create still 404 after pull ⇒ second failure propagates as 500, pull ran exactly once", async () => {
    const f = makeFake({
      createThrows: new EngineApiError(
        "docker create mosoo-sandbox-01A failed: HTTP 404 no such image",
        404,
      ),
    });
    await withBridge(f.client, async (handle) => {
      const res = await handle(jsonReq("/sandbox", { sandboxId: "01A" }));
      expect(res.status).toBe(500);
      expect(f.calls.filter((c) => c.startsWith("pull:")).length).toBe(1);
      expect(f.createArgs.length).toBe(2); // retry-once, no loop
    });
  });

  // R-P2-27 (Task 8 F1): the name-in-use 409 from create diverts to the idempotent recovery
  // branch so ensureContainerReady's allowRecovery leg actually recovers a stopped container.
  // Full call-sequence equality asserts the pinned legs and implicitly proves no start/connect
  // on the running-noop leg and no extra connect on the already-attached leg.
  test("R-P2-27 409 with running managed container ⇒ 200 noop {containerId, sessionIp}", async () => {
    const f = makeFake({
      rows: [{ containerId: "c9", sandboxId: "01A", state: "running" }],
      inspect: {
        containerId: "c9",
        state: "running",
        running: true,
        networks: {
          "mosoo-sbx-01A": { ipAddress: "172.28.0.5" },
          "mosoo-control": { ipAddress: "172.29.0.9" },
        },
      },
      createThrows: new EngineApiError(
        "docker create mosoo-sandbox-01A failed: HTTP 409 Conflict: name already in use",
        409,
      ),
    });
    await withBridge(f.client, async (handle) => {
      const res = await handle(jsonReq("/sandbox", { sandboxId: "01A" }));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ containerId: "c9", sessionIp: "172.28.0.5" });
      expect(f.calls).toEqual([
        "ensureNetwork:mosoo-sbx-01A",
        "createContainer:mosoo-sandbox-01A",
        "listManaged:01A",
        "inspect",
      ]);
    });
  });

  test("R-P2-27 409 with stopped managed container ⇒ start → 200, no control-net connect", async () => {
    const f = makeFake({
      rows: [{ containerId: "c9", sandboxId: "01A", state: "exited" }],
      // Task 27: the post-start re-inspect must show RUNNING — a still-exited row is the
      // dead-on-arrival case (removed + fresh retry), not a successful adopt.
      inspects: [
        {
          containerId: "c9",
          state: "exited",
          running: false,
          networks: { "mosoo-sbx-01A": { ipAddress: "172.28.0.5" } },
        },
        {
          containerId: "c9",
          state: "running",
          running: true,
          networks: {
            "mosoo-sbx-01A": { ipAddress: "172.28.0.5" },
            "mosoo-control": { ipAddress: "172.29.0.9" },
          },
        },
      ],
      createThrows: new EngineApiError(
        "docker create mosoo-sandbox-01A failed: HTTP 409 Conflict: name already in use",
        409,
      ),
    });
    await withBridge(f.client, async (handle) => {
      const res = await handle(jsonReq("/sandbox", { sandboxId: "01A" }));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ containerId: "c9", sessionIp: "172.28.0.5" });
      expect(f.calls).toEqual([
        "ensureNetwork:mosoo-sbx-01A",
        "createContainer:mosoo-sandbox-01A",
        "listManaged:01A",
        "inspect",
        "start:c9",
        "inspect", // post-start re-inspect for the fresh session IP
      ]);
    });
  });

  test("R-P2-27 409 with a legacy stopped row that still keeps a control-net attachment ⇒ start, no connect ⇒ 200", async () => {
    const f = makeFake({
      rows: [{ containerId: "c9", sandboxId: "01A", state: "exited" }],
      // Task 27: same running-after-start requirement as the sibling leg — pre-start shows the
      // kept control-net attachment, the re-inspect shows the container actually running.
      inspects: [
        {
          containerId: "c9",
          state: "exited",
          running: false,
          networks: {
            "mosoo-sbx-01A": { ipAddress: "172.28.0.5" },
            "mosoo-control": { ipAddress: "172.29.0.9" },
          },
        },
        {
          containerId: "c9",
          state: "running",
          running: true,
          networks: {
            "mosoo-sbx-01A": { ipAddress: "172.28.0.5" },
            "mosoo-control": { ipAddress: "172.29.0.9" },
          },
        },
      ],
      createThrows: new EngineApiError(
        "docker create mosoo-sandbox-01A failed: HTTP 409 Conflict: name already in use",
        409,
      ),
    });
    await withBridge(f.client, async (handle) => {
      const res = await handle(jsonReq("/sandbox", { sandboxId: "01A" }));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ containerId: "c9", sessionIp: "172.28.0.5" });
      expect(f.calls).toEqual([
        "ensureNetwork:mosoo-sbx-01A",
        "createContainer:mosoo-sandbox-01A",
        "listManaged:01A",
        "inspect",
        "start:c9",
        "inspect",
      ]);
    });
  });

  test("R-P2-27 409 without a managed row rethrows the original engine error (500, honest)", async () => {
    const f = makeFake({
      rows: [],
      createThrows: new EngineApiError(
        "docker create mosoo-sandbox-01A failed: HTTP 409 Conflict: name already in use",
        409,
      ),
    });
    await withBridge(f.client, async (handle) => {
      const res = await handle(jsonReq("/sandbox", { sandboxId: "01A" }));
      expect(res.status).toBe(500);
      const body = (await res.json()) as { error: string };
      expect(body.error).toContain("HTTP 409"); // original 409 detail, not a synthesized message
    });
  });

  // R-P2-49(4): macOS force-remove name-release lag — the engine can answer create with a
  // name-in-use 409 while the lagging container is invisible to (or vanishes between) the
  // recover list/inspect. One 250ms-delayed retry of the whole create leg lands it; the
  // reclaim turn-2 RUN-4 500 is the motivating recurrence. Discrimination stays status-based.
  test("R-P2-49(4) 409 + empty recover list ⇒ retry create ONCE after 250ms, second attempt 201", async () => {
    const f = makeFake({
      rows: [],
      inspect: inspectBody,
      createThrowsFirst: new EngineApiError(
        "docker create mosoo-sandbox-01A failed: HTTP 409 Conflict: name already in use",
        409,
      ),
    });
    await withBridge(f.client, async (handle) => {
      const res = await handle(jsonReq("/sandbox", { sandboxId: "01A" }));
      expect(res.status).toBe(201);
      expect(await res.json()).toEqual({ containerId: "container-1", sessionIp: "172.28.0.5" });
    });
    expect(f.calls.filter((c) => c.startsWith("createContainer:"))).toHaveLength(2); // retry-once, no loop
    expect(f.calls.filter((c) => c === "listManaged:01A")).toHaveLength(1); // only the failed attempt probed recovery
  });

  test("R-P2-49(4) 409 + empty recover on both attempts ⇒ 500 still carries the original engine message, create ran exactly twice", async () => {
    const f = makeFake({
      rows: [],
      createThrows: new EngineApiError(
        "docker create mosoo-sandbox-01A failed: HTTP 409 Conflict: name already in use",
        409,
      ),
    });
    await withBridge(f.client, async (handle) => {
      const res = await handle(jsonReq("/sandbox", { sandboxId: "01A" }));
      expect(res.status).toBe(500);
      const body = (await res.json()) as { error: string };
      expect(body.error).toContain("HTTP 409 Conflict: name already in use"); // unwrapped engine text
    });
    expect(f.calls.filter((c) => c.startsWith("createContainer:"))).toHaveLength(2);
    expect(f.calls.filter((c) => c === "listManaged:01A")).toHaveLength(2);
  });

  // Task 27 (Mac PoC 2026-10-22): task runs with an image upload double-fire POST /sandbox
  // (prewarm + inline dispatch within seconds). The raw race fed the recovery branch
  // half-dead adopt rows: runtime.provision_failed. Two fixes survive — R-P3-ADOPT
  // (dead-on-arrival rows are removed so the race-retry creates fresh) and R-P3-SINGLEFLIGHT
  // (one provisioning run per sandboxId). The third, R-P3-ATTACH (403-tolerant control-net
  // connect ladder), is OBSOLETE as of the D1 egress-hardening fix 2026-11-05: provisioning
  // no longer connects session containers to the control net at all, so the stale-endpoint
  // 403 class this ladder existed to repair cannot occur. The ladder tests were removed with
  // it; the pinned call sequences above prove the absence of any control-net connect.
  const exitedNoCtrl: DockerInspect = {
    containerId: "c9",
    state: "exited",
    running: false,
    networks: { "mosoo-sbx-01A": { ipAddress: "172.28.0.5" } },
  };
  const conflict409 = new EngineApiError(
    "docker create mosoo-sandbox-01A failed: HTTP 409 Conflict: name already in use",
    409,
  );

  test("R-P3-ADOPT dead-on-arrival: adopt row exits again after start ⇒ force-remove ⇒ race-retry creates fresh ⇒ 201", async () => {
    const f = makeFake({
      rows: [{ containerId: "c9", sandboxId: "01A", state: "exited" }],
      // pre-start exited → post-start STILL exited ⇒ corpse. The fresh-create leg of the
      // race-retry then re-inspects; the clamped last entry carries it to 201.
      inspects: [exitedNoCtrl, exitedNoCtrl, inspectBody],
      createThrowsFirst: conflict409,
    });
    await withBridge(f.client, async (handle) => {
      const res = await handle(jsonReq("/sandbox", { sandboxId: "01A" }));
      expect(res.status).toBe(201);
      expect(await res.json()).toEqual({ containerId: "container-1", sessionIp: "172.28.0.5" });
      expect(f.calls).toEqual([
        "ensureNetwork:mosoo-sbx-01A",
        "createContainer:mosoo-sandbox-01A",
        "listManaged:01A",
        "inspect",
        "start:c9",
        "inspect",
        "remove:c9",
        // second attemptCreate (R-P2-49(4) race-retry leg) lands a fresh container
        "createContainer:mosoo-sandbox-01A",
        "start:container-1",
        "inspect",
      ]);
      expect(f.removeArgs).toEqual([{ id: "c9", opts: { force: true } }]);
    });
  });

  test("R-P3-SINGLEFLIGHT: concurrent POST /sandbox for one sandboxId share a single provisioning run", async () => {
    const f = makeFake({ inspect: inspectBody });
    await withBridge(f.client, async (handle) => {
      const [first, second] = await Promise.all([
        handle(jsonReq("/sandbox", { sandboxId: "01A" })),
        handle(jsonReq("/sandbox", { sandboxId: "01A" })),
      ]);
      expect(first.status).toBe(201);
      expect(second.status).toBe(201);
      // Both callers get the same result as independent, readable responses.
      expect(await first.json()).toEqual(await second.json());
      expect(f.calls.filter((c) => c.startsWith("createContainer:"))).toHaveLength(1);
      expect(f.calls.filter((c) => c.startsWith("connectNetwork:"))).toHaveLength(0);
    });
  });
});

describe("GET /sandbox/:id (label-first)", () => {
  test("empty listManaged → 200 {exists:false}, no inspect", async () => {
    const f = makeFake({ rows: [] });
    await withBridge(f.client, async (handle) => {
      const res = await handle(req("/sandbox/ghost", { headers: auth() }));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ exists: false });
      expect(f.calls).toEqual(["listManaged:ghost"]);
    });
  });

  test("found → {exists, running, state, containerId, sessionIp, controlIp}", async () => {
    const f = makeFake({
      rows: [{ containerId: "c9", sandboxId: "01A", state: "running" }],
      inspect: {
        containerId: "c9",
        state: "running",
        running: true,
        networks: {
          "mosoo-sbx-01A": { ipAddress: "172.28.0.5" },
          "mosoo-control": { ipAddress: "172.29.0.9" },
        },
      },
    });
    await withBridge(f.client, async (handle) => {
      const res = await handle(req("/sandbox/01A", { headers: auth() }));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        exists: true,
        running: true,
        state: "running",
        containerId: "c9",
        sessionIp: "172.28.0.5",
        controlIp: "172.29.0.9",
      });
      expect(f.calls).toEqual(["listManaged:01A", "inspect"]);
    });
  });

  test("container vanished between list and inspect → {exists:false}", async () => {
    const f = makeFake({
      rows: [{ containerId: "c9", sandboxId: "01A", state: "running" }],
      inspect: null,
    });
    await withBridge(f.client, async (handle) => {
      const res = await handle(req("/sandbox/01A", { headers: auth() }));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ exists: false });
    });
  });
});

describe("POST /sandbox/:id/stop", () => {
  test("existing → stop called, {stopped:true}", async () => {
    const f = makeFake({ rows: [{ containerId: "c9", sandboxId: "01A", state: "running" }] });
    await withBridge(f.client, async (handle) => {
      const res = await handle(req("/sandbox/01A/stop", { method: "POST", headers: auth() }));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ stopped: true });
      expect(f.calls).toEqual(["listManaged:01A", "stop:c9"]);
    });
  });

  test("unknown → {stopped:false} 200, no stop call", async () => {
    const f = makeFake();
    await withBridge(f.client, async (handle) => {
      const res = await handle(req("/sandbox/ghost/stop", { method: "POST", headers: auth() }));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ stopped: false });
      expect(f.calls).toEqual(["listManaged:ghost"]);
    });
  });

  test("404 race (container gone before stop) → {stopped:false} 200", async () => {
    const f = makeFake({
      rows: [{ containerId: "c9", sandboxId: "01A", state: "running" }],
      stopThrows: new EngineApiError("docker stop c9 failed: HTTP 404 no such container", 404),
    });
    await withBridge(f.client, async (handle) => {
      const res = await handle(req("/sandbox/01A/stop", { method: "POST", headers: auth() }));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ stopped: false });
    });
  });
});

describe("DELETE /sandbox/:id (idempotent teardown)", () => {
  test("existing → stop(best-effort) → remove → removeNetwork(session net), {removed:true} 200", async () => {
    const f = makeFake({ rows: [{ containerId: "c9", sandboxId: "01A", state: "running" }] });
    await withBridge(f.client, async (handle) => {
      const res = await handle(req("/sandbox/01A", { method: "DELETE", headers: auth() }));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ removed: true });
      expect(f.calls).toEqual([
        "listManaged:01A",
        "stop:c9",
        "remove:c9",
        "removeNetwork:mosoo-sbx-01A",
      ]);
      // R-P2-22: teardown remove must carry force so a running container cannot 409 past stop.
      expect(f.removeArgs).toEqual([{ id: "c9", opts: { force: true } }]);
    });
  });

  test("unknown → {removed:false} 200, no stop/remove, net teardown still attempted", async () => {
    const f = makeFake();
    await withBridge(f.client, async (handle) => {
      const res = await handle(req("/sandbox/ghost", { method: "DELETE", headers: auth() }));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ removed: false });
      expect(f.calls).toEqual(["listManaged:ghost", "removeNetwork:mosoo-sbx-ghost"]);
      expect(f.removedNetworks).toEqual(["mosoo-sbx-ghost"]);
    });
  });

  test("404 swallowed via EngineApiError.status (no message-text matching)", async () => {
    const f = makeFake({
      rows: [{ containerId: "c9", sandboxId: "01A", state: "exited" }],
      removeThrows: new EngineApiError("docker rm c9 failed: HTTP 404 no such container", 404),
    });
    await withBridge(f.client, async (handle) => {
      const res = await handle(req("/sandbox/01A", { method: "DELETE", headers: auth() }));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ removed: false });
      expect(f.removedNetworks).toEqual(["mosoo-sbx-01A"]);
    });
  });

  test("non-404 remove error → 500", async () => {
    const f = makeFake({
      rows: [{ containerId: "c9", sandboxId: "01A", state: "running" }],
      removeThrows: new EngineApiError("docker rm c9 failed: HTTP 500 disk on fire", 500),
    });
    await withBridge(f.client, async (handle) => {
      const res = await handle(req("/sandbox/01A", { method: "DELETE", headers: auth() }));
      expect(res.status).toBe(500);
    });
  });
});

describe("POST /sandbox/:id/daemon (exec-proxy transport, R-P2-34 archive spool)", () => {
  const runningRow: ManagedRow = { containerId: "c1", sandboxId: "01A", state: "running" };

  // uuid shape of the spool basename — same token in the putFile call, the curl argv and the
  // cleanup rm is the whole contract of the spool sequence.
  const SPOOL_NAME_RE =
    /^mosoo-stdin-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

  test("body spool sequence: putFile(/tmp) → curl --data-binary @/tmp/mosoo-stdin-<uuid> → cleanup rm; marker parsed → original status+body", async () => {
    const f = makeFake({
      rows: [runningRow],
      execResult: { exitCode: 0, stdout: '{"ok":true}\n__MOSOO:201', stderr: "" },
    });
    await withBridge(f.client, async (handle) => {
      const res = await handle(
        jsonReq("/sandbox/01A/daemon", {
          method: "POST",
          path: "/api/execute",
          body: '{"command":"ls"}',
        }),
      );
      expect(res.status).toBe(201);
      expect(await res.text()).toBe('{"ok":true}');
      // PUT archive BEFORE the curl exec, cleanup rm exec AFTER it (success path)
      expect(f.calls).toEqual(["listManaged:01A", "putFile:c1", "exec:c1", "exec:c1"]);
      const spool = f.putFileArgs[0]!;
      expect(spool.containerId).toBe("c1");
      expect(spool.dirPath).toBe("/tmp");
      expect(spool.fileName).toMatch(SPOOL_NAME_RE);
      expect(spool.contents).toBe('{"command":"ls"}');
      expect(f.execCalls[0]!.containerId).toBe("c1");
      expect(f.execCalls[0]!.argv).toEqual([
        "curl",
        "-sS",
        "-X",
        "POST",
        "-o",
        "-",
        "-w",
        "\n__MOSOO:%{http_code}",
        "--data-binary",
        `@/tmp/${spool.fileName}`,
        "http://127.0.0.1:3000/api/execute",
      ]);
      expect(f.execCalls[1]!.argv).toEqual(["rm", "-f", `/tmp/${spool.fileName}`]);
    });
  });

  test("GET without body: no spool — no putFile, no --data-binary, single exec", async () => {
    const f = makeFake({
      rows: [runningRow],
      execResult: { exitCode: 0, stdout: "logline\n__MOSOO:200", stderr: "" },
    });
    await withBridge(f.client, async (handle) => {
      const res = await handle(
        jsonReq("/sandbox/01A/daemon", { method: "GET", path: "/api/process/p1/logs" }),
      );
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("logline");
      expect(f.calls).toEqual(["listManaged:01A", "exec:c1"]);
      expect(f.putFileArgs.length).toBe(0);
      expect(f.execCalls[0]!.argv).toEqual([
        "curl",
        "-sS",
        "-X",
        "GET",
        "-o",
        "-",
        "-w",
        "\n__MOSOO:%{http_code}",
        "http://127.0.0.1:3000/api/process/p1/logs",
      ]);
    });
  });

  test("headers map one -H per entry (argv never shell-quoted; spool token is a plain argv token)", async () => {
    const f = makeFake({
      rows: [runningRow],
      execResult: { exitCode: 0, stdout: "{}\n__MOSOO:200", stderr: "" },
    });
    await withBridge(f.client, async (handle) => {
      await handle(
        jsonReq("/sandbox/01A/daemon", {
          method: "post",
          path: "/api/execute",
          headers: { "content-type": "application/json", "x-mosoo-trace": "t+1" },
          body: "b",
        }),
      );
      expect(f.putFileArgs[0]!.contents).toBe("b");
      expect(f.execCalls[0]!.argv).toEqual([
        "curl",
        "-sS",
        "-X",
        "POST",
        "-o",
        "-",
        "-w",
        "\n__MOSOO:%{http_code}",
        "-H",
        "content-type: application/json",
        "-H",
        "x-mosoo-trace: t+1",
        "--data-binary",
        `@/tmp/${f.putFileArgs[0]!.fileName}`,
        "http://127.0.0.1:3000/api/execute",
      ]);
      expect(f.execCalls[1]!.argv).toEqual(["rm", "-f", `/tmp/${f.putFileArgs[0]!.fileName}`]);
    });
  });

  test("daemon 404 passes through with its body (worker sees identical status+body)", async () => {
    const f = makeFake({
      rows: [runningRow],
      execResult: { exitCode: 0, stdout: "not found\n__MOSOO:404", stderr: "" },
    });
    await withBridge(f.client, async (handle) => {
      const res = await handle(
        jsonReq("/sandbox/01A/daemon", { method: "GET", path: "/api/process/gone" }),
      );
      expect(res.status).toBe(404);
      expect(await res.text()).toBe("not found");
    });
  });

  test("exitCode ≠ 0 → 502", async () => {
    const f = makeFake({
      rows: [runningRow],
      execResult: { exitCode: 7, stdout: "", stderr: "curl: (7) Failed to connect" },
    });
    await withBridge(f.client, async (handle) => {
      const res = await handle(
        jsonReq("/sandbox/01A/daemon", { method: "GET", path: "/api/ping" }),
      );
      expect(res.status).toBe(502);
      const body = (await res.json()) as { error: string; stderr: string };
      expect(body.error).toContain("7");
      expect(body.stderr).toContain("Failed to connect");
    });
  });

  // R-P2-34: the spool is removed in `finally` — a failed curl must not leave the body file
  // behind; the 502 for the curl failure still wins over any cleanup noise.
  test("body + curl exitCode ≠ 0 → 502 AND the spool cleanup rm was still executed", async () => {
    const f = makeFake({
      rows: [runningRow],
      execResult: { exitCode: 7, stdout: "", stderr: "curl: (7) Failed to connect" },
    });
    await withBridge(f.client, async (handle) => {
      const res = await handle(
        jsonReq("/sandbox/01A/daemon", { method: "POST", path: "/api/execute", body: "b" }),
      );
      expect(res.status).toBe(502);
      expect(f.calls).toEqual(["listManaged:01A", "putFile:c1", "exec:c1", "exec:c1"]);
      expect(f.execCalls[1]!.argv).toEqual(["rm", "-f", `/tmp/${f.putFileArgs[0]!.fileName}`]);
    });
  });

  test("missing status marker → 502", async () => {
    const f = makeFake({
      rows: [runningRow],
      execResult: { exitCode: 0, stdout: "no marker here", stderr: "" },
    });
    await withBridge(f.client, async (handle) => {
      const res = await handle(
        jsonReq("/sandbox/01A/daemon", { method: "GET", path: "/api/ping" }),
      );
      expect(res.status).toBe(502);
    });
  });

  // Task-5 review minor (a): marker parsing is last-occurrence based — a body containing the
  // marker text must not shadow the real trailing `-w` marker.
  test("body containing an embedded \\n__MOSOO: decoy still parses the trailing real marker", async () => {
    // Real newlines, not the two-char escape: the decoy must match STATUS_MARKER for the pin to bite.
    const decoyBody = '{"note":"\n__MOSOO:500 decoy"}\n{"ok":true}';
    const f = makeFake({
      rows: [runningRow],
      execResult: { exitCode: 0, stdout: `${decoyBody}\n__MOSOO:200`, stderr: "" },
    });
    await withBridge(f.client, async (handle) => {
      const res = await handle(
        jsonReq("/sandbox/01A/daemon", { method: "GET", path: "/api/logs" }),
      );
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(decoyBody); // verbatim: decoy survives in the body
    });
  });

  test("non-numeric status marker → 502", async () => {
    const f = makeFake({
      rows: [runningRow],
      execResult: { exitCode: 0, stdout: '{"a":1}\n__MOSOO:abc', stderr: "" },
    });
    await withBridge(f.client, async (handle) => {
      const res = await handle(
        jsonReq("/sandbox/01A/daemon", { method: "GET", path: "/api/ping" }),
      );
      expect(res.status).toBe(502);
      expect(await res.json()).toEqual({
        error: "daemon response status marker missing or invalid",
      });
    });
  });

  test("unknown sandbox → 502, no exec issued", async () => {
    const f = makeFake({ rows: [] });
    await withBridge(f.client, async (handle) => {
      const res = await handle(
        jsonReq("/sandbox/ghost/daemon", { method: "GET", path: "/api/ping" }),
      );
      expect(res.status).toBe(502);
      expect(f.calls).toEqual(["listManaged:ghost"]);
    });
  });

  test("missing/invalid method or path → 400", async () => {
    const f = makeFake({ rows: [runningRow] });
    await withBridge(f.client, async (handle) => {
      const bad1 = await handle(jsonReq("/sandbox/01A/daemon", { path: "/api/ping" }));
      expect(bad1.status).toBe(400);
      const bad2 = await handle(
        jsonReq("/sandbox/01A/daemon", { method: "GET", path: "api/ping" }),
      );
      expect(bad2.status).toBe(400);
      const bad3 = await handle(
        jsonReq("/sandbox/01A/daemon", { method: "GE T", path: "/api/ping" }),
      );
      expect(bad3.status).toBe(400);
    });
  });

  test("object body is JSON-serialized into the spool contents", async () => {
    const f = makeFake({
      rows: [runningRow],
      execResult: { exitCode: 0, stdout: "{}\n__MOSOO:200", stderr: "" },
    });
    await withBridge(f.client, async (handle) => {
      await handle(
        jsonReq("/sandbox/01A/daemon", {
          method: "POST",
          path: "/api/write",
          body: { path: "/x" },
        }),
      );
      expect(f.putFileArgs[0]!.contents).toBe('{"path":"/x"}');
    });
  });
});

describe("R-P2-36 archive routes — GET/PUT /sandbox/:id/archive (host-mediated byte legs)", () => {
  const runningRow: ManagedRow = { containerId: "c1", sandboxId: "01A", state: "running" };

  test("PUT seeds the container archive (204), GET reads the same raw bytes back (200 octet-stream)", async () => {
    const f = makeFake({ rows: [runningRow] });
    await withBridge(f.client, async (handle) => {
      const payload = Uint8Array.from([0, 255, 7, 64, 128, 0]);
      const put = await handle(
        req("/sandbox/01A/archive?path=%2Fvar%2Fbackups&name=snap.sqsh", {
          method: "PUT",
          headers: auth(),
          body: payload,
        }),
      );
      expect(put.status).toBe(204);
      expect(await put.text()).toBe(""); // no daemon envelope, no JSON body
      const seeded = f.putFileBytesArgs[0]!;
      expect(seeded.containerId).toBe("c1");
      expect(seeded.dirPath).toBe("/var/backups");
      expect(seeded.fileName).toBe("snap.sqsh");
      expect(Array.from(seeded.contents)).toEqual([0, 255, 7, 64, 128, 0]);
      const res = await handle(
        req("/sandbox/01A/archive?path=%2Fvar%2Fbackups%2Fsnap.sqsh", { headers: auth() }),
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("application/octet-stream");
      expect(Array.from(new Uint8Array(await res.arrayBuffer()))).toEqual([0, 255, 7, 64, 128, 0]);
    });
    expect(f.calls).toEqual([
      "listManaged:01A",
      "putFileBytes:c1",
      "listManaged:01A",
      "getArchiveBytes:c1",
    ]);
  });

  test("engine 404 on GET ⇒ bridge 404 {error:'not found'} (status-based, R-P2-21)", async () => {
    const f = makeFake({ rows: [runningRow] });
    await withBridge(f.client, async (handle) => {
      const res = await handle(
        req("/sandbox/01A/archive?path=%2Fvar%2Fbackups%2Fghost.sqsh", { headers: auth() }),
      );
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "not found" });
    });
    expect(f.calls).toEqual(["listManaged:01A", "getArchiveBytes:c1"]);
  });

  test("non-404 engine error on GET propagates as 500", async () => {
    const f = makeFake({
      rows: [runningRow],
      archiveGetThrows: new EngineApiError("docker archive read failed: HTTP 500 boom", 500),
    });
    await withBridge(f.client, async (handle) => {
      const res = await handle(
        req("/sandbox/01A/archive?path=%2Fvar%2Fbackups%2Fa.sqsh", { headers: auth() }),
      );
      expect(res.status).toBe(500);
    });
  });

  test("non-404 engine error on PUT propagates as 500", async () => {
    const f = makeFake({
      rows: [runningRow],
      archivePutThrows: new EngineApiError("docker put failed: HTTP 403 permission denied", 403),
    });
    await withBridge(f.client, async (handle) => {
      const res = await handle(
        req("/sandbox/01A/archive?path=%2Fvar%2Fbackups&name=a.sqsh", {
          method: "PUT",
          headers: auth(),
          body: Uint8Array.from([1]),
        }),
      );
      expect(res.status).toBe(500);
    });
  });

  test("unknown sandbox row ⇒ 404 {error:'not found'} on both verbs, no archive call", async () => {
    const f = makeFake({ rows: [] });
    await withBridge(f.client, async (handle) => {
      const get = await handle(
        req("/sandbox/ghost/archive?path=%2Fvar%2Fbackups%2Fa.sqsh", { headers: auth() }),
      );
      expect(get.status).toBe(404);
      expect(await get.json()).toEqual({ error: "not found" });
      const put = await handle(
        req("/sandbox/ghost/archive?path=%2Fvar%2Fbackups&name=a.sqsh", {
          method: "PUT",
          headers: auth(),
          body: Uint8Array.from([1]),
        }),
      );
      expect(put.status).toBe(404);
    });
    expect(f.calls).toEqual(["listManaged:ghost", "listManaged:ghost"]);
  });

  test("GET 400s: missing path param, or path not starting with / — no engine call", async () => {
    const f = makeFake({ rows: [runningRow] });
    await withBridge(f.client, async (handle) => {
      const missing = await handle(req("/sandbox/01A/archive", { headers: auth() }));
      expect(missing.status).toBe(400);
      const relative = await handle(
        req("/sandbox/01A/archive?path=var%2Fbackups%2Fa.sqsh", { headers: auth() }),
      );
      expect(relative.status).toBe(400);
    });
    expect(f.calls).toEqual([]);
  });

  test("PUT 400s: bad dir path, missing name, empty name, name containing / — no engine call", async () => {
    const f = makeFake({ rows: [runningRow] });
    await withBridge(f.client, async (handle) => {
      const badPath = await handle(
        req("/sandbox/01A/archive?path=backups&name=a.sqsh", {
          method: "PUT",
          headers: auth(),
          body: Uint8Array.from([1]),
        }),
      );
      expect(badPath.status).toBe(400);
      const noName = await handle(
        req("/sandbox/01A/archive?path=%2Fvar%2Fbackups", {
          method: "PUT",
          headers: auth(),
          body: Uint8Array.from([1]),
        }),
      );
      expect(noName.status).toBe(400);
      const emptyName = await handle(
        req("/sandbox/01A/archive?path=%2Fvar%2Fbackups&name=", {
          method: "PUT",
          headers: auth(),
          body: Uint8Array.from([1]),
        }),
      );
      expect(emptyName.status).toBe(400);
      const nestedName = await handle(
        req("/sandbox/01A/archive?path=%2Fvar%2Fbackups&name=a%2Fb.sqsh", {
          method: "PUT",
          headers: auth(),
          body: Uint8Array.from([1]),
        }),
      );
      expect(nestedName.status).toBe(400);
    });
    expect(f.calls).toEqual([]);
  });

  test("token guard covers both archive routes (401 before any engine call)", async () => {
    const f = makeFake({ rows: [runningRow] });
    await withBridge(f.client, async (handle) => {
      const get = await handle(req("/sandbox/01A/archive?path=%2Fvar%2Fbackups%2Fa.sqsh"));
      expect(get.status).toBe(401);
      const put = await handle(
        req("/sandbox/01A/archive?path=%2Fvar%2Fbackups&name=a.sqsh", {
          method: "PUT",
          body: Uint8Array.from([1]),
        }),
      );
      expect(put.status).toBe(401);
    });
    expect(f.calls).toEqual([]);
  });

  test("other methods on the archive path fall through to router 404", async () => {
    const f = makeFake({ rows: [runningRow] });
    await withBridge(f.client, async (handle) => {
      const res = await handle(
        req("/sandbox/01A/archive?path=%2Fvar%2Fbackups%2Fa.sqsh", {
          method: "DELETE",
          headers: auth(),
        }),
      );
      expect(res.status).toBe(404);
    });
    expect(f.calls).toEqual([]);
  });
});

describe("GET /sandbox (list)", () => {
  test("maps listManaged to {sandboxes:[{sandboxId,state}]}", async () => {
    const f = makeFake({
      rows: [
        { containerId: "a", sandboxId: "S1", state: "running" },
        { containerId: "b", sandboxId: "S2", state: "exited" },
      ],
    });
    await withBridge(f.client, async (handle) => {
      const res = await handle(req("/sandbox", { headers: auth() }));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        sandboxes: [
          { sandboxId: "S1", state: "running" },
          { sandboxId: "S2", state: "exited" },
        ],
      });
      expect(f.calls).toEqual(["listManaged"]);
    });
  });
});

describe("reconcileSandboxNets (startup GC)", () => {
  test("two orphan session nets + one with a container → deletes 2, returns 2, leaves others", async () => {
    const f = makeFake({
      netNames: [
        "mosoo-sbx-orphan1",
        "mosoo-sbx-orphan2",
        "mosoo-sbx-live",
        "mosoo-control",
        "bridge",
      ],
      attachments: { "mosoo-sbx-live": ["c1"] },
    });
    const removed = await reconcileSandboxNets(f.client, sandbox);
    expect(removed).toBe(2);
    expect(f.removedNetworks).toEqual(["mosoo-sbx-orphan1", "mosoo-sbx-orphan2"]);
    expect(f.calls.some((c) => c.startsWith("removeNetwork:mosoo-control"))).toBe(false);
    expect(f.calls.some((c) => c.startsWith("removeNetwork:bridge"))).toBe(false);
  });

  test("zero session nets → 0, only a list call", async () => {
    const f = makeFake({ netNames: ["bridge", "host"] });
    expect(await reconcileSandboxNets(f.client, sandbox)).toBe(0);
    expect(f.removedNetworks.length).toBe(0);
  });
});

describe("bridge server wiring (email-bridge pattern)", () => {
  test("startSandboxLifecycleBridge serves the same handler over Bun.serve; url carries the live port; stop() tears it down", async () => {
    const f = makeFake();
    const bridge = startSandboxLifecycleBridge(cfg, { client: f.client });
    try {
      expect(bridge.url).toMatch(/^http:\/\/127\.0\.0\.1:[1-9][0-9]*$/);
      const res = await fetch(`${bridge.url}/health`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
      const guarded = await fetch(`${bridge.url}/sandbox`);
      expect(guarded.status).toBe(401);
    } finally {
      bridge.stop();
    }
  });
});

// R-P2-49(2): the route-level catch used to answer {error: message} with NO server-side trace —
// the RUN-4 turn-2 POST /sandbox 500 left the launcher log mute and the incident unreproducible.
// Unexpected (non-ResponseError) failures must log exactly one console.error line carrying
// method + pathname + the error text/stack, while deliberate Response bodies stay silent.
describe("route-catch observability (R-P2-49(2))", () => {
  test("handler throw ⇒ one console.error line with method+path+error text and unchanged 500 body", async () => {
    const f = makeFake({
      createThrows: new EngineApiError(
        "docker create mosoo-sandbox-01A failed: HTTP 500 boom",
        500,
      ),
    });
    const spy = spyOn(console, "error").mockImplementation(() => {});
    let lines: string[] = [];
    try {
      await withBridge(f.client, async (handle) => {
        const res = await handle(jsonReq("/sandbox", { sandboxId: "01A" }));
        expect(res.status).toBe(500);
        const body = (await res.json()) as { error: string };
        expect(body.error).toContain("HTTP 500 boom"); // same {error: message} contract
      });
      // Read the call log BEFORE mockRestore — restore clears mock.calls.
      lines = spy.mock.calls.map((parts) => parts.map((part) => String(part)).join(" "));
    } finally {
      spy.mockRestore();
    }
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("POST");
    expect(lines[0]).toContain("/sandbox");
    expect(lines[0]).toContain("HTTP 500 boom");
    // R-P2-6 lineage: headers/token must never ride the log line.
    expect(lines[0]).not.toContain(cfg.internalToken);
  });

  test("deliberate error responses (401 guard, 404 tail) stay silent", async () => {
    const f = makeFake();
    const spy = spyOn(console, "error").mockImplementation(() => {});
    let silentCalls = -1;
    try {
      await withBridge(f.client, async (handle) => {
        expect((await handle(req("/sandbox", { method: "POST", body: "{}" }))).status).toBe(401);
        expect((await handle(req("/nope", { headers: auth() }))).status).toBe(404);
      });
      silentCalls = spy.mock.calls.length; // before restore clears it
    } finally {
      spy.mockRestore();
    }
    expect(silentCalls).toBe(0);
  });
});

describe("ensureSessionNetwork (session address pool allocation)", () => {
  // docker0's 172.17/16 does not block 172.16/12 — design §5 pool arithmetic.
  const bridgeNets = [{ name: "docker0", subnets: ["172.17.0.0/16"] }];

  test("allocates the first free /24 into the create body", async () => {
    const f = makeFake({ networksWithSubnets: bridgeNets });
    await ensureSessionNetwork(f.client, sandbox, "mosoo-sbx-x");
    expect(f.ensureNetworkArgs).toHaveLength(1);
    expect(f.ensureNetworkArgs[0]!.body).toEqual(
      expect.objectContaining({
        Name: "mosoo-sbx-x",
        IPAM: { Driver: "default", Config: [{ Subnet: "172.16.0.0/24" }] },
      }),
    );
  });

  test("overlap-at-create retries with the next /24", async () => {
    const f = makeFake({
      networksWithSubnets: bridgeNets,
      ensureNetworkThrows: [
        new EngineApiError(
          'docker network create mosoo-sbx-x failed: HTTP 409 {"message":"Pool overlaps with other one on this address space"}',
          409,
        ),
      ],
    });
    await ensureSessionNetwork(f.client, sandbox, "mosoo-sbx-x");
    expect(f.ensureNetworkArgs).toHaveLength(2);
    const second = f.ensureNetworkArgs[1]!.body as any;
    expect(second.IPAM.Config[0].Subnet).toBe("172.16.1.0/24");
  });

  test("pool exhaustion raises the loud error", async () => {
    const tinyPool = { ...sandbox, sessionNetworkPool: "172.16.0.0/24" }; // capacity 1
    const f = makeFake({
      networksWithSubnets: [{ name: "mosoo-sbx-old", subnets: ["172.16.0.0/24"] }],
    });
    await expect(ensureSessionNetwork(f.client, tinyPool, "mosoo-sbx-x")).rejects.toThrow(
      /exhausted — capacity 1/,
    );
  });
});
