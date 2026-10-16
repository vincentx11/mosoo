import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

import {
  decodeWireValue,
  encodeWireValue,
  type WireEnvelope,
  type WireQuery,
  type WireRow,
} from "./wire";

export class SidecarDatabase {
  readonly #db: Database;
  readonly #path: string;
  #batchTail: Promise<void> = Promise.resolve();
  #closed = false;

  constructor(path: string) {
    this.#path = path;
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.#db = new Database(path);
    if (path !== ":memory:") this.#db.run("PRAGMA journal_mode = WAL");
    this.#db.run("PRAGMA foreign_keys = ON");
    this.#db.run("PRAGMA synchronous = FULL");
  }

  query(req: WireQuery): WireEnvelope {
    if (this.#closed) throw new Error("SidecarDatabase is closed");
    const params = req.params.map(decodeWireValue) as never[];
    const statement = this.#db.prepare(req.sql);
    // bun:sqlite keeps a Statement's native handle alive until finalize, and
    // leaked statements defer the database file's release on close (execScript below).
    try {
      if (req.mode === "run") {
        const result = statement.run(...params);
        return { results: [], meta: { changes: Number(result.changes) } };
      }
      if (req.mode === "raw") {
        const rows = statement.values(...params) as unknown[][];
        const encoded: WireRow[] = rows.map((row) => row.map(encodeWireValue));
        if (req.columnNames === true) encoded.unshift(statement.columnNames as WireRow);
        return { results: encoded, meta: { changes: 0 } };
      }
      const rows =
        req.mode === "get"
          ? [statement.get(...params)].filter((row): row is Record<string, unknown> => row !== null)
          : (statement.all(...params) as Record<string, unknown>[]);
      return {
        results: rows.map((row) =>
          Object.fromEntries(Object.entries(row).map(([k, v]) => [k, encodeWireValue(v)])),
        ),
        meta: { changes: 0 },
      };
    } finally {
      statement.finalize();
    }
  }

  // D1 batch semantics: one transaction, one connection, shared changes() stream.
  // BEGIN IMMEDIATE is the spec commitment (SQLite-visible write reservation).
  async batch(reqs: WireQuery[]): Promise<WireEnvelope[]> {
    let release: () => void = () => {};
    const previous = this.#batchTail;
    this.#batchTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      this.#db.run("BEGIN IMMEDIATE");
      const results = reqs.map((req) => this.query(req));
      this.#db.run("COMMIT");
      return results;
    } catch (error) {
      try {
        this.#db.run("ROLLBACK");
      } catch {}
      throw error;
    } finally {
      release();
    }
  }

  // bun:sqlite exec() drops all but the last statement's error, so step through
  // prepare()-per-statement (same trick as apps/api/tests/helpers/sqlite-d1.ts).
  execScript(sql: string, opts: { transaction?: boolean } = {}): number {
    const transaction = opts.transaction === true;
    let rest = sql;
    let count = 0;
    if (transaction) this.#db.run("BEGIN IMMEDIATE");
    try {
      while (rest.replace(/--[^\n]*|\/\*[\s\S]*?\*\//gu, "").trim().length > 0) {
        const statement = this.#db.prepare(rest);
        const text = statement.toString();
        try {
          statement.run();
        } finally {
          statement.finalize();
        }
        rest = rest.slice(text.length);
        count += 1;
      }
      if (transaction) this.#db.run("COMMIT");
    } catch (error) {
      if (transaction) {
        try {
          this.#db.run("ROLLBACK");
        } catch {}
      }
      throw error;
    }
    return count;
  }

  close(): void {
    this.#closed = true;
    this.#db.close();
  }

  async closeGracefully(): Promise<void> {
    await this.#batchTail;
    if (this.#closed) return;
    this.#closed = true;
    if (this.#path !== ":memory:") {
      try {
        this.#db.run("PRAGMA wal_checkpoint(TRUNCATE)");
      } catch {
        // best-effort: a locked sidecar must not block shutdown
      }
    }
    this.#db.close();
  }
}
