#!/usr/bin/env bun
import { readFileSync } from "node:fs";

import { diagnoseSelfHost } from "../src/admin/doctor";
import {
  lifecycleBridgeUrl,
  parseSelfHostConfig,
  sidecarUrl,
  type SelfHostConfig,
} from "../src/config";
import { SelfHostD1Database } from "../src/d1/client";
import { runDbMigrate } from "../src/db/migrate";

const USAGE = `Usage: admin <command> [options]

Commands:
  db-migrate [--config <path|env>]
    Apply the drizzle migration chain to the sidecar SQLite file.
    Stops the ledger at the first failing statement (each file is one transaction).

    --config <path>   Path to a JSON config file.
    --config env      Read JSON from the MOSOO_SELFHOST_CONFIG env var (default).

    NOTE: if the launcher process has the sidecar database open, stop it before
    running this command to avoid SQLite lock contention.

  config-doctor [--config <path|env>]
    Probe the live self-host stack and report which components are reachable.
    Six checks: config, sidecar-ping, migrations, buckets, email-bridge, workerd-health.
    With config.sandbox present, six more legs run: docker-ping, sandbox-image,
    control-network, egress-squid (proxy mode only), lifecycle-bridge, presign-origin.
    Exit 1 if any check fails.

    --config <path>   Path to a JSON config file.
    --config env      Read JSON from the MOSOO_SELFHOST_CONFIG env var (default).

  dead-letter [--config <path|env>] [--limit <n>] [--replay <id>]
    Inspect or replay dead-lettered queue_delivery rows.
    Default: list state='dead' rows ordered by updated_at DESC.
    For api-command queue rows with a commandId in the payload, joins api_command
    to surface last_error_code and last_error_message from the command ledger.

    --limit <n>       Max rows to list (default 20). Payloads truncated to 200 chars.
    --replay <id>     Move one dead row back to state='retry' with attempts=0 and
                      last_error='replayed via admin' (audit stamp).
    --config <path>   Path to a JSON config file.
    --config env      Read JSON from the MOSOO_SELFHOST_CONFIG env var (default).

    NOTE: for bulk replay by queue_name+state, see queue-replay.

  queue-status [--config <path|env>]
    Group queue_delivery by queue_name and state: count + oldest visible_at per group.

  queue-replay --queue <name> --state <state> [--limit <n>] [--config <path|env>]
    Reset matching rows to state='pending' with attempts=0, visible_at=now,
    last_error='replayed via admin' (audit stamp, M12-2). Oldest first.
    --limit is clamped to 1..500 (ruling m7); default 500.

  sandbox-list [--config <path|env>]
    List managed sandbox containers via the lifecycle bridge.

  sandbox-reclaim <sandboxId> [--yes] [--config <path|env>]
    Tear down one sandbox (stop + force-remove + session-net cleanup) via the bridge.
    Refuses without --yes. Exit 1 if the bridge reports nothing was removed.
`;

export function resolveConfig(arg: string | undefined): SelfHostConfig {
  const source = arg ?? "env";
  let raw: string;
  if (source === "env") {
    const env = process.env["MOSOO_SELFHOST_CONFIG"];
    if (!env)
      throw new Error("MOSOO_SELFHOST_CONFIG is not set; pass --config <file> or export it.");
    raw = env;
  } else {
    raw = readFileSync(source, "utf8");
  }
  const parsed = parseSelfHostConfig(raw);
  if (parsed === null) throw new Error(`Could not parse self-host config from ${source}.`);
  return parsed;
}

// ---- queue ops (pure, over an injected D1 surface) ----

export type QueueStatusRow = {
  queueName: string;
  state: string;
  count: number;
  oldest: number;
};

export type DeadLetterRow = {
  id: string;
  queueName: string;
  attempts: number;
  payload: string;
  lastError: string | null;
  commandStatus: string | null;
  commandErrorCode: string | null;
  commandErrorMessage: string | null;
};

const QUEUE_STATUS_SQL = `SELECT queue_name AS queueName, state, COUNT(*) AS count, MIN(visible_at) AS oldest
     FROM queue_delivery GROUP BY queue_name, state ORDER BY queue_name, state`;

// Brief Step 3: UPDATE…LIMIT is not portable across SQLite builds — select the ids
// first (oldest-first, honoring the limit), then update exactly those ids. The update
// re-checks queue_name+state so a row that changed state between the two legs is not
// resurrected; `changed` is the RETURNING row count.
const REPLAY_PICK_SQL = `SELECT id FROM queue_delivery
    WHERE queue_name = ? AND state = ?
    ORDER BY visible_at LIMIT ?`;
const REPLAY_APPLY_SQL = `UPDATE queue_delivery
      SET state = 'pending', attempts = 0, visible_at = ?, updated_at = ?, last_error = 'replayed via admin'
    WHERE queue_name = ? AND state = ? AND id IN`;

// Pending rows are due immediately (a replay must not sit out its old back-off), so
// visible_at = now. Lifecycle display order: pending before retry before dead.
const STATE_RANK: Record<string, number> = { pending: 0, retry: 1, dead: 2 };

export async function runAdminQueueStatus(db: SelfHostD1Database): Promise<QueueStatusRow[]> {
  const rows = await db.prepare(QUEUE_STATUS_SQL).all<QueueStatusRow>();
  return [...rows.results].sort(
    (a, b) =>
      a.queueName.localeCompare(b.queueName) ||
      (STATE_RANK[a.state] ?? 3) - (STATE_RANK[b.state] ?? 3),
  );
}

export type ReplayArgs = { queueName: string; state: string; limit: number };

export const REPLAY_LIMIT_MAX = 500; // ruling m7 clamp ceiling

export function parseReplayArgs(argv: string[]): ReplayArgs {
  let queueName: string | undefined;
  let state: string | undefined;
  let limit: number | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i]!;
    const value = argv[i + 1];
    if (flag === "--queue") {
      if (value === undefined) throw new Error("queue-replay: --queue requires a value");
      queueName = value;
      i += 1;
    } else if (flag === "--state") {
      if (value === undefined) throw new Error("queue-replay: --state requires a value");
      state = value;
      i += 1;
    } else if (flag === "--limit") {
      if (value === undefined) throw new Error("queue-replay: --limit requires a value");
      i += 1;
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error(`queue-replay: --limit must be an integer >= 1, got "${value}"`);
      }
      limit = Math.min(parsed, REPLAY_LIMIT_MAX);
    } else {
      throw new Error(`queue-replay: unexpected argument ${flag}`);
    }
  }
  if (queueName === undefined) throw new Error("queue-replay: --queue is required");
  if (state === undefined) throw new Error("queue-replay: --state is required");
  return { queueName, state, limit: limit ?? REPLAY_LIMIT_MAX };
}

export type DeadLetterArgs = { replayId: string | undefined; limit: number };

const DEAD_LETTER_LIMIT_DEFAULT = 20;

export function parseDeadLetterArgs(rest: string[]): DeadLetterArgs {
  let replayId: string | undefined;
  const replayIdx = rest.indexOf("--replay");
  if (replayIdx !== -1) {
    replayId = rest[replayIdx + 1];
    if (replayId === undefined) {
      throw new Error("dead-letter: --replay requires an id");
    }
  }
  const limitIdx = rest.indexOf("--limit");
  if (limitIdx === -1) {
    return { replayId, limit: DEAD_LETTER_LIMIT_DEFAULT };
  }
  const raw = rest[limitIdx + 1];
  const parsed = Number(raw);
  if (raw === undefined || !Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`dead-letter: --limit must be an integer >= 1, got "${raw ?? "missing"}"`);
  }
  return { replayId, limit: Math.min(parsed, REPLAY_LIMIT_MAX) };
}

export async function replayRows(
  db: SelfHostD1Database,
  args: { queueName: string; state: string; limit: number },
): Promise<number> {
  const picked = await db
    .prepare(REPLAY_PICK_SQL)
    .bind(args.queueName, args.state, args.limit)
    .all<{ id: string }>();
  if (picked.results.length === 0) return 0;
  const ids = picked.results.map((row) => row.id);
  const now = Date.now();
  const placeholders = ids.map(() => "?").join(", ");
  // RETURNING keeps the brief's statement shape; on the sidecar `.run()` is the mode that
  // reports meta.changes (bun:sqlite's `.all()` steps an UPDATE…RETURNING to completion but
  // returns zero rows and changes=0). affected rows == RETURNING rows for this update.
  const applied = await db
    .prepare(`${REPLAY_APPLY_SQL} (${placeholders}) RETURNING id`)
    .bind(now, now, args.queueName, args.state, ...ids)
    .run();
  return applied.meta.changes;
}

// Dead-letter listing: SELECT state='dead' rows, then join api_command for rows
// whose payload is a JSON object with a commandId (only api-command queue rows
// produce such payloads). Non-matching rows keep null for the three command* fields.
export async function listDeadLetters(
  db: SelfHostD1Database,
  limit: number,
): Promise<DeadLetterRow[]> {
  const rows = await db
    .prepare(
      `SELECT id, queue_name AS queueName, attempts, payload, last_error AS lastError
         FROM queue_delivery
        WHERE state = 'dead'
        ORDER BY updated_at DESC
        LIMIT ?`,
    )
    .bind(limit)
    .all<Omit<DeadLetterRow, "commandStatus" | "commandErrorCode" | "commandErrorMessage">>();
  const results: DeadLetterRow[] = rows.results.map((row) => ({
    ...row,
    commandStatus: null,
    commandErrorCode: null,
    commandErrorMessage: null,
  }));

  // Collect commandIds from api-command queue rows with parseable JSON payloads
  const commandIds: string[] = [];
  for (const row of results) {
    if (row.queueName !== "api-command") continue;
    try {
      const parsed = JSON.parse(row.payload);
      if (parsed && typeof parsed === "object" && typeof parsed.commandId === "string") {
        commandIds.push(parsed.commandId);
      }
    } catch {
      // Invalid JSON — skip
    }
  }

  if (commandIds.length === 0) return results;

  // Batch-fetch the api_command rows in one query
  const placeholders = commandIds.map(() => "?").join(", ");
  const cmdRows = await db
    .prepare(
      `SELECT id, status, last_error_code, last_error_message
         FROM api_command
        WHERE id IN (${placeholders})`,
    )
    .bind(...commandIds)
    .all<{
      id: string;
      status: string;
      last_error_code: string | null;
      last_error_message: string | null;
    }>();
  const cmdMap = new Map(cmdRows.results.map((row) => [row.id, row]));

  // Fill in the three command* fields for rows whose commandId matches
  for (const row of results) {
    if (row.queueName !== "api-command") continue;
    try {
      const parsed = JSON.parse(row.payload);
      if (parsed && typeof parsed === "object" && typeof parsed.commandId === "string") {
        const cmd = cmdMap.get(parsed.commandId);
        if (cmd) {
          row.commandStatus = cmd.status;
          row.commandErrorCode = cmd.last_error_code;
          row.commandErrorMessage = cmd.last_error_message;
        }
      }
    } catch {
      // Already skipped above
    }
  }

  return results;
}

// Format a dead-letter row for CLI output. Payload is truncated to 200 chars
// (matching the previous inline truncation in main).
export function formatDeadLetterLine(row: DeadLetterRow): string {
  const payload = row.payload.length > 200 ? `${row.payload.slice(0, 200)}…` : row.payload;
  let line = `id=${row.id} queue=${row.queueName} attempts=${row.attempts} payload=${payload}`;
  if (row.lastError !== null) line += ` last_error=${row.lastError}`;
  if (row.commandStatus !== null) line += ` cmd_status=${row.commandStatus}`;
  if (row.commandErrorCode !== null || row.commandErrorMessage !== null) {
    const parts = [row.commandErrorCode, row.commandErrorMessage].filter((s) => s !== null);
    line += ` cmd_error=${parts.join(": ")}`;
  }
  return line;
}

// Replay a single dead-letter row: move it back to state='retry' with attempts=0
// and stamp last_error with an audit marker. Returns meta.changes (1 if replayed, 0 if not found or not dead).
export async function replayDeadLetter(db: SelfHostD1Database, id: string): Promise<number> {
  const now = Date.now();
  const result = await db
    .prepare(
      `UPDATE queue_delivery
          SET state = 'retry', attempts = 0, visible_at = ?, updated_at = ?, last_error = 'replayed via admin'
        WHERE id = ? AND state = 'dead'`,
    )
    .bind(now, now, id)
    .run();
  return result.meta.changes;
}

// ---- sandbox ops (thin clients over the lifecycle bridge) ----

export type SandboxSummary = { sandboxId: string; state: string };

export type SandboxBridge = {
  listSandboxes(): Promise<SandboxSummary[]>;
  deleteSandbox(sandboxId: string): Promise<{ removed: boolean }>;
};

// Connection-level failure (bridge not listening / refused) — typed so the CLI shell
// can print the "is the launcher running?" hint without message-text matching (R-P2-21).
export class BridgeConnectError extends Error {
  constructor(url: string) {
    super(`lifecycle bridge at ${url} refused the connection`);
    this.name = "BridgeConnectError";
  }
}

export function createSandboxBridge(
  url: string,
  token: string,
  fetchImpl?: typeof fetch,
): SandboxBridge {
  const theFetch = fetchImpl ?? globalThis.fetch;
  async function call(method: string, path: string): Promise<Record<string, unknown>> {
    let res: Response;
    try {
      res = await theFetch(`${url}${path}`, {
        method,
        headers: { "x-mosoo-selfhost-token": token }, // R-P2-6 guarded routes
      });
    } catch {
      throw new BridgeConnectError(url);
    }
    if (!res.ok) {
      throw new Error(
        `lifecycle bridge ${method} ${path} failed: HTTP ${res.status} ${await res.text()}`,
      );
    }
    return (await res.json()) as Record<string, unknown>;
  }
  return {
    async listSandboxes(): Promise<SandboxSummary[]> {
      const body = await call("GET", "/sandbox");
      const rows = Array.isArray(body["sandboxes"]) ? body["sandboxes"] : [];
      return rows.map((row) => {
        const entry = (row ?? {}) as Record<string, unknown>;
        return {
          sandboxId: typeof entry["sandboxId"] === "string" ? entry["sandboxId"] : "",
          state: typeof entry["state"] === "string" ? entry["state"] : "",
        };
      });
    },
    async deleteSandbox(sandboxId: string): Promise<{ removed: boolean }> {
      const body = await call("DELETE", `/sandbox/${encodeURIComponent(sandboxId)}`);
      return { removed: body["removed"] === true };
    },
  };
}

export async function runSandboxList(bridge: SandboxBridge): Promise<SandboxSummary[]> {
  return bridge.listSandboxes();
}

export async function runSandboxReclaim(opts: {
  sandboxId: string;
  yes: boolean;
  bridge?: SandboxBridge;
}): Promise<{ removed: boolean }> {
  if (!opts.yes) {
    throw new Error(
      `sandbox-reclaim ${opts.sandboxId} is destructive — re-run with --yes to confirm`,
    );
  }
  if (opts.bridge === undefined) {
    throw new Error("sandbox-reclaim requires a lifecycle bridge client");
  }
  return opts.bridge.deleteSandbox(opts.sandboxId);
}

// Extract and remove the `--config <value>` pair from an argv slice; the remainder is
// handed to the strict flag parsers (which reject unknown arguments).
function takeConfigFlag(argv: string[]): { configArg: string | undefined; rest: string[] } {
  const idx = argv.indexOf("--config");
  if (idx === -1) return { configArg: undefined, rest: argv };
  const configArg = argv[idx + 1];
  const rest = [...argv.slice(0, idx), ...argv.slice(configArg === undefined ? idx + 1 : idx + 2)];
  return { configArg, rest };
}

function bridgeUnreachable(url: string): number {
  process.stderr.write(`lifecycle bridge unreachable at ${url} — is the launcher running?\n`);
  return 1;
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  switch (command) {
    case "db-migrate": {
      const configIdx = rest.indexOf("--config");
      const configArg = configIdx === -1 ? undefined : rest[configIdx + 1];
      const cfg = resolveConfig(configArg);
      const applied = await runDbMigrate(cfg);
      if (applied.length === 0) {
        process.stdout.write("All configured D1 migrations are already applied; no DDL needed.\n");
      } else {
        process.stdout.write(`Applied ${applied.length} migration(s):\n`);
        for (const name of applied) process.stdout.write(`  ${name}\n`);
      }
      return 0;
    }
    case "config-doctor": {
      const configIdx = rest.indexOf("--config");
      const configArg = configIdx === -1 ? undefined : rest[configIdx + 1];
      const cfg = resolveConfig(configArg);
      const result = await diagnoseSelfHost(cfg);
      for (const check of result.checks) {
        const icon = check.ok ? "ok" : "FAIL";
        process.stdout.write(`[${icon}] ${check.name}: ${check.detail}\n`);
      }
      process.stdout.write(`\n${result.ok ? "all checks passed" : "some checks failed"}\n`);
      return result.ok ? 0 : 1;
    }
    case "dead-letter": {
      const configIdx = rest.indexOf("--config");
      const configArg = configIdx === -1 ? undefined : rest[configIdx + 1];
      const cfg = resolveConfig(configArg);

      const replayParsed = parseDeadLetterArgs(rest);
      const replayId = replayParsed.replayId;
      const limit = replayParsed.limit;

      const db = new SelfHostD1Database({ url: sidecarUrl(cfg), token: cfg.internalToken });

      if (replayId !== undefined) {
        const affected = await replayDeadLetter(db, replayId);
        if (affected === 1) {
          process.stdout.write(`1 replayed\n`);
          return 0;
        }
        process.stdout.write(`0 not found-or-not-dead\n`);
        return 1;
      }

      const rows = await listDeadLetters(db, limit);
      if (rows.length === 0) {
        process.stdout.write(`(no dead-letter rows)\n`);
        return 0;
      }
      for (const row of rows) {
        process.stdout.write(`${formatDeadLetterLine(row)}\n`);
      }
      return 0;
    }
    case "queue-status": {
      const { configArg, rest: flagArgs } = takeConfigFlag(rest);
      if (flagArgs.length > 0) {
        throw new Error(`queue-status: unexpected arguments: ${flagArgs.join(" ")}`);
      }
      const cfg = resolveConfig(configArg);
      const db = new SelfHostD1Database({ url: sidecarUrl(cfg), token: cfg.internalToken });
      const rows = await runAdminQueueStatus(db);
      if (rows.length === 0) {
        process.stdout.write(`(no queue_delivery rows)\n`);
        return 0;
      }
      for (const row of rows) {
        process.stdout.write(
          `queue=${row.queueName} state=${row.state} count=${row.count} oldest=${row.oldest}\n`,
        );
      }
      return 0;
    }
    case "queue-replay": {
      const { configArg, rest: flagArgs } = takeConfigFlag(rest);
      const args = parseReplayArgs(flagArgs);
      const cfg = resolveConfig(configArg);
      const db = new SelfHostD1Database({ url: sidecarUrl(cfg), token: cfg.internalToken });
      const changed = await replayRows(db, args);
      process.stdout.write(`${changed} replayed\n`);
      return 0;
    }
    case "sandbox-list": {
      const { configArg, rest: flagArgs } = takeConfigFlag(rest);
      if (flagArgs.length > 0) {
        throw new Error(`sandbox-list: unexpected arguments: ${flagArgs.join(" ")}`);
      }
      const cfg = resolveConfig(configArg);
      const url = lifecycleBridgeUrl(cfg);
      let rows: SandboxSummary[];
      try {
        rows = await runSandboxList(createSandboxBridge(url, cfg.internalToken));
      } catch (error) {
        if (error instanceof BridgeConnectError) return bridgeUnreachable(url);
        throw error;
      }
      if (rows.length === 0) {
        process.stdout.write(`(no managed sandboxes)\n`);
        return 0;
      }
      for (const row of rows) {
        process.stdout.write(`sandbox=${row.sandboxId} state=${row.state}\n`);
      }
      return 0;
    }
    case "sandbox-reclaim": {
      const { configArg, rest: flagArgs } = takeConfigFlag(rest);
      const yes = flagArgs.includes("--yes");
      const positional = flagArgs.filter((arg) => arg !== "--yes");
      if (positional.length !== 1) {
        throw new Error(
          `sandbox-reclaim: expected <sandboxId> [--yes], got: ${flagArgs.join(" ")}`,
        );
      }
      const sandboxId = positional[0]!;
      const cfg = resolveConfig(configArg);
      const url = lifecycleBridgeUrl(cfg);
      let result: { removed: boolean };
      try {
        result = await runSandboxReclaim({
          sandboxId,
          yes,
          bridge: createSandboxBridge(url, cfg.internalToken),
        });
      } catch (error) {
        if (error instanceof BridgeConnectError) return bridgeUnreachable(url);
        throw error;
      }
      if (result.removed) {
        process.stdout.write(`sandbox ${sandboxId} reclaimed\n`);
        return 0;
      }
      process.stdout.write(`sandbox ${sandboxId} not found (nothing removed)\n`);
      return 1;
    }
    default:
      process.stdout.write(USAGE);
      return command === undefined ? 0 : 1;
  }
}

if (import.meta.main) {
  try {
    const code = await main(process.argv.slice(2));
    process.exit(code);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`admin: ${message}\n`);
    process.exit(1);
  }
}
