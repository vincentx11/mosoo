#!/usr/bin/env bun
import { readFileSync } from "node:fs";

import { parseSelfHostConfig, sidecarUrl, type SelfHostConfig } from "../src/config";
import { SelfHostD1Database } from "../src/d1/client";
import { runAdminQueueStatus, type QueueStatusRow } from "./admin";

export type HealthInput = {
  apiOk: boolean;
  sidecarOk: boolean;
  rows: QueueStatusRow[];
  nowMs: number;
  backlogAgeMs?: number;
};

export type HealthVerdict = {
  level: "ok" | "warn" | "fail";
  exitCode: 0 | 1 | 2;
  line: string;
};

export function evaluateHealth(input: HealthInput): HealthVerdict {
  const backlogAgeMs = input.backlogAgeMs ?? 900_000;

  // Aggregate counts from rows
  let pending = 0;
  let retry = 0;
  let dead = 0;
  let oldestAgeMs = 0;

  for (const row of input.rows) {
    if (row.state === "pending" && row.count > 0) {
      pending += row.count;
      const age = input.nowMs - row.oldest;
      if (age > oldestAgeMs) oldestAgeMs = age;
    } else if (row.state === "retry" && row.count > 0) {
      retry += row.count;
      const age = input.nowMs - row.oldest;
      if (age > oldestAgeMs) oldestAgeMs = age;
    } else if (row.state === "dead" && row.count > 0) {
      dead += row.count;
    }
  }

  const oldestAgeS = Math.floor(oldestAgeMs / 1000);

  // Fail wins: api/sidecar down, or backlog too old
  if (!input.apiOk || !input.sidecarOk) {
    const line = `health=fail api=${input.apiOk ? "up" : "down"} sidecar=${input.sidecarOk ? "up" : "down"} pending=${pending} retry=${retry} dead=${dead} oldest_age_s=${oldestAgeS}`;
    return { level: "fail", exitCode: 2, line };
  }

  // Check for stale pending/retry rows
  const hasStaleBacklog = (pending > 0 || retry > 0) && oldestAgeMs > backlogAgeMs;
  if (hasStaleBacklog) {
    const line = `health=fail api=${input.apiOk ? "up" : "down"} sidecar=${input.sidecarOk ? "up" : "down"} pending=${pending} retry=${retry} dead=${dead} oldest_age_s=${oldestAgeS}`;
    return { level: "fail", exitCode: 2, line };
  }

  // Warn: dead rows present
  if (dead > 0) {
    const line = `health=warn api=${input.apiOk ? "up" : "down"} sidecar=${input.sidecarOk ? "up" : "down"} pending=${pending} retry=${retry} dead=${dead} oldest_age_s=${oldestAgeS}`;
    return { level: "warn", exitCode: 1, line };
  }

  // Ok: everything green
  const line = `health=ok api=${input.apiOk ? "up" : "down"} sidecar=${input.sidecarOk ? "up" : "down"} pending=${pending} retry=${retry} dead=${dead} oldest_age_s=${oldestAgeS}`;
  return { level: "ok", exitCode: 0, line };
}

function resolveConfig(arg: string | undefined): SelfHostConfig {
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

async function main(argv: string[]): Promise<number> {
  let configArg: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--config") {
      configArg = argv[i + 1];
      break;
    }
  }

  const cfg = resolveConfig(configArg);

  // Check API health
  let apiOk = false;
  try {
    const res = await fetch(`http://127.0.0.1:${cfg.api.port}/api/health`);
    apiOk = res.ok;
  } catch {
    apiOk = false;
  }

  // Check sidecar
  let sidecarOk = false;
  try {
    const db = new SelfHostD1Database({ url: sidecarUrl(cfg), token: cfg.internalToken });
    await db.prepare("SELECT 1").run();
    sidecarOk = true;
  } catch {
    sidecarOk = false;
  }

  // Get queue status
  let rows: QueueStatusRow[] = [];
  try {
    const db = new SelfHostD1Database({ url: sidecarUrl(cfg), token: cfg.internalToken });
    rows = await runAdminQueueStatus(db);
  } catch {
    // If we can't read the queue, rows stays empty
  }

  const verdict = evaluateHealth({
    apiOk,
    sidecarOk,
    rows,
    nowMs: Date.now(),
  });

  process.stdout.write(`${verdict.line}\n`);
  return verdict.exitCode;
}

if (import.meta.main) {
  try {
    const code = await main(process.argv.slice(2));
    process.exit(code);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`healthcheck: ${message}\n`);
    process.exit(2);
  }
}
