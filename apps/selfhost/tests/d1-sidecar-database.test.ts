import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SidecarDatabase } from "../src/d1/sidecar-database";
import { decodeWireRow, type WireRow } from "../src/d1/wire";

const all = (db: SidecarDatabase, sql: string, params: unknown[] = []) =>
  db.query({ sql, params: params as never, mode: "all" });

describe("SidecarDatabase", () => {
  test("run reports meta.changes and no-match UPDATE is 0", () => {
    const db = new SidecarDatabase(":memory:");
    db.execScript("CREATE TABLE t (a INTEGER)");
    const ins = db.query({ sql: "INSERT INTO t VALUES (?)", params: [1], mode: "run" });
    expect(ins.meta.changes).toBe(1);
    const noop = db.query({ sql: "UPDATE t SET a = 5 WHERE a = 999", params: [], mode: "run" });
    expect(noop.meta.changes).toBe(0);
  });

  test("blob columns survive the wire as exact bytes (boot_token_hash precedent)", () => {
    const db = new SidecarDatabase(":memory:");
    db.execScript("CREATE TABLE t (hash BLOB)");
    const bytes = new Uint8Array(Array.from({ length: 64 }, (_, i) => i));
    db.query({
      sql: "INSERT INTO t VALUES (?)",
      params: [{ $b64: Buffer.from(bytes).toString("base64") }],
      mode: "run",
    });
    const wireRow = all(db, "SELECT hash FROM t").results[0] as WireRow;
    const decoded = decodeWireRow(JSON.parse(JSON.stringify(wireRow)) as WireRow) as Record<
      string,
      unknown
    >;
    expect([...(decoded["hash"] as Uint8Array)]).toEqual([...bytes]);
  });

  test("batch is atomic: mid-batch failure rolls back prior writes (guard-error pattern)", async () => {
    const db = new SidecarDatabase(":memory:");
    db.execScript("CREATE TABLE t (a INTEGER CHECK (a > 0))");
    await expect(
      db.batch([
        { sql: "INSERT INTO t VALUES (?)", params: [1], mode: "run" },
        {
          sql: `SELECT CASE (SELECT changes() > 0) WHEN 1 THEN 1 ELSE json('constraint failed') END`,
          params: [],
          mode: "all",
        },
        { sql: "INSERT INTO t VALUES (?)", params: [-5], mode: "run" },
      ]),
    ).rejects.toThrow();
    expect(all(db, "SELECT COUNT(*) AS n FROM t").results[0]).toEqual({ n: 0 });
  });

  test("batch shares one connection: changes() sees earlier statements and RETURNING rows surface", async () => {
    const db = new SidecarDatabase(":memory:");
    db.execScript("CREATE TABLE t (a INTEGER)");
    const results = await db.batch([
      { sql: "INSERT INTO t VALUES (1)", params: [], mode: "run" },
      { sql: "INSERT INTO t VALUES (2)", params: [], mode: "run" },
      { sql: "UPDATE t SET a = a WHERE a > 0", params: [], mode: "run" },
      { sql: "SELECT changes() AS n", params: [], mode: "all" },
      { sql: "INSERT INTO t VALUES (3) RETURNING a", params: [], mode: "all" },
    ]);
    expect(results[2]!.meta.changes).toBe(2);
    expect(results[3]!.results[0]).toEqual({ n: 2 });
    expect(results[4]!.results[0]).toEqual({ a: 3 });
    expect(all(db, "SELECT COUNT(*) AS n FROM t").results[0]).toEqual({ n: 3 });
  });

  test("execScript applies multi-statement files (triggers included) and counts them", () => {
    const db = new SidecarDatabase(":memory:");
    const count = db.execScript(
      "CREATE TABLE t (a INTEGER);\nCREATE TRIGGER tr AFTER INSERT ON t BEGIN SELECT 1; END;\nINSERT INTO t VALUES (1);",
      { transaction: true },
    );
    expect(count).toBe(3);
  });

  test("execScript transaction rolls back a failing tail statement", () => {
    const db = new SidecarDatabase(":memory:");
    expect(() =>
      db.execScript("CREATE TABLE t (a INTEGER); INSERT INTO t VALUES (1); SELECT * FROM nope;", {
        transaction: true,
      }),
    ).toThrow();
    expect(all(db, "SELECT name FROM sqlite_master WHERE name = 't'").results).toEqual([]);
  });

  test("synchronous is FULL on file databases", () => {
    const path = join(mkdtempSync(join(tmpdir(), "ms-syn-")), "d1.sqlite");
    const db = new SidecarDatabase(path);
    expect(all(db, "PRAGMA synchronous").results[0]).toEqual({ synchronous: 2 });
    db.close();
  });

  test("closeGracefully drains batches, truncates the WAL, data survives reopen", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "ms-close-")), "d1.sqlite");
    const db = new SidecarDatabase(path);
    await db.batch([{ sql: "CREATE TABLE t (a INTEGER)", params: [], mode: "run" }]);
    await db.batch([{ sql: "INSERT INTO t VALUES (1)", params: [], mode: "run" }]);
    // BunFile caches its stat, so re-create the handle for every size read.
    const wal = () => Bun.file(path + "-wal").size;
    expect((await wal()) > 0).toBe(true);
    await db.closeGracefully();
    expect(await wal()).toBe(0);
    const again = new SidecarDatabase(path);
    expect(all(again, "SELECT COUNT(*) AS n FROM t").results[0]).toEqual({ n: 1 });
    again.close();
  });

  test("closeGracefully is idempotent and refuses later queries", async () => {
    const db = new SidecarDatabase(":memory:");
    await db.closeGracefully();
    await db.closeGracefully();
    expect(() => db.query({ sql: "SELECT 1", params: [], mode: "get" })).toThrow();
  });
});
