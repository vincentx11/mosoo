import { describe, expect, test } from "bun:test";

import { handleSelfHostTick } from "../src/platform/selfhost/tick";

const config = {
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
  queue: { deliveryEnabled: true },
  email: { provider: "file", dir: "/tmp/ms/outbox" },
  secrets: {
    betterAuthSecret: "a".repeat(32),
    runtimeActionTokenSecret: "b".repeat(32),
    vaultRootSecret: "c".repeat(32),
  },
};

const baseEnv = { MOSOO_SELFHOST_CONFIG: config, POSTHOG_API_HOST: "x" } as never;

interface CapturedQuery {
  sql: string;
  params: unknown[];
}

function captureSidecarQueries(): { queries: CapturedQuery[]; restore(): void } {
  const realFetch = globalThis.fetch;
  const queries: CapturedQuery[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const bodyText = String(init?.body ?? "{}");
    if (url.endsWith("/v1/query")) {
      const wire = JSON.parse(bodyText) as { sql: string; params: unknown[] };
      queries.push({ sql: wire.sql, params: wire.params });
      return Response.json({ results: [], meta: { changes: 0 } });
    }
    if (url.endsWith("/v1/batch")) {
      const wire = JSON.parse(bodyText) as { statements: { sql: string; params: unknown[] }[] };
      for (const statement of wire.statements) {
        queries.push({ sql: statement.sql, params: statement.params });
      }
      return Response.json({
        results: wire.statements.map(() => ({ results: [], meta: { changes: 0 } })),
      });
    }
    if (url.endsWith("/v1/exec")) {
      return Response.json({ count: 0 });
    }
    // Hermetic: never leave the process for any other endpoint.
    return Response.json({ ok: true });
  }) as typeof globalThis.fetch;
  return { queries, restore: () => (globalThis.fetch = realFetch) };
}

describe("handleSelfHostTick", () => {
  test("deliveryEnabled=true ⇒ injected scheduled runs, lease sweep runs before deliverDue", async () => {
    const capture = captureSidecarQueries();
    let status: number;
    const before = Date.now();
    const scheduledCalls: Array<{ env: unknown; scheduledTime: number }> = [];
    try {
      const request = new Request("http://127.0.0.1:8787/__selfhost/tick", {
        method: "POST",
        headers: { "x-mosoo-selfhost-token": config.internalToken },
      });
      const response = await handleSelfHostTick(request, baseEnv, async (env, scheduledTime) => {
        scheduledCalls.push({ env, scheduledTime });
      });
      status = response.status;
    } finally {
      capture.restore();
    }
    expect(status).toBe(200);

    // The bridge runs the worker's OWN scheduled() (injected) exactly once, on
    // the raw env (scheduled() applies the overlay itself) with a fresh clock.
    expect(scheduledCalls.length).toBe(1);
    expect(scheduledCalls[0]!.env).toBe(baseEnv);
    expect(scheduledCalls[0]!.scheduledTime).toBeGreaterThanOrEqual(before);
    expect(scheduledCalls[0]!.scheduledTime).toBeLessThanOrEqual(Date.now());

    const sqls = capture.queries.map((query) => query.sql);
    const leaseIdx = sqls.findIndex((sql) => sql.includes("last_error = 'lease expired'"));
    const dueIdx = sqls.findIndex(
      (sql) => sql.includes("FROM queue_delivery") && sql.includes("ORDER BY visible_at"),
    );
    expect(leaseIdx).toBeGreaterThanOrEqual(0); // sweep ran at all
    expect(dueIdx).toBeGreaterThanOrEqual(0); // deliverDue polled after
    expect(leaseIdx).toBeLessThan(dueIdx); // strict order: recover-then-deliver
    // Lease window flows from config.queue.leaseTimeoutMs (Task 1 default 900_000).
    const sweep = capture.queries[leaseIdx]!;
    expect(sweep.params[0]).toBe(sweep.params[1]); // visible_at = updated_at = now
    expect(Number(sweep.params[2])).toBe(Number(sweep.params[0]) - 900_000);
  });
});
