import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseSelfHostConfig, sidecarDbPath } from "../src/config";
import type { WireEnvelope, WireQuery } from "../src/d1/wire";

// Task 13 (R-P2-30): atomicity proof for the turn-commit gate's durable leg.
// In self-host, business turn commits go through the sidecar /v1/batch channel,
// and SidecarDatabase.batch runs BEGIN IMMEDIATE -> statements -> COMMIT as one
// synchronous region on the sidecar's single event loop. An in-process
// `server.stop(true)` from this test can therefore never land mid-transaction
// (sleep and handler share the blocked loop), so the sidecar runs in a spawned
// child process: this test is only an HTTP client, and it SIGKILLs the child
// while the heavy statement blocks the child's loop. WAL is enabled in
// SidecarDatabase, so the restarted child's connection performs SQLite crash
// recovery — reading back 0 rows then proves the batch committed all-or-none,
// on the same recovery path production uses. The scratch child script imports
// the repo's sidecar server by absolute path (tmpdir cannot resolve bare
// specifiers); no repo files are added for it.
const gated = process.env["MOSOO_SELFHOST_ACCEPTANCE"] === "1" ? describe : describe.skip;

// Recursive-CTE heavy statement. The kill delay is derived at runtime as
// measured-batch/4 (see the timing leg), so these are host-measured
// references only, not load-bearing constants: on the controller host the
// full 3-statement batch runs ~620ms at 2M rows (the brief's floor — too
// thin a kill window), ~1.1-1.4s at 4M (=> ~290-350ms runtime delay, kill
// lands mid-region, full test ~4s), and ~4s at 8M. 4M keeps the batch
// duration >3x the kill delay while staying far inside the 120s budget. If a
// slower CI host ever needs the brief's downgrade path, halve HEAVY_ROWS
// (800_000 => replay expects HEAVY_ROWS + 2 rows).
const HEAVY_ROWS = 4_000_000;
const BATCH_SQL = [
  "INSERT INTO t4 (tag) VALUES ('first')",
  `INSERT INTO t4 (tag) WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM cnt WHERE x < ${HEAVY_ROWS}) SELECT 'heavy-' || x FROM cnt`,
  "INSERT INTO t4 (tag) VALUES ('sentinel')",
];

const sidecarModulePosix = join(import.meta.dir, "..", "src", "d1", "sidecar-server.ts").replaceAll(
  "\\",
  "/",
);
const configModulePosix = join(import.meta.dir, "..", "src", "config.ts").replaceAll("\\", "/");

function childScriptSource(): string {
  return [
    `import { parseSelfHostConfig } from "${configModulePosix}";`,
    `import { startSidecarServer } from "${sidecarModulePosix}";`,
    `const cfg = parseSelfHostConfig(process.env["MOSOO_T4_CFG"] ?? "");`,
    `if (cfg === null) {`,
    `  console.error("t4-sidecar-child: invalid MOSOO_T4_CFG");`,
    `  process.exit(2);`,
    `}`,
    `startSidecarServer(cfg);`,
    ``,
  ].join("\n");
}

function rawCfg(stateDir: string, port: number, token: string): Record<string, unknown> {
  return {
    stateDir,
    internalToken: token,
    api: { host: "127.0.0.1", port: 8787, publicOrigin: "http://127.0.0.1:8787" },
    sidecar: { host: "127.0.0.1", port },
    emailBridge: { host: "127.0.0.1", port: 8791 },
    objectStorage: {
      endpoint: "http://127.0.0.1:9000",
      region: "us-east-1",
      accessKeyId: "t4-ak",
      secretAccessKey: "t4-sk",
      buckets: { file: "t4-file", backup: "t4-backup" },
    },
    queue: {},
    email: { provider: "file", dir: join(stateDir, "outbox") },
    secrets: {
      betterAuthSecret: "a".repeat(32),
      runtimeActionTokenSecret: "b".repeat(32),
      vaultRootSecret: "c".repeat(32),
    },
  };
}

function spawnChild(scriptPath: string, cfgJson: string) {
  return Bun.spawn([process.execPath, scriptPath], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, MOSOO_T4_CFG: cfgJson },
  });
}

type SidecarChild = ReturnType<typeof spawnChild>;

type SidecarHandle = {
  url: string;
  token: string;
  child: SidecarChild;
};

async function stderrText(child: SidecarChild): Promise<string> {
  // Only read after the child exited (stream EOF); the waitPing deadline path
  // for a still-running child intentionally skips this to avoid hanging.
  try {
    return await new Response(child.stderr).text();
  } catch {
    return "";
  }
}

async function reserveFreePort(): Promise<number> {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
  const port = probe.port;
  await probe.stop(true);
  if (typeof port !== "number") throw new Error("failed to reserve a free sidecar port");
  return port;
}

async function pingBlocked(handle: SidecarHandle, timeoutMs: number): Promise<boolean> {
  // true == no HTTP response within timeoutMs. While the child is inside the
  // synchronous batch region its event loop cannot answer /v1/ping, so a
  // blocked ping is the pre-kill evidence that the transaction is inflight.
  try {
    const response = await fetch(`${handle.url}/v1/ping`, {
      headers: { "x-mosoo-sidecar-token": handle.token },
      signal: AbortSignal.timeout(timeoutMs),
    });
    await response.body?.cancel();
    return false;
  } catch {
    return true;
  }
}

async function waitPing(handle: SidecarHandle, deadlineMs: number): Promise<void> {
  const deadline = Date.now() + deadlineMs;
  for (;;) {
    if (handle.child.exitCode !== null) {
      throw new Error(
        `sidecar child exited early (${handle.child.exitCode}): ${await stderrText(handle.child)}`,
      );
    }
    if (!(await pingBlocked(handle, 1_000))) return;
    if (Date.now() > deadline) {
      throw new Error(`sidecar child did not answer /v1/ping within ${deadlineMs}ms`);
    }
    await Bun.sleep(50);
  }
}

async function spawnSidecar(
  scriptPath: string,
  stateDir: string,
  token: string,
  handles: SidecarHandle[],
): Promise<SidecarHandle> {
  const port = await reserveFreePort();
  const child = spawnChild(scriptPath, JSON.stringify(rawCfg(stateDir, port, token)));
  const handle: SidecarHandle = { url: `http://127.0.0.1:${port}`, token, child };
  // Register for cleanup before awaiting the ping: if waitPing throws while
  // the child is still alive, the test's finally can still kill it, so no
  // spawned sidecar is ever orphaned (locked scratch dir on Windows red runs).
  handles.push(handle);
  await waitPing(handle, 15_000);
  return handle;
}

async function postQuery(handle: SidecarHandle, query: WireQuery): Promise<WireEnvelope> {
  const response = await fetch(`${handle.url}/v1/query`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-mosoo-sidecar-token": handle.token },
    body: JSON.stringify(query),
  });
  if (!response.ok) {
    throw new Error(`sidecar query ${response.status}: ${await response.text()}`);
  }
  return (await response.json()) as WireEnvelope;
}

async function postBatch(handle: SidecarHandle, statements: WireQuery[]): Promise<void> {
  const response = await fetch(`${handle.url}/v1/batch`, {
    method: "POST",
    headers: { "x-mosoo-sidecar-token": handle.token, "content-type": "application/json" },
    body: JSON.stringify({ statements }),
  });
  if (!response.ok) {
    throw new Error(`sidecar batch ${response.status}: ${await response.text()}`);
  }
  await response.body?.cancel();
}

async function queryRun(handle: SidecarHandle, sql: string): Promise<void> {
  await postQuery(handle, { sql, params: [], mode: "run" });
}

async function queryFirstNumber(handle: SidecarHandle, sql: string): Promise<number> {
  const envelope = await postQuery(handle, { sql, params: [], mode: "get" });
  const row = envelope.results[0];
  if (row === undefined || Array.isArray(row)) {
    throw new Error(`unexpected query envelope: ${JSON.stringify(envelope)}`);
  }
  const value = Object.values(row)[0];
  if (typeof value !== "number") {
    throw new Error(`unexpected scalar row: ${JSON.stringify(row)}`);
  }
  return value;
}

gated("T4 commit-gate atomicity", () => {
  test("sidecar killed mid-batch leaves no half-commit; restart replays cleanly", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "mosoo-t4-"));
    const stateDir = join(scratch, "state");
    const token = crypto.randomUUID().replace(/-/g, "");
    const scriptPath = join(scratch, "t4-sidecar-child.ts");
    writeFileSync(scriptPath, childScriptSource());
    // Fail fast on config shape; dbPath is exactly what the child derives via
    // sidecarDbPath(cfg) — same value across both spawns (same stateDir).
    const cfg = parseSelfHostConfig(rawCfg(stateDir, 8790, token));
    if (cfg === null) throw new Error("rawCfg rejected by parseSelfHostConfig");
    const dbPath = sidecarDbPath(cfg);

    const handles: SidecarHandle[] = [];
    const statements = BATCH_SQL.map((sql): WireQuery => ({ sql, params: [], mode: "run" }));
    try {
      const first = await spawnSidecar(scriptPath, stateDir, token, handles);
      await queryRun(first, "CREATE TABLE t4 (id INTEGER PRIMARY KEY, tag TEXT)");

      // Timing leg (R-P2-30 duty): measure the full batch once on this host,
      // then size the kill delay so the batch duration is >2x it.
      const measuredT0 = performance.now();
      await postBatch(first, statements);
      const measuredMs = performance.now() - measuredT0;
      expect(await queryFirstNumber(first, "SELECT COUNT(*) AS n FROM t4")).toBe(HEAVY_ROWS + 2);
      await queryRun(first, "DELETE FROM t4");
      const killDelayMs = Math.max(150, Math.round(measuredMs / 4));
      if (measuredMs < killDelayMs * 2 + 250) {
        throw new Error(
          `heavy batch measured ${measuredMs.toFixed(0)}ms on this host — too fast for a ${killDelayMs}ms kill delay; raise HEAVY_ROWS so the mid-transaction window comfortably exceeds 2x the delay`,
        );
      }

      // Crash leg: fire the inflight batch, then kill the child only once the
      // blocked-ping probe proves the synchronous region is running.
      const batchT0 = performance.now();
      let inflightResolved = false;
      const inflight = postBatch(first, statements).then(
        () => {
          inflightResolved = true;
        },
        () => {
          inflightResolved = true;
        },
      );
      await Bun.sleep(killDelayMs);
      let blockedAtMs = -1;
      for (;;) {
        if (await pingBlocked(first, 250)) {
          blockedAtMs = performance.now() - batchT0;
          break;
        }
        if (inflightResolved) {
          throw new Error(
            `kill window missed: batch resolved at ${(performance.now() - batchT0).toFixed(0)}ms (measured ${measuredMs.toFixed(0)}ms) — raise HEAVY_ROWS`,
          );
        }
        if (performance.now() - batchT0 > measuredMs + 2_000) {
          throw new Error(
            "sidecar ping never blocked while the batch was inflight — the child is not running the transaction synchronously",
          );
        }
        await Bun.sleep(25);
      }
      if (first.child.exitCode !== null) {
        throw new Error(`sidecar child exited before kill (${first.child.exitCode})`);
      }
      first.child.kill(9); // SIGKILL — no graceful shutdown, WAL must carry the abort
      const exitCode = await first.child.exited;
      await inflight;
      const signalCode = first.child.signalCode;
      expect(signalCode).toBe("SIGKILL");
      expect(exitCode).not.toBe(0);

      // Restart leg: fresh child, same dbPath => SQLite crash recovery over -wal.
      const restartT0 = performance.now();
      const second = await spawnSidecar(scriptPath, stateDir, token, handles);
      const restartMs = performance.now() - restartT0;
      expect(await queryFirstNumber(second, "SELECT COUNT(*) AS n FROM t4")).toBe(0);

      // Replay leg: the identical batch runs to completion and commits fully.
      const replayT0 = performance.now();
      await postBatch(second, statements);
      const replayMs = performance.now() - replayT0;
      expect(await queryFirstNumber(second, "SELECT COUNT(*) AS n FROM t4")).toBe(HEAVY_ROWS + 2);
      expect(
        await queryFirstNumber(
          second,
          "SELECT COUNT(*) AS n FROM t4 WHERE tag IN ('first', 'sentinel')",
        ),
      ).toBe(2);

      // Timing evidence (R-P2-30): keep the numbers observable in the
      // acceptance run output for reports and slower-host triage.
      console.log(
        `[t4-crash] dbPath=${dbPath} measuredBatchMs=${measuredMs.toFixed(0)} killDelayMs=${killDelayMs} pingBlockedAtMs=${blockedAtMs.toFixed(0)} exit=${exitCode}/${String(signalCode)} restartMs=${restartMs.toFixed(0)} replayMs=${replayMs.toFixed(0)}`,
      );
    } finally {
      for (const handle of handles) {
        if (handle.child.exitCode === null) handle.child.kill(9);
        await handle.child.exited;
      }
      await Bun.sleep(150); // let Windows release the sqlite/WAL file handles
      try {
        rmSync(scratch, { recursive: true, force: true });
      } catch {
        // best-effort: tmpdir scratch, never fail the gate over cleanup
      }
    }
  }, 120_000);
});
