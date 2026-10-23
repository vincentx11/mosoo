/**
 * Live daemon-contract suite for the self-host docker sandbox stack (Task 14, Plan 2).
 *
 * Placement is apps/api per controller ruling R-P2-32 (binding, overrides the plan Files
 * line): the drivers under contract are DockerSandboxHandle + createBridgeClient +
 * createDaemonClient + the bucket adapters — all on the apps/api side; apps/selfhost does
 * not depend on @mosoo/api and could not import them legally.
 *
 * GATE: MOSOO_SELFHOST_SANDBOX_LIVE=1 plus MOSOO_SELFHOST_CONFIG=<path to the self-host
 * config JSON> (an inline JSON string also parses). Without the flag every case is a clean
 * collection-time skip — no fetch attempts, no spawns (house gate form,
 * apps/selfhost/tests/acceptance.test.ts:12).
 *
 * WHAT MUST ALREADY BE RUNNING (the controller owns all of it — this test spawns NOTHING):
 *   - selfhost launcher + sandbox lifecycle bridge, reachable at cfg.sandbox.lifecycleBridge
 *   - MinIO at cfg.objectStorage.endpoint (buckets cfg.objectStorage.buckets.file/backup;
 *     putBucket is idempotent, the harness ensures them)
 *   - squid when cfg.sandbox.egress.mode === "proxy" (HTTP egress legs are not exercised by
 *     these cases, but the launcher brings it up with the stack)
 *   - the driver image cfg.sandbox.image present in the engine (else the bridge ensure
 *     pulls it server-side — first run is slow, budgeted in beforeAll)
 *
 * EVIDENCE POWER: a Mac-run pass is network-leg preliminary per spec §7.3 (Linux re-verify
 * is Task 16); presigned URLs / tokens are redacted in the evidence document.
 *
 * Ledger leg R-P2-19 (re-armed by the R-P2-34 spool, commit 3b838a57): the proxy-body-spool
 * case drives a body-carrying request through the bridge daemon-proxy route (request body
 * spooled into the container via the archive API → curl --data-binary @file) against the real
 * engine; the ~16 MiB full-size variant stays a controller live-run option.
 *
 * Reclaim discipline: afterAll ALWAYS issues the bridge DELETE (idempotent, force-remove
 * lives server-side, R-P2-22 / Task 8 destroy path) — a mid-suite failure cannot leak the
 * container. Every case asserts; there are no conditional in-case skips.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

import { sleepPromise } from "@mosoo/effects";
import {
  parseSelfHostConfig,
  type SandboxBlock,
  type SelfHostConfig,
} from "@mosoo/selfhost/config";
import { createR2BucketLike, S3Client, type R2BucketLike } from "@mosoo/selfhost/r2";

import type { RuntimeCommandResultHandle } from "../src/modules/runtime/infrastructure/sandbox-handles";
import {
  createBridgeClient,
  type BridgeClient,
} from "../src/platform/selfhost/sandbox/bridge-client";
import {
  createDaemonClient,
  DaemonRequestError,
  type DaemonClient,
} from "../src/platform/selfhost/sandbox/daemon-client";
import { DockerSandboxHandle } from "../src/platform/selfhost/sandbox/handle";

const gated = process.env["MOSOO_SELFHOST_SANDBOX_LIVE"] === "1" ? describe : describe.skip;

const CONFIG_ENV = process.env["MOSOO_SELFHOST_CONFIG"];

// All contract-owned container state lives under one workspace prefix so cases stay
// isolated from each other and from anything the image itself seeds.
const WORKSPACE = "/workspace/ms-contract";

// Pinned by the contract brief (§2.3 route table): utf8 probe text, and the exact binary
// triple the base64 leg must round-trip.
const UTF8_TEXT = "héllo — 世界\n";
const BINARY_BYTES = [0, 255, 7];

function loadConfig(): SelfHostConfig {
  if (CONFIG_ENV === undefined || CONFIG_ENV.trim() === "") {
    throw new Error(
      "live contract run requires MOSOO_SELFHOST_CONFIG=<path to self-host config JSON>",
    );
  }
  const raw = CONFIG_ENV.trimStart().startsWith("{")
    ? CONFIG_ENV
    : readFileSync(CONFIG_ENV, "utf8");
  const cfg = parseSelfHostConfig(raw);
  if (cfg === null || cfg.sandbox === undefined) {
    throw new Error("live contract run requires a parsed self-host config WITH a sandbox block");
  }
  return cfg;
}

function base64FromBytes(bytes: Uint8Array): string {
  let binary = "";
  // 16KiB chunks — same argument-stack guard the handle itself uses (handle.ts BASE64_CHUNK_BYTES).
  for (let offset = 0; offset < bytes.length; offset += 16 * 1024) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 16 * 1024));
  }
  return btoa(binary);
}

function bytesFromBase64(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  let hex = "";
  for (const byte of new Uint8Array(digest)) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

// Backup object keys follow the handle chain verbatim: backups/<uuid>/data.sqsh + meta.json
// (spec §2.3, getBackupObjectKeys layout).
function backupKeys(id: string): { dataKey: string; metaKey: string } {
  return { dataKey: `backups/${id}/data.sqsh`, metaKey: `backups/${id}/meta.json` };
}

type HandleBuckets = {
  FILE_BUCKET: R2BucketLike;
  BACKUP_BUCKET: R2BucketLike;
  SANDBOX_STATE_BUCKET: R2BucketLike;
};

type ContractContext = {
  cfg: SelfHostConfig;
  sandbox: SandboxBlock;
  sandboxId: string;
  handle: DockerSandboxHandle;
  // Daemon client on the CONFIG transport (same legs the handle takes). The handle's own
  // client is #private, so ping/version ride an equivalent public createDaemonClient.
  daemon: DaemonClient;
  // Forced exec-proxy client for the R-P2-34 spool leg, whatever cfg selects.
  proxyDaemon: DaemonClient;
  buckets: HandleBuckets;
};

type ContractCase = {
  name: string;
  timeoutMs: number;
  run: (c: ContractContext) => Promise<unknown>;
  check: (value: unknown) => void;
};

// ─── harness state (module scope so afterAll reclaims even if beforeAll died mid-ensure) ───

let context: ContractContext | undefined;
let sandboxId = "";
let bridge: BridgeClient | undefined;

// Objects seeded into MinIO by this run — reclaimed best-effort in afterAll so a contract
// pass does not itself become residue for the next baseline sweep.
const seededObjects: { bucket: R2BucketLike; key: string }[] = [];
function trackObject(bucket: R2BucketLike, key: string): void {
  seededObjects.push({ bucket, key });
}

function ctx(): ContractContext {
  if (context === undefined) {
    throw new Error("live contract context missing — beforeAll did not complete");
  }
  return context;
}

// ─── the table (one case, one assertion family; brief Step 4, real-API transcription) ───

const CASES: readonly ContractCase[] = [
  {
    name: "ping",
    timeoutMs: 60_000,
    run: (c) => c.daemon.raw("GET", "/api/ping"),
    check: (value) => expect((value as Response).status).toBe(200),
  },
  {
    name: "version",
    timeoutMs: 60_000,
    run: async (c) => {
      const view = await c.daemon.json<{ version: string }>("GET", "/api/version");
      // Brief sketch hardcodes "0.12.9"; the config expectation is the authority (its zod
      // default IS 0.12.9 — apps/selfhost/src/config.ts sandbox.expectedDaemonVersion).
      return { version: view.version, expected: c.sandbox.expectedDaemonVersion };
    },
    check: (value) => {
      const r = value as { version: string; expected: string };
      expect(r.version).toBe(r.expected);
    },
  },
  {
    name: "execute-echo",
    timeoutMs: 60_000,
    run: (c) => c.handle.exec("echo contract"),
    check: (value) => {
      const r = value as RuntimeCommandResultHandle;
      expect(r.exitCode).toBe(0);
      expect(r.stdout.trim()).toBe("contract");
    },
  },
  {
    name: "execute-exitcode",
    timeoutMs: 60_000,
    // Probe finding 8 (task-14-f2): a PLAIN `exit 4` kills the daemon's persistent session
    // shell (410 SESSION_TERMINATED, not a non-zero result), so drive the non-zero leg
    // through a child shell — the session survives and reports exitCode 4 with a 200.
    run: (c) => c.handle.exec("sh -c 'exit 4'"),
    check: (value) => {
      const r = value as RuntimeCommandResultHandle;
      // The daemon answers 200 on a non-zero exit — success, not HTTP, carries the failure.
      expect(r.exitCode).toBe(4);
      expect(r.success).toBe(false);
    },
  },
  {
    name: "exec-session-terminated-recovery",
    timeoutMs: 60_000,
    // Probe finding 8 (task-14-f2): plain `exit` on the persistent session shell ⇒ 410
    // SESSION_TERMINATED (DaemonRequestError, status-discriminated, R-P2-21), and the NEXT
    // /api/execute auto-revives the session (daemon fresh-shell semantics).
    run: async (c) => {
      const thrown = await c.handle.exec("exit 9").then(
        () => null,
        (error: unknown) => error,
      );
      const revived = await c.handle.exec("echo revived");
      return { thrown, stdout: revived.stdout.trim(), exitCode: revived.exitCode };
    },
    check: (value) => {
      const r = value as { thrown: unknown; stdout: string; exitCode: number };
      expect(r.thrown).toBeInstanceOf(DaemonRequestError);
      expect((r.thrown as DaemonRequestError).status).toBe(410);
      expect(r.exitCode).toBe(0);
      expect(r.stdout).toBe("revived");
    },
  },
  {
    name: "write-read-utf8",
    timeoutMs: 60_000,
    run: async (c) => {
      const path = `${WORKSPACE}/utf8.txt`;
      await c.handle.writeFile(path, UTF8_TEXT, { encoding: "utf8" });
      return (await c.handle.readFile(path, { encoding: "utf8" })).content;
    },
    check: (value) => expect(value as string).toBe(UTF8_TEXT),
  },
  {
    name: "write-read-base64-binary",
    timeoutMs: 60_000,
    run: async (c) => {
      const path = `${WORKSPACE}/binary.raw`;
      const bytes = new Uint8Array(BINARY_BYTES);
      await c.handle.writeFile(path, base64FromBytes(bytes), { encoding: "base64" });
      const read = await c.handle.readFile(path, { encoding: "base64" });
      return [...bytesFromBase64(read.content)];
    },
    check: (value) => expect(value as number[]).toEqual(BINARY_BYTES),
  },
  {
    name: "write-creates-parents",
    timeoutMs: 60_000,
    // Daemon /api/write creates parent dirs as a side effect — the live assertion the
    // handle.ts comment pins for Task 14. No mkdir precedes this write.
    run: async (c) => {
      const path = `${WORKSPACE}/nested/deep/f.txt`;
      await c.handle.writeFile(path, "made-parents", { encoding: "utf8" });
      return (await c.handle.readFile(path, { encoding: "utf8" })).content;
    },
    check: (value) => expect(value as string).toBe("made-parents"),
  },
  {
    name: "mkdir-recursive",
    timeoutMs: 60_000,
    run: async (c) => {
      const dir = `${WORKSPACE}/mk/a/b/c`;
      await c.handle.mkdir(dir, { recursive: true });
      const probe = await c.handle.exec(`test -d ${dir} && echo yes || echo no`);
      return probe.stdout.trim();
    },
    check: (value) => expect(value as string).toBe("yes"),
  },
  {
    name: "session-create-get-delete",
    timeoutMs: 60_000,
    run: async (c) => {
      const session = await c.handle.createSession({
        cwd: "/workspace",
        env: { MOSOO_CONTRACT: "1" },
      });
      // getSession is handle-local mirror bookkeeping (no daemon route, spec §2.3); the
      // daemon legs here are POST /api/session/create and POST /api/session/delete.
      const gotBefore = (await c.handle.getSession(session.id))?.id;
      const deleted = await c.handle.deleteSession(session.id);
      const gotAfter = await c.handle.getSession(session.id);
      return { id: session.id, gotBefore, deleted, gotAfter };
    },
    check: (value) => {
      const r = value as {
        id: string;
        gotBefore: string | undefined;
        deleted: { sessionId: string; success: boolean; timestamp: string };
        gotAfter: unknown;
      };
      expect(r.id).not.toBe("");
      expect(r.gotBefore).toBe(r.id);
      expect(r.deleted.sessionId).toBe(r.id);
      expect(r.deleted.success).toBe(true);
      expect(r.gotAfter).toBeUndefined();
    },
  },
  {
    name: "process-lifecycle",
    timeoutMs: 120_000,
    run: async (c) => {
      // autoCleanup:false — the record must survive for the exit-then-logs assertions.
      // Task 14 f4 probe timing (probe body 5): one exec-proxy round trip costs 200–665ms,
      // so the old `sleep 0.2` process could never be observed "running" — the first GET
      // landed after it had already exited. `sleep 3` IS observable (the +482ms and +665ms
      // probe GETs both correctly showed "running") and still finishes well inside this
      // case budget (waitForExit attaches the SSE stream until exit).
      const proc = await c.handle.startProcess('sh -c "sleep 3; echo done"', {
        autoCleanup: false,
        cwd: "/workspace",
      });
      const statusWhileRunning = await proc.getStatus();
      const exit = await proc.waitForExit();
      const logs = await proc.getLogs();
      return { statusWhileRunning, exitCode: exit.exitCode, logs };
    },
    check: (value) => {
      const r = value as { statusWhileRunning: string; exitCode: number; logs: string };
      expect(r.statusWhileRunning).toBe("running");
      expect(r.exitCode).toBe(0);
      expect(r.logs).toContain("done");
    },
  },
  {
    name: "process-record-persistence",
    timeoutMs: 120_000,
    run: async (c) => {
      // R-P2-37 (binding, probe bodies 2–3): autoCleanup:true is NOT honored for record
      // removal on daemon 0.12.9 — the completed record's GET stays 200 `completed` forever
      // and DELETE is a kill-only verb (404 COMMAND_NOT_FOUND on an already-completed
      // record, and the record survives it). The old premise (autoCleanup drops the record
      // ⇒ poll for the 404 ⇒ getStatus "error") was FALSE, and its plain `exit 0` command
      // wedged that record's server-side lookup (probe body 6 — the shell-killer class that
      // produced run-3's 120s-timeout storm), so the exit runs through a child shell here.
      // The true 404 leg (PROCESS_NOT_FOUND, probe body 1) is unit-pinned in
      // selfhost-sandbox-handle.test.ts and is not constructible live because
      // DockerProcessHandle is module-private.
      const proc = await c.handle.startProcess("sh -c 'exit 0'", { autoCleanup: true });
      await proc.waitForExit();
      const first = await proc.getStatus();
      await sleepPromise(500);
      const second = await proc.getStatus();
      return { first, second };
    },
    check: (value) => {
      const r = value as { first: string; second: string };
      expect(r.first).toBe("completed");
      expect(r.second).toBe("completed");
    },
  },
  {
    name: "process-kill",
    timeoutMs: 120_000,
    run: async (c) => {
      const proc = await c.handle.startProcess("sleep 30", { autoCleanup: false });
      await proc.kill();
      let status = await proc.getStatus();
      for (let attempt = 0; attempt < 40 && status === "running"; attempt++) {
        await sleepPromise(250);
        status = await proc.getStatus();
      }
      return status;
    },
    check: (value) => {
      // The kill transition lands on one of these engine-observed states; anything else
      // (notably a stuck "running") is the failure this case exists to catch.
      expect(["exited", "error", "killed"]).toContain(value as string);
    },
  },
  {
    name: "backup-create-size",
    timeoutMs: 300_000,
    run: async (c) => {
      const dir = `${WORKSPACE}/backup-fixture`;
      await c.handle.writeFile(`${dir}/a.txt`, "alpha", { encoding: "utf8" });
      await c.handle.writeFile(`${dir}/sub/b.txt`, "bravo", { encoding: "utf8" });
      const backup = await c.handle.createBackup({ dir });
      const { dataKey, metaKey } = backupKeys(backup.id);
      trackObject(c.buckets.BACKUP_BUCKET, dataKey);
      trackObject(c.buckets.BACKUP_BUCKET, metaKey);
      // The R-P2-36 host-side byte leg is implicitly verified here: createBackup reads the
      // archive back through the bridge archive route and PUTs it to MinIO controller-side,
      // and this leg re-reads it — host→MinIO reachability and a working bridge are both
      // required for the case to pass (the container itself holds no URL or credential).
      const head = await c.buckets.BACKUP_BUCKET.head(dataKey);
      const metaObject = await c.buckets.BACKUP_BUCKET.get(metaKey);
      const meta =
        metaObject === null ? null : (JSON.parse(await metaObject.text()) as { sizeBytes: number });
      return { head, meta };
    },
    check: (value) => {
      const r = value as { head: { size: number } | null; meta: { sizeBytes: number } | null };
      expect(r.head).not.toBeNull();
      expect(r.head!.size).toBeGreaterThan(0);
      expect(r.meta).not.toBeNull();
      expect(r.meta!.sizeBytes).toBe(r.head!.size);
    },
  },
  {
    name: "backup-restore-fidelity",
    timeoutMs: 300_000,
    run: async (c) => {
      const dir = `${WORKSPACE}/restore-fixture`;
      await c.handle.writeFile(`${dir}/a.txt`, "original-a", { encoding: "utf8" });
      await c.handle.writeFile(`${dir}/sub/b.txt`, "original-b", { encoding: "utf8" });
      const backup = await c.handle.createBackup({ dir });
      const { dataKey, metaKey } = backupKeys(backup.id);
      trackObject(c.buckets.BACKUP_BUCKET, dataKey);
      trackObject(c.buckets.BACKUP_BUCKET, metaKey);
      // T3 byte fidelity: snapshot → mutate → restore → the snapshot content is back.
      await c.handle.writeFile(`${dir}/a.txt`, "mutated", { encoding: "utf8" });
      await c.handle.restoreBackup({ dir, id: backup.id });
      const restoredA = (await c.handle.readFile(`${dir}/a.txt`, { encoding: "utf8" })).content;
      // Evidence leg: `unsquashfs -ls` the REAL archived object (fetched bucket-side, pushed
      // into the container) against the fixture manifest — the plan pins a diff-empty check.
      const archiveObject = await c.buckets.BACKUP_BUCKET.get(dataKey);
      if (archiveObject === null) throw new Error(`backup archive ${dataKey} missing`);
      const archiveBytes = new Uint8Array(await archiveObject.arrayBuffer());
      const listPath = `/var/backups/contract-list-${backup.id}.sqsh`;
      await c.handle.writeFile(listPath, base64FromBytes(archiveBytes), { encoding: "base64" });
      const listing = await c.handle.exec(`/usr/bin/unsquashfs -ls ${listPath}`);
      await c.handle.exec(`rm -f ${listPath}`);
      // Raw listing goes to the evidence log (desensitized by convention — no creds here).
      console.log(`[contract evidence] unsquashfs -ls ${dataKey}:\n${listing.stdout}`);
      return { restoredA, listing: listing.stdout };
    },
    check: (value) => {
      const r = value as { restoredA: string; listing: string };
      expect(r.restoredA).toBe("original-a");
      const missing = ["a.txt", "sub/b.txt"].filter((name) => !r.listing.includes(name));
      expect(missing).toEqual([]);
    },
  },
  {
    name: "mount-materialize",
    timeoutMs: 180_000,
    run: async (c) => {
      const mountPath = `${WORKSPACE}/mnt`;
      const prefix = `ms-contract/mount/${randomUUID().slice(0, 8)}/`;
      await c.buckets.FILE_BUCKET.put(`${prefix}hello.txt`, "mount-hello", {
        httpMetadata: { contentType: "text/plain" },
      });
      trackObject(c.buckets.FILE_BUCKET, `${prefix}hello.txt`);
      await c.handle.mountBucket("FILE_BUCKET", mountPath, { localBucket: true, prefix });
      const cat = await c.handle.exec(`cat ${mountPath}/hello.txt`);
      await c.handle.unmountBucket(mountPath);
      const probe = await c.handle.exec(`test -e ${mountPath} && echo present || echo absent`);
      return { catExit: cat.exitCode, hello: cat.stdout, gone: probe.stdout.trim() };
    },
    check: (value) => {
      const r = value as { catExit: number; hello: string; gone: string };
      expect(r.catExit).toBe(0);
      expect(r.hello).toBe("mount-hello");
      expect(r.gone).toBe("absent");
    },
  },
  {
    name: "proxy-body-spool",
    timeoutMs: 180_000,
    // R-P2-19 ledger leg, re-armed by the R-P2-34 spool mechanism (commit 3b838a57): a
    // body-carrying POST /sandbox/:id/daemon (envelope {method,path,
    // body,headers} + content-type application/json + x-mosoo-selfhost-token — the exact
    // shape createDaemonClient's exec-proxy branch sends, R-P2-25) whose request body the
    // bridge spools into /tmp in the container via the archive API and feeds to curl with
    // --data-binary @file. Skeleton pins 64 KiB; the ~16 MiB full-size variant is
    // a controller live-run option, deliberately not in this table.
    run: async (c) => {
      const bytes = new Uint8Array(64 * 1024);
      for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
      const path = `${WORKSPACE}/proxy-body.bin`;
      await c.proxyDaemon.json("POST", "/api/write", {
        path,
        content: base64FromBytes(bytes),
        encoding: "base64",
      });
      const read = await c.proxyDaemon.json<{ content: string }>("POST", "/api/read", {
        path,
        encoding: "base64",
      });
      const expectedHash = await sha256Hex(bytes);
      const actualHash = await sha256Hex(bytesFromBase64(read.content));
      return { expectedHash, actualHash };
    },
    check: (value) => {
      const r = value as { expectedHash: string; actualHash: string };
      expect(r.actualHash).toBe(r.expectedHash);
    },
  },
];

gated("self-host live daemon contract (docker sandbox stack)", () => {
  beforeAll(async () => {
    const cfg = loadConfig();
    const sandbox = cfg.sandbox;
    if (sandbox === undefined) {
      throw new Error("live contract run requires a config with a sandbox block");
    }
    // Id shape follows the selfhost-* api-test family ("01…" prefix, docker-safe chars);
    // unique per run so bridge ensure can never adopt a stale managed container.
    sandboxId = `01c${randomUUID().replace(/-/g, "")}`;
    bridge = createBridgeClient(cfg);

    // Real bucket adapters, wiring copied from the Task 11 factory (adapters.ts is
    // module-private around sharedAdapters, so the harness mirrors its exact construction:
    // one S3Client over cfg.objectStorage, BACKUP_BUCKET and SANDBOX_STATE_BUCKET sharing
    // the same backupBucket adapter per spec §5.2 / ruling R-P2-12).
    const s3 = new S3Client({
      endpoint: cfg.objectStorage.endpoint,
      region: cfg.objectStorage.region,
      accessKeyId: cfg.objectStorage.accessKeyId,
      secretAccessKey: cfg.objectStorage.secretAccessKey,
    });
    await s3.putBucket(cfg.objectStorage.buckets.file);
    await s3.putBucket(cfg.objectStorage.buckets.backup);
    const buckets: HandleBuckets = {
      FILE_BUCKET: createR2BucketLike(s3, cfg.objectStorage.buckets.file),
      BACKUP_BUCKET: createR2BucketLike(s3, cfg.objectStorage.buckets.backup),
      SANDBOX_STATE_BUCKET: createR2BucketLike(s3, cfg.objectStorage.buckets.backup),
    };

    const handle = new DockerSandboxHandle({ sandboxId, cfg, buckets });
    // The real startup path drives creation: bridge inspect → POST /sandbox {sandboxId}
    // (token header R-P2-6) → daemon ping poll → version pin against expectedDaemonVersion.
    // Generous budget: a first run pays the server-side image-pull fallback inside ensure.
    await handle.ensureContainerReady({ allowRecovery: true });

    const resolveSessionIp = async (): Promise<string> => {
      const info = await (bridge as BridgeClient).inspect(sandboxId);
      if (!info.exists || info.sessionIp === undefined || info.sessionIp === "") {
        throw new Error(`contract harness: no session ip for sandbox ${sandboxId}`);
      }
      return info.sessionIp;
    };
    const daemon = createDaemonClient({ cfg, sandboxId, resolveSessionIp });
    // Same config with transport forced to exec-proxy (parseSelfHostConfig re-validation
    // keeps it a legal SelfHostConfig) — this is the R-P2-34 spool leg's transport.
    const proxyCfg = parseSelfHostConfig(
      JSON.stringify({ ...cfg, sandbox: { ...sandbox, transport: "exec-proxy" } }),
    ) as SelfHostConfig;
    const proxyDaemon = createDaemonClient({ cfg: proxyCfg, sandboxId, resolveSessionIp });

    context = { cfg, sandbox, sandboxId, handle, daemon, proxyDaemon, buckets };
  }, 300_000);

  afterAll(async () => {
    // Reclaim is unconditional and runs after failures too: the container must not survive
    // a thrown case. handle.destroy() = best-effort daemon kill-all + idempotent bridge
    // DELETE (the force-remove fallback lives server-side, R-P2-22 / Task 8 destroy path).
    const id = sandboxId;
    const client = bridge;
    const handle = context?.handle;
    sandboxId = "";
    bridge = undefined;
    context = undefined;

    for (const seeded of seededObjects.splice(0)) {
      try {
        await seeded.bucket.delete([seeded.key]);
      } catch {
        // ignored on purpose — leftover objects are baseline items for the controller sweep.
      }
    }

    if (client === undefined || id === "") return;
    if (handle !== undefined) {
      try {
        await handle.destroy();
      } catch {
        try {
          await client.remove(id);
        } catch (error) {
          throw new Error(`live contract reclaim failed for sandbox ${id} (container may leak)`, {
            cause: error,
          });
        }
      }
      return;
    }
    await client.remove(id);
  }, 120_000);

  for (const contractCase of CASES) {
    test(
      contractCase.name,
      async () => {
        contractCase.check(await contractCase.run(ctx()));
      },
      contractCase.timeoutMs,
    );
  }
});
