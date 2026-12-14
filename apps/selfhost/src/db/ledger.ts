import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type { SelfHostD1Database } from "../d1/client";
import type { SidecarDatabase } from "../d1/sidecar-database";
import type { WireValue } from "../d1/wire";

/**
 * The ledger-table name matches `apps/api/bin/prod-migrations.ts` (the wrangler path),
 * so the same database can be inspected by either tooling. The DDL text is identical.
 */
const DEFAULT_LEDGER_TABLE = "d1_migrations";
const LEDGER_DDL = (table: string) =>
  `CREATE TABLE IF NOT EXISTS "${table}" (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, applied_at INTEGER NOT NULL)`;

/**
 * Thin adapter that covers what the migration runner needs: run multi-statement
 * scripts transactionally, list rows from a SELECT, run a parameterised INSERT.
 * Both the sidecar and the in-worker client expose these primitives with
 * different shapes; the adapter hides the difference so the loop below is wire-agnostic.
 */
export interface MigrationDb {
  exec(sql: string, transaction: boolean): Promise<void>;
  all<T>(sql: string): Promise<T[]>;
  run(sql: string, ...params: WireValue[]): Promise<void>;
}

export function migrationDbFromClient(db: SelfHostD1Database): MigrationDb {
  return {
    // The client's exec() already forces transaction:true server-side (Task 3),
    // so the `transaction` flag is honoured by virtue of the endpoint contract.
    // We accept (and ignore) the flag to keep the adapter surface identical to
    // the sidecar variant — callers do not need to know which transport they have.
    async exec(sql: string, _transaction: boolean): Promise<void> {
      await db.exec(sql);
    },
    async all<T>(sql: string): Promise<T[]> {
      const result = await db.prepare(sql).all<T>();
      return result.results;
    },
    async run(sql: string, ...params: WireValue[]): Promise<void> {
      await db
        .prepare(sql)
        .bind(...params)
        .run();
    },
  };
}

export function migrationDbFromSidecar(db: SidecarDatabase): MigrationDb {
  return {
    async exec(sql: string, transaction: boolean): Promise<void> {
      db.execScript(sql, { transaction });
    },
    async all<T>(sql: string): Promise<T[]> {
      const envelope = db.query({ sql, params: [], mode: "all" });
      // Per Task 2 ruling: query() returns wire-encoded rows, but only BLOB values
      // are wrapped in {$b64}; TEXT/INTEGER come back plain, so ledger rows (name
      // TEXT, applied_at INTEGER) pass through as the T-shape the caller expects
      // without a decodeWireRow round-trip.
      return envelope.results as T[];
    },
    async run(sql: string, ...params: WireValue[]): Promise<void> {
      db.query({ sql, params, mode: "run" });
    },
  };
}

export function listLocalMigrations(dir: string): { name: string; sql: string }[] {
  // Mirrors apps/api/bin/prod-migrations.ts:88-91 exactly (withFileTypes, skip dotfiles,
  // .sql only, toSorted) — keeping the two listings byte-identical matters because a
  // mismatch would surface as "unknown remote migrations" on every deploy.
  const entries = [...readdirSync(dir, { withFileTypes: true })]
    .filter((entry) => entry.isFile() && !entry.name.startsWith(".") && entry.name.endsWith(".sql"))
    .map((entry) => entry.name)
    .sort();
  return entries.map((name) => ({ name, sql: readFileSync(join(dir, name), "utf8") }));
}

// Upstream claimed migration slot 0020 (session-thought-lookup) in the 2026-11-23
// merge of main, so our queue-delivery migration was renumbered 0020 -> 0021. Its SQL
// body is byte-identical (regenerated with drizzle-kit on top of main's schema state).
// Databases that already applied it still record the old file name in the ledger table;
// map that name to the renumbered file so the append-only guard recognises the record
// and the pending list does not re-apply it. No deployed ledger rows are rewritten.
const APPLIED_NAME_ALIASES: Record<string, string | undefined> = {
  "0020_selfhost-queue-delivery.sql": "0021_selfhost-queue-delivery.sql",
};
const ALIAS_SOURCES: Record<string, string | undefined> = Object.fromEntries(
  Object.entries(APPLIED_NAME_ALIASES).map(([oldName, newName]) => [newName, oldName]),
);

export function findPendingMigrations(local: string[], applied: string[], dir?: string): string[] {
  // Empty-local guard: mirrors prod-migrations.ts:60. A wrong --migrations-dir must
  // never silently no-op past the append-only gate — if we saw zero local files but
  // production has a ledger, we'd happily declare nothing pending and skip the run.
  if (local.length === 0) {
    throw new Error(
      dir === undefined
        ? "No migration SQL files found."
        : `No migration SQL files found in ${dir}`,
    );
  }
  // Append-only guard: if production has names we don't recognise, refuse to run.
  // Mirrors prod-migrations.ts:54-68; the error message matches the /unknown/iu assertion.
  const localNames = new Set(local);
  const unknown = applied.filter((name) => {
    if (localNames.has(name)) return false;
    const alias = APPLIED_NAME_ALIASES[name];
    return alias === undefined || !localNames.has(alias);
  });
  if (unknown.length > 0) {
    throw new Error(`Unknown migrations applied remotely: ${unknown.join(", ")}`);
  }
  const appliedNames = new Set(applied);
  return local.filter((name) => {
    if (appliedNames.has(name)) return false;
    const source = ALIAS_SOURCES[name];
    return source === undefined || !appliedNames.has(source);
  });
}

/**
 * Resolve the drizzle-generated migration chain relative to this source file.
 * apps/selfhost/src/db/ledger.ts -> ../../../../pkgs/db/drizzle is four hops up
 * (db -> src -> selfhost -> apps -> repo root) then down into pkgs/db/drizzle.
 */
export const DEFAULT_MIGRATIONS_DIR = fileURLToPath(
  new URL("../../../../pkgs/db/drizzle", import.meta.url),
);

/**
 * Apply the pending migrations in sorted order, recording each one in the ledger
 * inside the same transaction as the file's SQL. The ledger DDL rides along with
 * the first file so a mid-file failure leaves no half-initialised ledger behind
 * (task-4 brief / controller ruling: the brief's original standalone CREATE before
 * the loop would violate the test-2 assertion that neither `t` nor `d1_migrations`
 * exists after a mid-file failure).
 */
export async function applyPendingMigrations(
  db: MigrationDb,
  dir: string,
  ledgerTable: string = DEFAULT_LEDGER_TABLE,
): Promise<string[]> {
  // Escape the table name exactly as prod-migrations.ts:92 does.
  const escaped = ledgerTable.replace(/"/g, '""');

  // Check ledger existence against sqlite_master before touching it: running
  // `SELECT … FROM d1_migrations` on a fresh database would itself throw and
  // surface a confusing error; treating a missing table as "zero applied" keeps
  // the first-run path quiet.
  const appliedNames = await readAppliedNames(db, escaped);

  const local = listLocalMigrations(dir);
  const pendingNames = findPendingMigrations(
    local.map((file) => file.name),
    appliedNames,
    dir,
  );
  if (pendingNames.length === 0) {
    // Nothing pending: if the ledger is also absent, initialise it standalone so
    // the next inspect sees a well-formed table. Mirrors prod-migrations.ts:70
    // (wrangler's list/apply both initialize the ledger with DDL).
    const hasLedger = await ledgerTableExists(db, escaped);
    if (!hasLedger) {
      await db.exec(LEDGER_DDL(escaped), true);
    }
    return [];
  }

  const applied: string[] = [];
  for (const file of local.filter((candidate) => pendingNames.includes(candidate.name))) {
    // Prepend the idempotent CREATE TABLE IF NOT EXISTS to the FIRST pending file's
    // script so the DDL commits atomically with the migration — if the migration
    // fails, the ledger rolls back alongside it, leaving no orphan table.
    // (IF NOT EXISTS is harmless on every file; we could prepend to all of them,
    // but only the first needs it. Choice: prepend once, on the first pending.)
    const script = applied.length === 0 ? `${LEDGER_DDL(escaped)};\n${file.sql}` : file.sql;
    await db.exec(script, true);
    await db.run(
      `INSERT INTO "${escaped}" (name, applied_at) VALUES (?, ?)`,
      file.name,
      Date.now(),
    );
    applied.push(file.name);
  }
  return applied;
}

async function ledgerTableExists(db: MigrationDb, escaped: string): Promise<boolean> {
  // Single-quote-escape for the literal; table name is already double-quote-escaped.
  const rows = await db.all<{ name: string }>(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name = '${escaped.replace(/'/g, "''")}'`,
  );
  return rows.length > 0;
}

async function readAppliedNames(db: MigrationDb, escaped: string): Promise<string[]> {
  const exists = await ledgerTableExists(db, escaped);
  if (!exists) return [];
  const rows = await db.all<{ name: string }>(`SELECT "name" FROM "${escaped}" ORDER BY "id"`);
  return rows.map((row) => row.name);
}
