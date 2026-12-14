import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SidecarDatabase } from "../src/d1/sidecar-database";
import {
  DEFAULT_MIGRATIONS_DIR,
  applyPendingMigrations,
  findPendingMigrations,
  listLocalMigrations,
  migrationDbFromSidecar,
} from "../src/db/ledger";

function tempMigrationsDir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "ms-mig-"));
  for (const [name, sql] of Object.entries(files)) writeFileSync(join(dir, name), sql);
  return dir;
}

describe("migration ledger", () => {
  test("applies sorted files once, records the ledger, second run is a no-op", async () => {
    const dir = tempMigrationsDir({
      "0002_second.sql": "INSERT INTO t (a) VALUES (2);",
      "0001_first.sql": "CREATE TABLE t (a INTEGER);",
    });
    const database = new SidecarDatabase(":memory:");
    const applied = await applyPendingMigrations(migrationDbFromSidecar(database), dir);
    expect(applied).toEqual(["0001_first.sql", "0002_second.sql"]);
    expect(await applyPendingMigrations(migrationDbFromSidecar(database), dir)).toEqual([]);
    const rows = database.query({ sql: "SELECT a FROM t ORDER BY a", params: [], mode: "all" });
    expect(rows.results).toEqual([{ a: 2 }]);
  });

  test("a failing statement mid-file rolls back the whole file and leaves the ledger clean", async () => {
    const dir = tempMigrationsDir({
      "0001_bad.sql": "CREATE TABLE t (a INTEGER); SELECT * FROM nope;",
    });
    const database = new SidecarDatabase(":memory:");
    await expect(applyPendingMigrations(migrationDbFromSidecar(database), dir)).rejects.toThrow();
    expect(
      database.query({
        sql: "SELECT name FROM sqlite_master WHERE name IN ('t','d1_migrations')",
        params: [],
        mode: "all",
      }).results,
    ).toEqual([]);
  });

  test("unknown remote migrations abort the run (append-only guard)", () => {
    expect(() => findPendingMigrations(["0001_a.sql"], ["0001_a.sql", "0009_ghost.sql"])).toThrow(
      /unknown/iu,
    );
    expect(() => findPendingMigrations([], ["0001_a.sql"])).toThrow(/no migration sql files/iu);
    expect(findPendingMigrations(["0001_a.sql", "0002_b.sql"], ["0001_a.sql"])).toEqual([
      "0002_b.sql",
    ]);
  });

  test("a renumbered applied migration is recognised by its old file name", () => {
    // The 2026-11-23 merge of upstream moved our queue-delivery migration from 0020 to
    // 0021 because upstream claimed the 0020 slot; databases that already applied it
    // still record the old 0020 file name in their ledger. That record must not trip
    // the append-only guard, and the renumbered file must not be re-applied.
    const local = [
      "0019_native_checkpoint_receipts.sql",
      "0020_session-thought-lookup.sql",
      "0021_selfhost-queue-delivery.sql",
    ];
    const applied = ["0019_native_checkpoint_receipts.sql", "0020_selfhost-queue-delivery.sql"];
    expect(() => findPendingMigrations(local, applied)).not.toThrow();
    expect(findPendingMigrations(local, applied)).toEqual(["0020_session-thought-lookup.sql"]);
    // A database that never applied either name still gets the full set in order.
    expect(findPendingMigrations(local, [])).toEqual(local);
  });

  test("the real drizzle chain applies to a fresh database file", async () => {
    const local = listLocalMigrations(DEFAULT_MIGRATIONS_DIR);
    expect(local.length).toBeGreaterThan(10);
    const database = new SidecarDatabase(":memory:");
    const applied = await applyPendingMigrations(
      migrationDbFromSidecar(database),
      DEFAULT_MIGRATIONS_DIR,
    );
    expect(applied.length).toBe(local.length);
    expect(
      database.query({
        sql: "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table'",
        params: [],
        mode: "all",
      }).results[0],
    ).toMatchObject({ n: expect.any(Number) });
  });

  test("the real chain includes queue_delivery (22 migrations)", async () => {
    const local = listLocalMigrations(DEFAULT_MIGRATIONS_DIR);
    expect(local.length).toBe(22);
    const database = new SidecarDatabase(":memory:");
    await applyPendingMigrations(migrationDbFromSidecar(database), DEFAULT_MIGRATIONS_DIR);
    // queue_delivery table must exist after applying the full chain
    const tableInfo = database.query({
      sql: "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'queue_delivery'",
      params: [],
      mode: "all",
    });
    expect(tableInfo.results).toHaveLength(1);
  });
});
