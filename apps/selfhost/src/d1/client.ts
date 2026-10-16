import { decodeWireRow, encodeWireParams, type WireEnvelope, type WireQuery } from "./wire";

interface D1MetaLite {
  changed_db: boolean;
  changes: number;
  duration: number;
  last_row_id: number;
  rows_read: number;
  rows_written: number;
  size_after: number;
}

export interface D1ResultLite<T = unknown> {
  results: T[];
  meta: D1MetaLite;
  success: true;
}

function createD1Meta(changes: number): D1MetaLite {
  return {
    changed_db: false,
    changes,
    duration: 0,
    last_row_id: 0,
    rows_read: 0,
    rows_written: 0,
    size_after: 0,
  };
}

function returnsRows(sql: string): boolean {
  return /^\s*(select|with)\b/iu.test(sql) || /\breturning\b/iu.test(sql);
}

function toResult<T>(envelope: WireEnvelope): D1ResultLite<T> {
  return {
    results: envelope.results.map(decodeWireRow) as T[],
    meta: createD1Meta(envelope.meta.changes),
    success: true,
  };
}

export class SelfHostD1Statement {
  readonly database: SelfHostD1Database;
  readonly sql: string;
  readonly values: readonly unknown[];
  readonly all: <T = unknown>() => Promise<D1ResultLite<T>>;
  readonly first: <T = unknown>(colName?: string) => Promise<T | null>;
  readonly run: <T = unknown>() => Promise<D1ResultLite<T>>;
  readonly raw: <T = unknown[]>(options?: { columnNames?: boolean }) => Promise<T[]>;
  readonly bind: (...values: unknown[]) => SelfHostD1Statement;

  constructor(database: SelfHostD1Database, sql: string, values: readonly unknown[]) {
    this.database = database;
    this.sql = sql;
    this.values = values;
    // Drizzle's D1 adapter and better-auth's D1PreparedQuery destructure / re-bind
    // statement methods when wrapping them. Bound methods preserve `this` so the
    // private-field access inside the helpers (and `this.database.query`) keeps
    // its receiver — otherwise workerd throws "Illegal invocation".
    this.bind = this.#bind.bind(this);
    this.all = this.#all.bind(this);
    this.first = this.#first.bind(this);
    this.run = this.#run.bind(this);
    this.raw = this.#raw.bind(this);
  }

  #bind(...values: unknown[]): SelfHostD1Statement {
    return new SelfHostD1Statement(this.database, this.sql, values);
  }

  async #all<T = unknown>(): Promise<D1ResultLite<T>> {
    return toResult<T>(await this.database.query(this.request("all")));
  }

  async #first<T = unknown>(colName?: string): Promise<T | null> {
    const result = await this.database.query(this.request("get"));
    const wireRow = result.results[0];
    if (wireRow === undefined) return null;
    const row = decodeWireRow(wireRow) as Record<string, unknown>;
    return (colName === undefined ? row : ((row[colName] as T | undefined) ?? null)) as T;
  }

  async #run<T = unknown>(): Promise<D1ResultLite<T>> {
    return toResult<T>(await this.database.query(this.request("run")));
  }

  async #raw<T = unknown[]>(options?: { columnNames?: boolean }): Promise<T[]> {
    const result = await this.database.query(this.request("raw", options?.columnNames === true));
    return result.results.map(decodeWireRow) as T[];
  }

  private request(mode: WireQuery["mode"], columnNames = false): WireQuery {
    return { sql: this.sql, params: encodeWireParams(this.values), mode, columnNames };
  }
}

export interface SelfHostD1Options {
  url: string;
  token: string;
  fetch?: typeof globalThis.fetch;
}

export class SelfHostD1Database {
  readonly #url: string;
  readonly #token: string;
  readonly #fetch: typeof globalThis.fetch;
  readonly prepare: (sql: string) => SelfHostD1Statement;
  readonly batch: (statements: SelfHostD1Statement[]) => Promise<D1ResultLite[]>;
  readonly exec: (sql: string) => Promise<{ count: number; duration: number }>;
  readonly withSession: () => {
    batch: (statements: SelfHostD1Statement[]) => Promise<D1ResultLite[]>;
    getBookmark: () => null;
    prepare: (sql: string) => SelfHostD1Statement;
  };
  readonly query: (req: WireQuery) => Promise<WireEnvelope>;

  constructor(opts: SelfHostD1Options) {
    this.#url = opts.url;
    this.#token = opts.token;
    this.#fetch =
      opts.fetch ??
      (((...args: Parameters<typeof fetch>) =>
        globalThis.fetch(...args)) as typeof globalThis.fetch);
    // Bind public methods so destructuring callers (e.g. drizzle's D1 adapter,
    // better-auth's D1PreparedQuery) preserve `this` for private-field access.
    this.prepare = this.#prepare.bind(this);
    this.batch = this.#batch.bind(this);
    this.exec = this.#exec.bind(this);
    this.withSession = this.#withSession.bind(this);
    this.query = this.#query.bind(this);
  }

  #prepare(sql: string): SelfHostD1Statement {
    return new SelfHostD1Statement(this, sql, []);
  }

  async #batch(statements: SelfHostD1Statement[]): Promise<D1ResultLite[]> {
    const payload = (await this.#post("/v1/batch", {
      statements: statements.map((statement) => ({
        sql: statement.sql,
        params: encodeWireParams(statement.values),
        mode: returnsRows(statement.sql) ? "all" : "run",
      })),
    })) as { results: WireEnvelope[] };
    return payload.results.map(toResult);
  }

  async #exec(sql: string): Promise<{ count: number; duration: number }> {
    const payload = (await this.#post("/v1/exec", { sql, transaction: true })) as { count: number };
    return { count: payload.count, duration: 0 };
  }

  #withSession() {
    return {
      batch: (statements: SelfHostD1Statement[]) => this.batch(statements),
      getBookmark: () => null,
      prepare: (sql: string) => this.prepare(sql),
    };
  }

  // Internal wire endpoint for SelfHostD1Statement; not part of the D1 surface.
  #query(req: WireQuery): Promise<WireEnvelope> {
    return this.#post("/v1/query", req) as Promise<WireEnvelope>;
  }

  async #post(path: string, body: unknown): Promise<unknown> {
    let response: Response;
    try {
      response = await this.#fetch(`${this.#url}${path}`, {
        method: "POST",
        headers: { "x-mosoo-sidecar-token": this.#token, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    } catch (error) {
      // Same marker discipline as the non-OK branch below: raw Bun transport
      // text (internal host:port, runtime-specific wording) must never reach
      // GraphQL clients; the cause stays on the error for server-side logging.
      throw new Error(`self-host D1_ERROR ${path} transport failure`, { cause: error });
    }
    if (!response.ok) {
      // The "D1_ERROR" marker is load-bearing: apps/api's GraphQL error formatter
      // (graphql-module.ts) whitelists messages containing "D1_ERROR" for 500
      // responses; without it, raw SQLite error text leaks to clients.
      throw new Error(`self-host D1_ERROR ${path} failed: ${await response.text()}`);
    }
    return await response.json();
  }
}
