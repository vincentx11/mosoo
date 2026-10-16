import { describe, expect, test } from "bun:test";

import { SelfHostD1Database } from "../src/d1/client";
import { createTestD1Pair } from "./helpers/d1-pair";

describe("SelfHostD1Database", () => {
  test("prepare/all/first(col)/run/raw map to D1 shapes", async () => {
    const { client, close } = createTestD1Pair();
    await client.exec("CREATE TABLE t (a INTEGER, b BLOB)");
    const ins = await client
      .prepare("INSERT INTO t VALUES (?, ?)")
      .bind(7, new Uint8Array([9, 9]))
      .run();
    expect(ins.meta.changes).toBe(1);
    const rows = await client.prepare("SELECT a, b FROM t").all<{ a: number; b: Uint8Array }>();
    expect(rows.results[0]!.a).toBe(7);
    expect([...rows.results[0]!.b]).toEqual([9, 9]);
    const justA = await client.prepare("SELECT a, b FROM t WHERE a = 7").first<number>("a");
    expect(justA).toBe(7);
    const rawRows = await client
      .prepare("SELECT a FROM t WHERE a = 7")
      .raw<unknown[]>({ columnNames: true });
    expect(rawRows[0]).toEqual(["a"]);
    expect(rawRows[1]).toEqual([7]);
    const missing = await client.prepare("SELECT a FROM t WHERE a = 99").first();
    expect(missing).toBeNull();
    close();
  });

  test("batch returns rows for RETURNING and rolls back on failure", async () => {
    const { client, database, close } = createTestD1Pair();
    client.exec("CREATE TABLE t (a INTEGER NOT NULL)");
    const results = await client.batch([
      client.prepare("INSERT INTO t VALUES (1)"),
      client.prepare("INSERT INTO t VALUES (2) RETURNING a"),
    ]);
    expect(results[0]!.meta.changes).toBe(1);
    expect(results[1]!.results).toEqual([{ a: 2 }]);
    await expect(
      client.batch([
        client.prepare("INSERT INTO t VALUES (3)"),
        client.prepare("INSERT INTO t VALUES (NULL)"),
      ]),
    ).rejects.toThrow(/NULL constraint/iu);
    expect(
      database.query({ sql: "SELECT COUNT(*) AS n FROM t", params: [], mode: "all" }).results[0],
    ).toEqual({
      n: 2,
    });
    close();
  });

  test("401 without the token and SQL error text is preserved", async () => {
    const { database, close } = createTestD1Pair();
    const handler = (await import("../src/d1/sidecar-server")).createSidecarHandler({
      database,
      token: "0123456789abcdef0123",
    });
    const denied = await handler(new Request("http://sidecar.test/v1/ping"));
    expect(denied.status).toBe(401);
    const bad = await handler(
      new Request("http://sidecar.test/v1/query", {
        method: "POST",
        headers: {
          "x-mosoo-sidecar-token": "0123456789abcdef0123",
          "content-type": "application/json",
        },
        body: JSON.stringify({ sql: "SELECT * FROM nope", params: [], mode: "all" }),
      }),
    );
    expect(bad.status).toBe(422);
    expect((await bad.json()).error).toMatch(/nope/u);
    close();
  });

  test("late-installed globalThis.fetch is picked up when no fetch was injected", async () => {
    const originalFetch = globalThis.fetch;
    try {
      // Construct the client BEFORE installing the mock — the lazy capture
      // must not snapshot globalThis.fetch at construction time.
      const client = new SelfHostD1Database({
        url: "http://sidecar.test",
        token: "test-token-000000000",
      });
      let intercepted = false;
      globalThis.fetch = (async () => {
        intercepted = true;
        return Response.json({
          results: [],
          meta: {
            changes: 0,
            changed_db: false,
            duration: 0,
            last_row_id: 0,
            rows_read: 0,
            rows_written: 0,
            size_after: 0,
          },
          success: true,
        });
      }) as unknown as typeof globalThis.fetch;
      await client.prepare("SELECT 1").all();
      expect(intercepted).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("transport failure is marked D1_ERROR and keeps the cause", async () => {
    const cause = new TypeError("fetch failed: ECONNREFUSED 127.0.0.1:8790");
    const client = new SelfHostD1Database({
      url: "http://sidecar.test",
      token: "test-token-000000000",
      fetch: (async () => {
        throw cause;
      }) as unknown as typeof globalThis.fetch,
    });
    let caught: unknown;
    try {
      await client.prepare("SELECT 1").all();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain("D1_ERROR");
    expect((caught as Error).message).not.toContain("ECONNREFUSED");
    expect((caught as Error).cause).toBe(cause);
  });
});
