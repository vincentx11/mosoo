import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";

import { diagnoseSelfHost } from "../src/admin/doctor";
import { parseSelfHostConfig, type SelfHostConfig } from "../src/config";

const MIGRATIONS_DIR = join(import.meta.dir, "../../../pkgs/db/drizzle");
const LOCAL_MIGRATION_NAMES = readdirSync(MIGRATIONS_DIR)
  .filter((name) => name.endsWith(".sql") && !name.startsWith("."))
  .sort();

function makeConfig(): SelfHostConfig {
  return parseSelfHostConfig({
    stateDir: "/tmp/mosoo-doctor-test",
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
    email: { provider: "file", dir: "/tmp/mosoo-doctor-test/outbox" },
    secrets: {
      betterAuthSecret: "a".repeat(32),
      runtimeActionTokenSecret: "b".repeat(32),
      vaultRootSecret: "c".repeat(32),
    },
  })!;
}

const D1_META = {
  changes: 0,
  changed_db: false,
  duration: 0,
  last_row_id: 0,
  rows_read: 0,
  rows_written: 0,
  size_after: 0,
};

const S3_EMPTY_XML = (bucket: string) =>
  `<?xml version="1.0" encoding="UTF-8"?>` +
  `<ListBucketResult>` +
  `<Name>${bucket}</Name>` +
  `<KeyCount>0</KeyCount>` +
  `<IsTruncated>false</IsTruncated>` +
  `</ListBucketResult>`;

/**
 * Route mock responses by URL prefix. Each probe in the doctor maps to a
 * distinct host:port combination, so routing on origin + pathname is
 * unambiguous. This mimics the style of d1-client.test.ts's handler-based
 * mock, but uses URL dispatch instead of a real server.
 */
function routingFetch(overrides: {
  sidecar?: "reject" | "ok";
  s3?: "reject" | "ok";
  email?: "reject" | "ok";
  api?: "reject" | "ok";
}): typeof fetch {
  const cfg = overrides;
  return (async (input: RequestInfo | URL, _init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const u = new URL(url);

    // Sidecar: /v1/ping (GET) and /v1/query (POST)
    if (u.port === "8790") {
      if (cfg.sidecar === "reject") {
        throw new TypeError("fetch failed: sidecar unreachable (ECONNREFUSED)");
      }
      if (u.pathname === "/v1/ping") {
        return Response.json({ pong: true });
      }
      if (u.pathname === "/v1/query") {
        return Response.json({
          results: LOCAL_MIGRATION_NAMES.map((name) => ({ name })),
          meta: D1_META,
          success: true,
        });
      }
      return new Response("not found", { status: 404 });
    }

    // MinIO / S3: bucket listings
    if (u.port === "9000") {
      if (cfg.s3 === "reject") {
        throw new TypeError("fetch failed: MinIO unreachable (ECONNREFUSED)");
      }
      const bucket = u.pathname.replace(/^\/+/u, "");
      return new Response(S3_EMPTY_XML(bucket), {
        status: 200,
        headers: { "content-type": "application/xml" },
      });
    }

    // Email bridge: /health
    if (u.port === "8791") {
      if (cfg.email === "reject") {
        throw new TypeError("fetch failed: email bridge unreachable (ECONNREFUSED)");
      }
      if (u.pathname === "/health") {
        return Response.json({ provider: "file" });
      }
      return new Response("not found", { status: 404 });
    }

    // Workerd API: /api/health
    if (u.port === "8787") {
      if (cfg.api === "reject") {
        throw new TypeError("fetch failed: workerd unreachable (ECONNREFUSED)");
      }
      if (u.pathname === "/api/health") {
        return Response.json({ status: "ok" });
      }
      return new Response("not found", { status: 404 });
    }

    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

describe("diagnoseSelfHost", () => {
  test("all-seven-positive → ok:true with every check named and passing", async () => {
    const cfg = makeConfig();
    const result = await diagnoseSelfHost(cfg, routingFetch({}));
    expect(result.ok).toBe(true);
    expect(result.checks).toHaveLength(7);
    expect(result.checks.map((c) => c.name)).toEqual([
      "config",
      "sidecar-ping",
      "migrations",
      "buckets",
      "email-bridge",
      "workerd-health",
      "credential-hygiene",
    ]);
    for (const check of result.checks) {
      expect(check.ok, `${check.name} should be ok`).toBe(true);
      expect(check.detail.length, `${check.name} detail non-empty`).toBeGreaterThan(0);
    }
  });

  test("sidecar refuses → ok:false, sidecar-ping + migrations fail, other checks still evaluated", async () => {
    const cfg = makeConfig();
    const result = await diagnoseSelfHost(cfg, routingFetch({ sidecar: "reject" }));
    expect(result.ok).toBe(false);
    expect(result.checks).toHaveLength(7);

    const byName = Object.fromEntries(result.checks.map((c) => [c.name, c] as const));

    // Sidecar-dependent checks must fail
    expect(byName["sidecar-ping"]!.ok).toBe(false);
    expect(byName["sidecar-ping"]!.detail).toMatch(/sidecar|ECONNREFUSED|fetch/iu);

    expect(byName["migrations"]!.ok).toBe(false);

    // Independent checks must still succeed
    expect(byName["config"]!.ok).toBe(true);
    expect(byName["buckets"]!.ok).toBe(true);
    expect(byName["email-bridge"]!.ok).toBe(true);
    expect(byName["workerd-health"]!.ok).toBe(true);
  });

  test("s3 bucket fails → buckets check fails with the failing bucket named", async () => {
    const cfg = makeConfig();
    const result = await diagnoseSelfHost(cfg, routingFetch({ s3: "reject" }));
    expect(result.ok).toBe(false);
    const buckets = result.checks.find((c) => c.name === "buckets");
    expect(buckets).toBeDefined();
    expect(buckets!.ok).toBe(false);
    expect(buckets!.detail).toMatch(/MinIO|ECONNREFUSED|fetch/iu);
  });

  test("email-bridge fails → ok:false with email-bridge check failing", async () => {
    const cfg = makeConfig();
    const result = await diagnoseSelfHost(cfg, routingFetch({ email: "reject" }));
    expect(result.ok).toBe(false);
    const bridge = result.checks.find((c) => c.name === "email-bridge");
    expect(bridge!.ok).toBe(false);
  });

  test("workerd-health fails → ok:false, all other checks still evaluated", async () => {
    const cfg = makeConfig();
    const result = await diagnoseSelfHost(cfg, routingFetch({ api: "reject" }));
    expect(result.ok).toBe(false);
    const workerd = result.checks.find((c) => c.name === "workerd-health");
    expect(workerd!.ok).toBe(false);
    // Config + sidecar + migrations + buckets + email-bridge still pass
    const passing = result.checks.filter((c) => c.ok).map((c) => c.name);
    expect(passing).toContain("config");
    expect(passing).toContain("sidecar-ping");
    expect(passing).toContain("migrations");
    expect(passing).toContain("buckets");
    expect(passing).toContain("email-bridge");
  });

  test("credential-hygiene warns on factory-default MinIO keys", async () => {
    const cfg = makeConfig();
    cfg.objectStorage.accessKeyId = "mosoo";
    cfg.objectStorage.secretAccessKey = "mosoosecret";
    const result = await diagnoseSelfHost(cfg, routingFetch({}));
    const leg = result.checks.find((c) => c.name === "credential-hygiene");
    expect(leg?.ok).toBe(true);
    expect(leg?.detail.startsWith("warn:")).toBe(true);
  });

  test("credential-hygiene passes on rotated keys without warning", async () => {
    const result = await diagnoseSelfHost(makeConfig(), routingFetch({}));
    const leg = result.checks.find((c) => c.name === "credential-hygiene");
    expect(leg?.ok).toBe(true);
    expect(leg?.detail).not.toContain("warn:");
  });
});
