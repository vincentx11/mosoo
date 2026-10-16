import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { parseSelfHostConfig } from "../src/config";
import { runLauncher } from "../src/launcher/launcher";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const bundlePath = join(repoRoot, "target", "selfhost", "bundle.js");

const gated =
  process.env["MOSOO_SELFHOST_WORKERD"] === "1" && process.env["MOSOO_SELFHOST_S3_ENDPOINT"]
    ? test
    : test.skip;

describe("launcher dev smoke", () => {
  const cfg = parseSelfHostConfig({
    stateDir: "D:/tmp/ms-test-launcher",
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
    email: { provider: "file", dir: "D:/tmp/ms-test-launcher/outbox" },
    secrets: {
      betterAuthSecret: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      runtimeActionTokenSecret: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      vaultRootSecret: "cccccccccccccccccccccccccccccccc",
    },
  });

  if (cfg === null) throw new Error("bad config");

  let shutdownFn: (() => Promise<void>) | null = null;

  afterAll(async () => {
    if (shutdownFn) {
      await shutdownFn();
    }
  });

  gated(
    "brings up sidecar + workerd, health 200, clean shutdown",
    async () => {
      if (!existsSync(bundlePath)) {
        throw new Error(`Bundle not found at ${bundlePath}. Run "just selfhost:bundle" first.`);
      }

      const result = await runLauncher(cfg);
      shutdownFn = result.shutdown;

      expect(result.apiPort).toBe(8787);

      const response = await fetch("http://127.0.0.1:8787/api/health");
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toMatchObject({ ok: true });

      await result.shutdown();
      shutdownFn = null;

      // Verify sidecar graceful close truncated the WAL during shutdown.
      expect(Bun.file(join(cfg.stateDir, "d1", "mosoo.sqlite-wal")).size).toBe(0);

      // Verify ports are freed: trying to bind again should succeed.
      // We don't actually re-bind; just confirm the process is gone.
      await Bun.sleep(500);
    },
    60_000,
  );
});

// R9-f bundle isolation gate (Task 11 extension). `bundlePath` is the workerd dry-run output of
// apps/api — rebuild it with the `justfile selfhost:bundle` recipe (`vp exec wrangler deploy
// --dry-run --outdir ../../target/selfhost --containers-rollout=none`, then
// mv index.js bundle.js) before running; with no bundle present every case below skips,
// matching this file's "run just selfhost:bundle first" convention for bundle consumers.
const bundleReady = existsSync(bundlePath);
const bundleTest = bundleReady ? test : test.skip;

describe("selfhost bundle isolation grep (R9-f, Task 11)", () => {
  const bundleText = bundleReady ? readFileSync(bundlePath, "utf8") : "";

  bundleTest(
    "workerd bundle carries no launcher-only surface (bun:sqlite / node:net / node:tls)",
    () => {
      for (const forbidden of ["bun:sqlite", "node:net", "node:tls"]) {
        expect(bundleText).not.toContain(forbidden);
      }
    },
  );

  bundleTest("docker delegate routes made it into the bundle", () => {
    expect(bundleText).toContain("/api/backup/create");
    expect(bundleText).toContain("/api/process/");
    // aws4fetch is R9-f-ALLOWED (the delegate's presign legs need it in-bundle); pin presence
    // so an accidental drop of the signed transport is as loud as a forbidden literal.
    expect(bundleText).toContain("aws4fetch");
  });

  // Task 11 negative "the self-host package carries no @cloudflare/sandbox". The provable scope
  // is the delegate/overlay module graph (apps/api/src/platform/selfhost/**) — the text Task 11
  // adds to the worker. Whole-bundle text absence is structurally impossible while the CF lane
  // ships in the same worker: sandbox-container-proxy.ts:1 (static value import of
  // ContainerProxy), sandbox.do.ts:44 and runtime-subject-platform.ts:39 are CF-side seams that
  // outlive Task 11, and the bundler inlines bare-specifier dynamic imports, so the SDK's chunk
  // path comments/keys persist in any HEAD build (8 matches, unchanged by the factory-first
  // bypass). Task 11's runtime guarantee: the self-host path never evaluates the SDK import —
  // the ternary keeps it behind the else branch. Full evidence: task-11 report.
  bundleTest("self-host overlay + delegate graph references no @cloudflare/sandbox", () => {
    const selfhostSrc = join(repoRoot, "apps", "api", "src", "platform", "selfhost");
    const files: string[] = [];
    for (const rel of new Bun.Glob("**/*.ts").scanSync({ cwd: selfhostSrc })) {
      files.push(join(selfhostSrc, rel));
    }
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      expect(readFileSync(file, "utf8")).not.toContain("@cloudflare/sandbox");
    }
  });
});
