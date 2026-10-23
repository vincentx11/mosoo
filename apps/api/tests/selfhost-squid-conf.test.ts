import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseSelfHostConfig, type SelfHostConfig } from "@mosoo/selfhost/config";
import { ensureSquid } from "@mosoo/selfhost/sandbox/squid";

type SquidDockerClient = Parameters<typeof ensureSquid>[0];

// Live incident 2026-10-30 (Linux VM, first compose-lane boot): the launcher passes
// HostConfig.Binds in ITS OWN filesystem (stateDir=/var/lib/mosoo) but the daemon resolves
// sources host-side. The missing source was auto-created as a directory and the squid file
// bind died with "not a directory" in a restart loop. The fix routes bind sources through
// the optional cfg.hostStateDir (compose .env: MOSOO_HOST_STATE_DIR).
function makeConfig(overrides: Record<string, unknown> = {}): SelfHostConfig {
  const stateDir = mkdtempSync(join(tmpdir(), "msq-squid-"));
  const raw = {
    stateDir,
    internalToken: "0123456789abcdef0123",
    api: { host: "0.0.0.0", port: 8787, publicOrigin: "http://127.0.0.1:8787" },
    sidecar: { host: "127.0.0.1", port: 8790 },
    emailBridge: { host: "127.0.0.1", port: 8791 },
    objectStorage: {
      endpoint: "http://127.0.0.1:9000",
      region: "us-east-1",
      accessKeyId: "ak",
      secretAccessKey: "sk",
      buckets: { file: "mosoo-file", backup: "mosoo-sandbox-state" },
    },
    queue: { deliveryEnabled: false },
    email: { provider: "file", dir: `${stateDir}/email` },
    secrets: {
      betterAuthSecret: "a".repeat(32),
      runtimeActionTokenSecret: "b".repeat(32),
      vaultRootSecret: "c".repeat(32),
    },
    sandbox: {
      image: "mosoo-driver:test",
      egress: {
        mode: "proxy",
        proxyOrigin: "http://127.0.0.1:3128",
        image: "ubuntu/squid:test",
        hostPort: 3128,
      },
    },
    ...overrides,
  };
  const parsed = parseSelfHostConfig(raw);
  if (parsed === null) throw new Error("squid test config failed to parse");
  return parsed;
}

interface SquidCallRecorder {
  createBody: any;
  writtenPaths: string[];
}

function fakeClient(recorder: SquidCallRecorder): SquidDockerClient {
  return {
    async ensureNetwork() {},
    async inspect() {
      return null; // no mosoo-squid container ⇒ full create path
    },
    async createContainer(body: unknown) {
      recorder.createBody = body;
      return "deadbeef";
    },
    async start() {},
    async pull() {},
    async exec() {
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  } as unknown as SquidDockerClient;
}

describe("ensureSquid bind source (hostStateDir)", () => {
  test("hostStateDir set ⇒ bind uses the daemon-side path, write stays container-side", async () => {
    const cfg = makeConfig({ hostStateDir: "/opt/mosoo/docker/state" });
    const recorder: SquidCallRecorder = { createBody: null, writtenPaths: [] };
    await ensureSquid(fakeClient(recorder), cfg, async (path) => {
      recorder.writtenPaths.push(path);
    });
    expect(recorder.createBody.HostConfig.Binds).toEqual([
      "/opt/mosoo/docker/state/sandbox/squid.conf:/etc/squid/squid.conf:ro",
    ]);
    expect(recorder.writtenPaths).toEqual([`${cfg.stateDir}/sandbox/squid.conf`]);
  });
  test("hostStateDir absent ⇒ bind keeps the historical stateDir path (direct lane unchanged)", async () => {
    const cfg = makeConfig();
    expect(cfg.hostStateDir).toBeUndefined();
    const recorder: SquidCallRecorder = { createBody: null, writtenPaths: [] };
    await ensureSquid(fakeClient(recorder), cfg, async () => {});
    expect(recorder.createBody.HostConfig.Binds).toEqual([
      `${cfg.stateDir}/sandbox/squid.conf:/etc/squid/squid.conf:ro`,
    ]);
  });
});

describe("selfHostConfigSchema hostStateDir", () => {
  test("empty string is rejected (a host path must be absolute-nonempty)", () => {
    const raw = { ...makeConfigRaw(), hostStateDir: "" };
    expect(() => parseSelfHostConfig(raw)).toThrow();
  });
});

// Schema probe needs the raw record, not the parsed config — parse fills defaults.
function makeConfigRaw(): Record<string, unknown> {
  const stateDir = mkdtempSync(join(tmpdir(), "msq-schema-"));
  return {
    stateDir,
    internalToken: "0123456789abcdef0123",
    api: { publicOrigin: "http://127.0.0.1:8787" },
    objectStorage: {
      endpoint: "http://127.0.0.1:9000",
      region: "us-east-1",
      accessKeyId: "ak",
      secretAccessKey: "sk",
      buckets: { file: "mosoo-file", backup: "mosoo-sandbox-state" },
    },
    queue: { deliveryEnabled: false },
    email: { provider: "file", dir: `${stateDir}/email` },
    secrets: {
      betterAuthSecret: "a".repeat(32),
      runtimeActionTokenSecret: "b".repeat(32),
      vaultRootSecret: "c".repeat(32),
    },
  };
}
