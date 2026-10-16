import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseSelfHostConfig } from "../src/config";
import { SelfHostD1Database } from "../src/d1/client";
import { startSidecarServer, type SidecarHandle } from "../src/d1/sidecar-server";

const stateDir = mkdtempSync(join(tmpdir(), "mosoo-selfhost-sidecar-"));
const cfg = parseSelfHostConfig({
  stateDir,
  internalToken: "0123456789abcdef0123",
  api: { host: "127.0.0.1", port: 8787, publicOrigin: "http://127.0.0.1:8787" },
  sidecar: { host: "127.0.0.1", port: 0 },
  emailBridge: { host: "127.0.0.1", port: 8791 },
  objectStorage: {
    endpoint: "http://127.0.0.1:9000",
    region: "us-east-1",
    accessKeyId: "ak",
    secretAccessKey: "sk",
    buckets: { file: "mosoo-file", backup: "mosoo-sandbox-state" },
  },
  queue: {},
  email: { provider: "file", dir: join(stateDir, "outbox") },
  secrets: {
    betterAuthSecret: "a".repeat(32),
    runtimeActionTokenSecret: "b".repeat(32),
    vaultRootSecret: "c".repeat(32),
  },
})!;

describe("startSidecarServer", () => {
  let server: SidecarHandle;
  let url: string;

  beforeAll(() => {
    server = startSidecarServer(cfg);
    url = `http://127.0.0.1:${server.port}`;
  });

  afterAll(async () => {
    await server.stop(true);
  });

  test("ping answers over real HTTP", async () => {
    const ping = await fetch(`${url}/v1/ping`, {
      headers: { "x-mosoo-sidecar-token": cfg.internalToken },
    });
    expect(ping.status).toBe(200);
    expect((await ping.json()).pong).toBe(true);
  });

  test("query and blob rows round-trip over a real socket", async () => {
    const client = new SelfHostD1Database({ url, token: cfg.internalToken });
    await client.exec("CREATE TABLE kv (k TEXT, v BLOB)");
    await client
      .prepare("INSERT INTO kv VALUES (?, ?)")
      .bind("a", new Uint8Array([1, 2, 253]))
      .run();
    const row = await client.prepare("SELECT k, v FROM kv").first<{ k: string; v: Uint8Array }>();
    expect(row!.k).toBe("a");
    expect([...row!.v!]).toEqual([1, 2, 253]);
    const results = await client.batch([client.prepare("SELECT k FROM kv")]);
    expect(results[0]!.results).toEqual([{ k: "a" }]);
  });

  test("sidecar failures surface the D1_ERROR marker (graphql whitelist dependency)", async () => {
    const client = new SelfHostD1Database({ url, token: cfg.internalToken });
    await expect(client.prepare("SELECT * FROM no_such_table").all()).rejects.toThrow(
      /self-host D1_ERROR/u,
    );
  });

  test("401 on missing or wrong token, 422 keeps SQL error text over the wire", async () => {
    const missing = await fetch(`${url}/v1/ping`);
    expect(missing.status).toBe(401);
    const wrong = await fetch(`${url}/v1/query`, {
      method: "POST",
      headers: { "x-mosoo-sidecar-token": "wrong-token", "content-type": "application/json" },
      body: JSON.stringify({ sql: "SELECT 1", params: [], mode: "all" }),
    });
    expect(wrong.status).toBe(401);
    const bad = await fetch(`${url}/v1/query`, {
      method: "POST",
      headers: { "x-mosoo-sidecar-token": cfg.internalToken, "content-type": "application/json" },
      body: JSON.stringify({ sql: "SELECT * FROM nope", params: [], mode: "all" }),
    });
    expect(bad.status).toBe(422);
    expect((await bad.json()).error).toMatch(/nope/u);
  });
});

// WAL checkpoint + socket close verification. Uses its own mkdtemp stateDir so a second
// SidecarDatabase opening the shared file can never hit SQLITE_BUSY against the main describe's
// connection (per task-3 brief pre-logged ruling: mkdtemp is compliant).
test("handle.stop checkpoints the WAL and closes the socket", async () => {
  const isolateDir = mkdtempSync(join(tmpdir(), "mosoo-selfhost-sidecar-wal-"));
  const isolateCfg = parseSelfHostConfig({
    ...cfg,
    stateDir: isolateDir,
    sidecar: { host: "127.0.0.1", port: 0 },
  })!;
  const handle = startSidecarServer(isolateCfg);
  const base = `http://127.0.0.1:${handle.port}`;
  const client = new SelfHostD1Database({ url: base, token: isolateCfg.internalToken });
  // Force a write so the WAL file actually exists before stop().
  await client.exec("CREATE TABLE walprobe (k TEXT)");
  await client.prepare("INSERT INTO walprobe VALUES (?)").bind("x").run();
  const walPath = join(isolateDir, "d1", "mosoo.sqlite-wal");
  expect(Bun.file(walPath).size).toBeGreaterThan(0);
  await handle.stop();
  await handle.stop(); // idempotent
  expect(Bun.file(walPath).size).toBe(0);
  // After stop the port no longer serves: a direct fetch rejects (ECONNREFUSED);
  // through an inherited HTTP proxy it comes back 502. Either way not a served 200.
  const afterStop = await fetch(`${base}/v1/ping`)
    .then((r) => r.status)
    .catch(() => 0);
  expect(afterStop).not.toBe(200);
});
