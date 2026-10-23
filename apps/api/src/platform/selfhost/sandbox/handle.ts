import { sleepPromise } from "@mosoo/effects";
import { lifecycleBridgeUrl, type SelfHostConfig } from "@mosoo/selfhost/config";
import type { R2BucketLike } from "@mosoo/selfhost/r2";

import { SANDBOX_RPC_FORWARD_METHODS } from "../../../adapters/durable-objects/sandbox-rpc-methods";
import type { SandboxNetworkConstraints } from "../../../modules/runtime/domain/sandbox-network-constraints";
import type { RuntimeSandboxBucketMountOptions } from "../../../modules/runtime/infrastructure/runtime-sandbox-bucket-mount";
import type {
  ExecutionSessionHandle,
  RuntimeCommandResultHandle,
  RuntimeFileReadHandle,
  RuntimeProcessExitHandle,
  RuntimeProcessHandle,
} from "../../../modules/runtime/infrastructure/sandbox-handles";
import { quoteShellArg } from "../../../shared/shell";
import { createBridgeClient, BridgeRequestError, type BridgeClient } from "./bridge-client";
import { createDaemonClient, DaemonRequestError, type DaemonClient } from "./daemon-client";

/**
 * DockerSandboxHandle — self-host sandbox delegate (spec §2.3 route table, §2.4 lifecycle,
 * §2.2-7 RPC guards). Task 7 landed the execution surface; Task 8 adds the lifecycle methods
 * (ensureContainerReady/destroy/setKeepAlive/network guard/dispose) and the non-forwarded RPC
 * guard loop; Task 9 materialized mountBucket/unmountBucket (spec §2.2-4, ruling R-P2-9);
 * Task 10 landed the backup chain createBackup/restoreBackup (spec §2.3, §4.2 I1–I5),
 * displacing the guard entries for those two methods (the guard loop skips prototype members);
 * ruling R-P2-36 re-based the backup byte legs host-side onto the lifecycle bridge's Docker
 * archive routes (the container holds zero URLs and zero credentials).
 */

// ensureContainerReady readiness-poll cadence, pinned by the plan (fixed 250ms tick bounded
// by cfg.sandbox.readyTimeoutMs).
const DAEMON_PING_POLL_INTERVAL_MS = 250;

// Materialized-mount accounting lives in the container as one marker file per mount path
// (cross-process source of truth per R-P2-9; the handle's Map is only a cache).
const SANDBOX_MOUNTS_DIR = "/var/mosoo/mounts";
// Quota guard headroom beyond the materialized bytes — spec §4.4 guard-not-wall.
const MOUNT_DISK_HEADROOM_BYTES = 64 * 1024 * 1024;
// base64 is assembled in 16KiB chunks: a single String.fromCharCode(...bytes) spread blows the
// argument stack on large objects (controller note, Task 9 brief).
const BASE64_CHUNK_BYTES = 16 * 1024;

// Backup-chain constants — verbatim transcription of plan Appendix B (spec §2.3/§4.2 I1–I5).
const BACKUP_CONTAINER_DIR = "/var/backups";
const BACKUP_STORAGE_PREFIX = "backups";
const BACKUP_ALLOWED_DIRS = ["/workspace", "/home", "/tmp", "/var/tmp", "/app"] as const;
const UNSQUASHFS = "/usr/bin/unsquashfs -f -d";
// restoreBackup object names: data key + meta key live under backups/<id>/ (plan controller
// note — key layout pinned by the tests). The R-P2-36 bridge archive PUT lands `<id>.sqsh`
// directly — atomic per file, so the curl-era `<id>.download` staging name is gone.
const BACKUP_ARCHIVE_OBJECT = "data.sqsh";
const BACKUP_META_OBJECT = "meta.json";
const BACKUP_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface ActiveMountRecord {
  bucket: string;
  prefix: string;
  readOnly: boolean;
}

// meta.json record written by createBackup and read by restoreBackup (plan §2.3 chain ⑤:
// createdAt is a ms *number* — unlike the CF SDK's ISO string, the plan pins this shape).
interface BackupMetaRecord {
  id: string;
  dir: string;
  name: string | null;
  sizeBytes: number;
  ttl: number | null;
  createdAt: number;
}

// Lenient list-page envelope: R2BucketLike.list returns `keys`; CF-style bindings (and the
// pinned Task 9 fake) return `objects`. Both shapes are accepted so the walk stays honest to
// HEAD's adapter contract while the plan's fake passes verbatim.
interface ListedMountPage {
  keys?: readonly { key: string; size: number }[];
  objects?: readonly { key: string; size: number }[];
  truncated?: boolean;
  cursor?: string | null;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += BASE64_CHUNK_BYTES) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + BASE64_CHUNK_BYTES));
  }
  return btoa(binary);
}

async function mountMarkerPath(mountPath: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(mountPath));
  let hex = "";
  for (const byte of new Uint8Array(digest)) hex += byte.toString(16).padStart(2, "0");
  return `${SANDBOX_MOUNTS_DIR}/${hex}.json`;
}

// Ruling R-P2-23 lenient df parse: the fake harness emits a bare avail-KB line, real `df -k`
// emits header + data rows — both resolve through this formula (header-only output yields NaN
// and the caller fails closed).
function parseDfAvailBytes(stdout: string): number {
  const rows = stdout.trim().split("\n");
  const row = (rows[1] ?? rows[0] ?? "").trim().split(/\s+/);
  const availKB = Number(row.length >= 4 ? row[3] : row[row.length - 1]);
  return availKB * 1024;
}

// zip-slip defense line (Task 9 brief): a traversal segment (`..`/`.`) skips the whole object —
// joining after dropping the segments would silently materialize `../escape` inside the mount,
// which the pinned test's exact written-path list forbids; empty after filtering is a directory
// placeholder key and is skipped too.
function sanitizeMountRelKey(key: string, prefix: string): string | null {
  if (!key.startsWith(prefix)) return null;
  const segments = key.slice(prefix.length).split("/");
  if (segments.some((segment) => segment === ".." || segment === ".")) return null;
  const relKey = segments.filter((segment) => segment !== "").join("/");
  return relKey === "" ? null : relKey;
}

function parseMountMarkerRecord(stdout: string): ActiveMountRecord | null {
  try {
    const parsed = JSON.parse(stdout) as unknown;
    if (typeof parsed !== "object" || parsed === null) return null;
    const record = parsed as { bucket?: unknown; prefix?: unknown; readOnly?: unknown };
    if (typeof record.bucket !== "string" || typeof record.prefix !== "string") return null;
    return { bucket: record.bucket, prefix: record.prefix, readOnly: record.readOnly === true };
  } catch {
    return null;
  }
}

// I5 (spec §4.2): the CF SDK's validateBackupDir boundary semantics — the dir must equal an
// allowed root or sit below it behind a path separator (`/workspaces` is NOT under `/workspace`).
// Transcribed for BOTH create and restore: the SDK validates the restore dir too
// (sandbox dist 11262/11385) and spec §4.2 names the whole check function the I5 copy target.
function assertBackupDir(dir: string): void {
  if (!BACKUP_ALLOWED_DIRS.some((prefix) => dir === prefix || dir.startsWith(`${prefix}/`))) {
    throw new Error(`sandbox backup dir ${dir} is outside the allowed prefixes`);
  }
}

export interface DockerSandboxHandleDeps {
  sandboxId: string;
  cfg: SelfHostConfig;
  fetchImpl?: typeof fetch;
  buckets?: Record<string, R2BucketLike>;
  // Test-only injections (house ruling R-P2-13a): production defaults are bridge-inspect for
  // the session IP and cfg.sandbox.daemonPort for the daemon origin.
  resolveSessionIp?: () => Promise<string>;
  daemonPortOverride?: number;
  testHooks?: {
    exec?: (cmd: string) => Promise<RuntimeCommandResultHandle>;
    writeFile?: (path: string, content: string, encoding?: string) => Promise<void>;
  };
}

interface SessionMirror {
  id: string;
  cwd?: string;
  env?: Record<string, string>;
}

interface DockerSandboxSessionView extends ExecutionSessionHandle {
  readonly id: string;
}

interface StartProcessOptions {
  autoCleanup?: boolean;
  cwd?: string;
  env?: Record<string, string | undefined>;
  processId?: string;
  sessionId?: string;
}

function parseStreamEvent(line: string): { type?: string; exitCode?: number } | undefined {
  // Task 14 live probes (finding 7): the real stream is SSE — every event line carries a
  // `data: ` prefix with blank-line separators. A leading `data:` plus optional single space
  // is stripped before the JSON test; bare NDJSON lines stay tolerated and non-JSON lines
  // (comments, blank frames) are ignored.
  let trimmed = line.trim();
  if (trimmed.startsWith("data:")) {
    trimmed = trimmed.slice("data:".length);
    if (trimmed.startsWith(" ")) trimmed = trimmed.slice(1);
  }
  if (!trimmed.startsWith("{")) return undefined;
  try {
    return JSON.parse(trimmed) as { type?: string; exitCode?: number };
  } catch {
    return undefined;
  }
}

class DockerProcessHandle implements RuntimeProcessHandle {
  readonly #daemon: DaemonClient;
  readonly #id: string;
  readonly id: string;
  readonly pid: number;

  constructor(daemon: DaemonClient, id: string, pid: number) {
    this.#daemon = daemon;
    this.#id = id;
    this.id = id;
    this.pid = pid;
  }

  async getStatus(): Promise<string> {
    try {
      // Task 14 live probes (finding 4): the status lives at `process.status`, not top level.
      // A 200 whose shape carries no status is foreign — report "error", never crash.
      const view = await this.#daemon.json<{ process?: { status?: string } }>(
        "GET",
        `/api/process/${this.#id}`,
      );
      return view.process?.status ?? "error";
    } catch (error) {
      // SDK semantics: unknown process ⇒ status "error" (contract §2.3, 404 leg).
      if (error instanceof DaemonRequestError && error.status === 404) return "error";
      throw error;
    }
  }

  async getLogs(): Promise<string> {
    // Task 14 live probes (finding 6): logs arrive in a JSON envelope, output at `stdout`.
    const parsed = await this.#daemon.json<{ stdout?: unknown }>(
      "GET",
      `/api/process/${this.#id}/logs`,
    );
    return typeof parsed.stdout === "string" ? parsed.stdout : "";
  }

  async kill(): Promise<void> {
    await this.#daemon.json("DELETE", `/api/process/${this.#id}`);
  }

  // §2.3 via live probes: SSE `data:` frames (parseStreamEvent strips the prefix);
  // `{type:"exit",exitCode}` resolves. Caller-side AbortController owns the timeout
  // (fetch passthrough lands with Task 8 wiring).
  async waitForExit(): Promise<RuntimeProcessExitHandle> {
    const response = await this.#daemon.raw("GET", `/api/process/${this.#id}/stream`);
    if (response.body === null) throw new Error("process stream ended without exit event");
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const chunk = await reader.read();
      if (chunk.value !== undefined) buffer += decoder.decode(chunk.value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? ""; // keep the partial trailing line for the next chunk
      for (const line of lines) {
        const event = parseStreamEvent(line);
        if (event?.type === "exit") {
          return { exitCode: typeof event.exitCode === "number" ? event.exitCode : 0 };
        }
      }
      if (chunk.done) {
        // Task 7 review Minor-2: flush the decoder at EOF so a trailing partial multi-byte
        // sequence cannot be dropped (a flushed fragment cannot contain "\n").
        buffer += decoder.decode();
        const event = parseStreamEvent(buffer);
        if (event?.type === "exit") {
          return { exitCode: typeof event.exitCode === "number" ? event.exitCode : 0 };
        }
        throw new Error("process stream ended without exit event");
      }
    }
  }
}

class DockerSandboxSession implements DockerSandboxSessionView {
  readonly #handle: DockerSandboxHandle;
  readonly #id: string;
  readonly id: string;

  constructor(handle: DockerSandboxHandle, id: string) {
    this.#handle = handle;
    this.#id = id;
    this.id = id;
  }

  exec(command: string, options?: { timeout?: number }): Promise<RuntimeCommandResultHandle> {
    return this.#handle.exec(command, { ...options, sessionId: this.#id });
  }

  readFile(
    path: string,
    options?: { encoding?: "base64" | "utf8" },
  ): Promise<RuntimeFileReadHandle> {
    return this.#handle.readFile(path, { ...options, sessionId: this.#id });
  }

  writeFile(
    path: string,
    content: string,
    options?: { encoding?: "base64" | "utf8" },
  ): Promise<void> {
    return this.#handle.writeFile(path, content, { ...options, sessionId: this.#id });
  }

  mkdir(path: string, options?: { recursive?: boolean }): Promise<void> {
    return this.#handle.mkdir(path, { ...options, sessionId: this.#id });
  }

  startProcess(
    command: string,
    options: {
      autoCleanup?: boolean;
      cwd?: string;
      env?: Record<string, string | undefined>;
      processId?: string;
    },
  ): Promise<RuntimeProcessHandle> {
    return this.#handle.startProcess(command, { ...options, sessionId: this.#id });
  }
}

export class DockerSandboxHandle implements ExecutionSessionHandle {
  readonly #sandboxId: string;
  readonly #cfg: SelfHostConfig;
  readonly #daemon: DaemonClient;
  readonly #bridge: BridgeClient;
  readonly #fetchImpl: typeof fetch;
  readonly #resolveSessionIp: () => Promise<string>;
  readonly #sessions = new Map<string, SessionMirror>();
  readonly #buckets: Record<string, R2BucketLike>;
  readonly #testHooks: DockerSandboxHandleDeps["testHooks"];
  readonly #activeMounts = new Map<string, ActiveMountRecord>();
  #sessionIp: string | undefined;
  #keepAlive = false;
  // CF-lane parity (W3/L3): `@cloudflare/sandbox` lazily boots the container on the first
  // exec/write call, so upstream callers that never touch the DO seam (the environment
  // package build path takes this handle directly from the factory) assume auto-start.
  // The self-host handle therefore runs the same startup contract once before its first
  // daemon round-trip; a successful ensureContainerReady from the DO seam satisfies the
  // guard too. Failures clear the memo so the next call retries (bridge ensure is
  // idempotent server-side, so concurrent ensures are safe).
  #containerStarted = false;
  #lazyStart: Promise<void> | undefined;

  constructor(deps: DockerSandboxHandleDeps) {
    this.#sandboxId = deps.sandboxId;
    this.#cfg = deps.cfg;
    // R-P2-49(1): store a wrapper arrow, never the bare global fetch — workerd rejects calling
    // the native stub with a non-global receiver ("Illegal invocation" through this.#fetchImpl,
    // RUN-4 #bridgeGetArchive), while the wrapper's bare inner call is receiver-free and legal.
    // Closure capture + bare call is the same idiom proven at bridge-client.ts:52/daemon-client.ts:45.
    this.#fetchImpl = deps.fetchImpl ?? ((input, init) => fetch(input, init));
    const injectedIp = deps.resolveSessionIp;
    this.#resolveSessionIp = injectedIp ?? ((): Promise<string> => this.#inspectSessionIp());
    // Test-only daemon-port override: rebuild the sandbox block with the port pinned. In
    // exec-proxy mode the daemon origin is resolved in-container by the bridge, so the
    // override is inert there — matching its test-injection purpose.
    const daemonCfg: SelfHostConfig =
      deps.daemonPortOverride === undefined || deps.cfg.sandbox === undefined
        ? deps.cfg
        : { ...deps.cfg, sandbox: { ...deps.cfg.sandbox, daemonPort: deps.daemonPortOverride } };
    this.#daemon = createDaemonClient({
      cfg: daemonCfg,
      sandboxId: deps.sandboxId,
      resolveSessionIp: this.#resolveSessionIp,
      fetchImpl: this.#fetchImpl,
    });
    // Lifecycle bridge client for the Task 5 routes. Built after the daemon client so a
    // sandbox-less config still fails with the daemon client's message first (Task 7 parity).
    this.#bridge = createBridgeClient(deps.cfg, this.#fetchImpl);
    // deps.buckets backs Task 9's materialized mounts (Task 11 injects FILE_BUCKET/
    // BACKUP_BUCKET/SANDBOX_STATE_BUCKET); deps.testHooks short-circuit exec/writeFile per
    // house ruling R-P2-13a.
    this.#buckets = deps.buckets ?? {};
    this.#testHooks = deps.testHooks;
  }

  // Direct-transport origin: bridge-inspect the session IP once and cache it (spec §2.5).
  async #inspectSessionIp(): Promise<string> {
    if (this.#sessionIp !== undefined) return this.#sessionIp;
    const response = await this.#fetchImpl(
      `${lifecycleBridgeUrl(this.#cfg)}/sandbox/${encodeURIComponent(this.#sandboxId)}`,
      { headers: { "x-mosoo-selfhost-token": this.#cfg.internalToken } },
    );
    if (!response.ok) {
      const bodyText = await response.text().catch(() => "");
      throw new Error(`sandbox inspect failed: ${response.status} ${bodyText}`);
    }
    const info = (await response.json()) as { exists?: boolean; sessionIp?: string };
    if (info.exists !== true || typeof info.sessionIp !== "string" || info.sessionIp === "") {
      throw new Error(`session ip unavailable for sandbox ${this.#sandboxId}`);
    }
    this.#sessionIp = info.sessionIp;
    return this.#sessionIp;
  }

  // Refresh the direct-transport session-IP cache: daemon requests resolve the origin lazily
  // through #resolveSessionIp, so a successful lifecycle round-trip must pin the fresh value
  // (Task 8 brief). A bridge "" means "no session IP yet" — leave the cache untouched and let
  // the lazy inspect retry.
  #cacheSessionIp(sessionIp: string | undefined): void {
    if (sessionIp === undefined || sessionIp === "") return;
    this.#sessionIp = sessionIp;
  }

  async exec(
    command: string,
    options?: { timeout?: number; sessionId?: string; signal?: AbortSignal },
  ): Promise<RuntimeCommandResultHandle> {
    // Test hooks (R-P2-13a): the mount paths below route every container round-trip through
    // these public methods, so the hooks are the single short-circuit point.
    const execHook = this.#testHooks?.exec;
    if (execHook !== undefined) return execHook(command);
    await this.#requireStarted();
    const result = await this.#daemon.json<{ exitCode: number; stdout: string; stderr: string }>(
      "POST",
      "/api/execute",
      {
        command,
        ...(options?.sessionId === undefined ? {} : { sessionId: options.sessionId }),
        ...(options?.timeout === undefined ? {} : { timeoutMs: options.timeout }),
      },
    );
    return { ...result, success: result.exitCode === 0 };
  }

  async readFile(
    path: string,
    options?: { encoding?: "base64" | "utf8"; sessionId?: string },
  ): Promise<RuntimeFileReadHandle> {
    const encoding = options?.encoding ?? "utf8";
    await this.#requireStarted();
    const result = await this.#daemon.json<{ content: string }>("POST", "/api/read", {
      path,
      ...(options?.sessionId === undefined ? {} : { sessionId: options.sessionId }),
      encoding,
    });
    return { content: result.content, encoding };
  }

  // Daemon /api/write creates parent dirs as a side effect (Task 14 live assertion).
  async writeFile(
    path: string,
    content: string,
    options?: { encoding?: "base64" | "utf8"; sessionId?: string },
  ): Promise<void> {
    const writeHook = this.#testHooks?.writeFile;
    if (writeHook !== undefined) {
      await writeHook(path, content, options?.encoding);
      return;
    }
    await this.#requireStarted();
    await this.#daemon.json("POST", "/api/write", {
      path,
      content,
      ...(options?.encoding === undefined ? {} : { encoding: options.encoding }),
      ...(options?.sessionId === undefined ? {} : { sessionId: options.sessionId }),
    });
  }

  async mkdir(path: string, options?: { recursive?: boolean; sessionId?: string }): Promise<void> {
    // Task 14 live probes (finding 1): `recursive` is a TOP-LEVEL flag — a nested `options`
    // object is silently ignored and the mkdir runs non-recursive (500 on a missing parent).
    await this.#requireStarted();
    await this.#daemon.json("POST", "/api/mkdir", {
      path,
      recursive: options?.recursive ?? false,
      ...(options?.sessionId === undefined ? {} : { sessionId: options.sessionId }),
    });
  }

  async startProcess(command: string, options: StartProcessOptions): Promise<RuntimeProcessHandle> {
    // Task 14 live probes (finding 3): the daemon returns the id top-level as `processId`.
    await this.#requireStarted();
    const process = await this.#daemon.json<{ processId: string; pid: number }>(
      "POST",
      "/api/process/start",
      {
        command,
        args: [],
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        ...(options.env === undefined ? {} : { env: options.env }),
        ...(options.autoCleanup === undefined ? {} : { autoCleanup: options.autoCleanup }),
        ...(options.processId === undefined ? {} : { processId: options.processId }),
        ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
      },
    );
    return new DockerProcessHandle(this.#daemon, process.processId, process.pid);
  }

  async createSession(options?: {
    cwd?: string;
    env?: Record<string, string>;
    id?: string;
  }): Promise<DockerSandboxSessionView> {
    // Task 14 live probes (finding 2): the created session id rides at `data.id`.
    let sessionId: string;
    await this.#requireStarted();
    try {
      const created = await this.#daemon.json<{ success?: boolean; data?: { id?: string } }>(
        "POST",
        "/api/session/create",
        {
          ...(options?.id === undefined ? {} : { id: options.id }),
          ...(options?.cwd === undefined ? {} : { cwd: options.cwd }),
          ...(options?.env === undefined ? {} : { env: options.env }),
        },
      );
      const createdId = created.data?.id;
      if (createdId === undefined || createdId === "") {
        throw new Error("daemon session/create response missing data.id");
      }
      sessionId = createdId;
    } catch (error) {
      // R-P2-50 adoption leg (RUN-5). Controller live probe (PoC Mac 2026-10-20): a duplicate
      // create answers HTTP 409 SESSION_ALREADY_EXISTS — the daemon genuinely HAS the session,
      // so the 409 STATUS is the attach truth (R-P2-21 status-based discrimination; product
      // layers keep their own text predicate). Handles are per-request and the mirror is
      // per-handle, so a live daemon session legitimately presents as a fresh 409. Register
      // the mirror under the REQUESTED id and return the view instead of rethrowing; a
      // no-id create has nothing to adopt and every non-409 propagates unchanged.
      if (error instanceof DaemonRequestError && error.status === 409) {
        if (options?.id === undefined || options.id === "") throw error;
        sessionId = options.id;
      } else {
        throw error;
      }
    }
    const entry: SessionMirror = {
      id: sessionId,
      ...(options?.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(options?.env === undefined ? {} : { env: options.env }),
    };
    this.#sessions.set(entry.id, entry);
    return new DockerSandboxSession(this, entry.id);
  }

  // No daemon route (contract §2.3): provider-local mirror; unknown ⇒ undefined — and a miss
  // is NOT a license to fabricate (R-P2-50). Handles are constructed per request, so the mirror
  // legitimately loses sessions the daemon still has; the live PoC probe showed process/start
  // with an UNKNOWN sessionId silently executes WITHOUT the session context (wrong-cwd runs),
  // so attach authority lives exclusively in createSession's 409-adoption. Consumers must go
  // through attachOrAdoptSandboxSession (modules layer) and fail explicitly on a hard miss
  // (SPEC.md:53 continuation parity, SPEC.md:56 no empty workspace).
  async getSession(sessionId: string): Promise<DockerSandboxSessionView | undefined> {
    const entry = this.#sessions.get(sessionId);
    if (entry === undefined) return undefined;
    return new DockerSandboxSession(this, entry.id);
  }

  async deleteSession(
    sessionId: string,
  ): Promise<{ sessionId: string; success: boolean; timestamp: string }> {
    await this.#daemon.json("POST", "/api/session/delete", { sessionId });
    this.#sessions.delete(sessionId);
    return { sessionId, success: true, timestamp: new Date().toISOString() };
  }

  // Startup path (spec §2.4): bridge inspect → ensure when absent or (stopped && allowRecovery)
  // → readiness poll on daemon /api/ping (250ms tick inside the cfg.sandbox.readyTimeoutMs
  // budget) → pin /api/version against cfg.sandbox.expectedDaemonVersion. Every terminal failure
  // speaks the startup-retry vocabulary (`container did not start` / `no container instance`) so
  // the DO-side canRetryContainerStartup loop (sandbox-startup.ts:13-21) keeps its meaning.
  async ensureContainerReady(options: { allowRecovery: boolean }): Promise<void> {
    const sandbox = this.#cfg.sandbox;
    if (sandbox === undefined) {
      throw new Error("sandbox lifecycle requested but config.sandbox is absent");
    }
    const info = await this.#bridge.inspect(this.#sandboxId);
    if (!info.exists || (!info.running && options.allowRecovery)) {
      // Bridge ensure is idempotent server-side (create+start / start-if-stopped / running-noop)
      // and hides the image-pull fallback, so the worker never re-creates blindly (Task 5).
      const ensured = await this.#bridge.ensure(this.#sandboxId);
      this.#cacheSessionIp(ensured.sessionIp);
    } else if (!info.running) {
      // Verbatim plan wording — matches the `no container instance` token of the retry vocabulary.
      throw new Error(`no container instance for sandbox ${this.#sandboxId}`);
    } else {
      this.#cacheSessionIp(info.sessionIp);
    }
    const deadline = Date.now() + sandbox.readyTimeoutMs;
    for (;;) {
      try {
        await this.#daemon.json("GET", "/api/ping");
        break;
      } catch (error) {
        if (Date.now() >= deadline) {
          throw new Error(
            `container did not start: sandbox ${this.#sandboxId} daemon unreachable within ${sandbox.readyTimeoutMs}ms`,
            { cause: error },
          );
        }
        await sleepPromise(DAEMON_PING_POLL_INTERVAL_MS);
      }
    }
    const version = await this.#daemon.json<{ version: string }>("GET", "/api/version");
    if (version.version !== sandbox.expectedDaemonVersion) {
      throw new Error(
        `container did not start: sandbox daemon version ${version.version} != ${sandbox.expectedDaemonVersion}`,
      );
    }
    this.#containerStarted = true;
  }

  // W3/L3 lazy-start guard — see the field comment at the declaration.
  async #requireStarted(): Promise<void> {
    if (this.#containerStarted) return;
    const pending =
      this.#lazyStart ??= this.ensureContainerReady({ allowRecovery: true }).catch((error) => {
        if (this.#lazyStart === pending) this.#lazyStart = undefined;
        throw error;
      });
    await pending;
  }

  // v1: the flag is handle-local bookkeeping only — no daemon-side keep-alive effect; the
  // maintenance reclaim path reads bridge state instead. The equality guard is the field's
  // first read: a write-only private field trips noUnusedLocals, the same TS6133 gate that
  // deferred the #keepAlive declaration from Task 7 to here.
  async setKeepAlive(keepAlive: boolean): Promise<void> {
    if (this.#keepAlive === keepAlive) return;
    this.#keepAlive = keepAlive;
  }

  // Self-host v1 egress is the Task 6 squid proxy with no per-host allowlist enforcement point,
  // so anything but the default full policy must fail loudly rather than silently widen egress.
  async configureNetworkConstraints(constraints: SandboxNetworkConstraints): Promise<void> {
    if (constraints.networkPolicy !== "full") {
      throw new Error("self-host v1 supports networkPolicy=full only");
    }
  }

  // Teardown (spec §2.4): daemon kill-all is best-effort — the container may already be gone
  // (404, refused connection, or unresolvable session IP) and must never block the authoritative
  // step, mirroring lifecycle-bridge deleteSandbox's intentionally ignored stop leg. bridge.remove
  // is idempotent server-side; a 404 here means "already gone" and is swallowed by status, never
  // by message text (R-P2-21).
  async destroy(): Promise<void> {
    this.#containerStarted = false;
    try {
      await this.#daemon.json("DELETE", "/api/process/kill-all");
    } catch {
      // ignored on purpose — bridge.remove below owns the outcome.
    }
    try {
      await this.#bridge.remove(this.#sandboxId);
    } catch (error) {
      if (error instanceof BridgeRequestError && error.status === 404) return;
      throw error;
    }
  }

  // `using` support. The handle never owns container teardown — destroy() is explicit (spec
  // §2.4) — so dispose only releases handle-local state, of which there is none yet.
  [Symbol.dispose](): void {
    // intentionally empty
  }

  // Materialized mount (spec §2.2-4, ruling R-P2-9): self-host v1 has no FUSE — "mount" is
  // list(prefix) → per-object get → base64 /api/write under mountPath. The credentialProxy
  // options shape can never be honored here and fails closed. Quota is a guard not a wall
  // (spec §4.4): the whole inventory is listed first (a stalled list cursor fails the walk
  // closed), `df -k /` gates the materialization, and any failure — writes or the accounting
  // legs, which gate on .success because the daemon answers 200 on non-zero exit (review R1) —
  // rolls the half-materialized mount back before rethrowing (I1).
  async mountBucket(
    bucket: string,
    mountPath: string,
    options: RuntimeSandboxBucketMountOptions,
  ): Promise<void> {
    if (options.localBucket !== true) {
      throw new Error("self-host mount requires localBucket mode");
    }
    const source = this.#buckets[bucket];
    if (source === undefined) {
      throw new Error(`unknown bucket for sandbox mount: ${bucket}`);
    }

    // Bucket inventory uses literal prefix semantics (R2 and MinIO both): stored keys are
    // created by createFileObjectKey WITHOUT a leading slash, while the business layer's
    // normalizeRuntimeSandboxBucketPrefix FORCES one onto mount.prefix for the FUSE lane,
    // which trims it internally. Query and sanitize with the slash stripped, or the walk
    // finds zero keys and the mount "succeeds" as an empty directory (Mac PoC, empty
    // session-files, 2026-10-22).
    const bucketPrefix = options.prefix.replace(/^\/+/gu, "");

    // Full inventory first: the quota guard needs totalBytes before the first write.
    const listed: { key: string; size: number }[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page: ListedMountPage = await source.list(
        cursor === undefined ? { prefix: bucketPrefix } : { prefix: bucketPrefix, cursor },
      );
      for (const item of page.keys ?? page.objects ?? []) {
        listed.push(item);
      }
      if (page.truncated !== true) break;
      const next = page.cursor;
      // Review R1 Minor-1: a truncated page whose cursor is missing or does not advance means
      // the inventory is provably partial — fail closed instead of mounting a silent subset.
      if (typeof next !== "string" || next === cursor) {
        throw new Error(`mount inventory failed: bucket ${bucket} list did not advance`);
      }
      cursor = next;
    }

    let totalBytes = 0;
    for (const item of listed) totalBytes += Number.isFinite(item.size) ? item.size : 0;
    const df = await this.exec("df -k /");
    if (df.success !== true) {
      throw new Error(`sandbox disk space check failed: df exit ${df.exitCode}`);
    }
    const availBytes = parseDfAvailBytes(df.stdout);
    if (!Number.isFinite(availBytes)) {
      throw new Error("sandbox disk space check failed: could not parse df output");
    }
    const needed = Math.ceil(totalBytes * 1.2 + MOUNT_DISK_HEADROOM_BYTES);
    if (needed > availBytes) {
      throw new Error(
        `insufficient sandbox disk space for mount: need ${needed} bytes, ${availBytes} available`,
      );
    }

    const readOnly = options.readOnly === true;
    const record: ActiveMountRecord = { bucket, prefix: bucketPrefix, readOnly };
    const markerPath = await mountMarkerPath(mountPath);
    // Bookkeeping marker goes through exec (mkdir -p + printf), not the /api/write object
    // pipeline: accounting must never masquerade as a materialized mount file (pinned by
    // selfhost-sandbox-mount.test.ts — written captures only mount payloads).
    const marker = { ...record, mountedAt: Date.now() };
    try {
      for (const item of listed) {
        const relKey = sanitizeMountRelKey(item.key, bucketPrefix);
        if (relKey === null) continue; // traversal / directory-placeholder key
        const object = await source.get(item.key);
        if (object === null) continue; // vanished between list and get
        const bytes = new Uint8Array(await object.arrayBuffer());
        await this.writeFile(`${mountPath}/${relKey}`, bytesToBase64(bytes), {
          encoding: "base64",
        });
      }
      // Review R1 Important-1: the daemon answers 200 on a non-zero exit (daemon-client.ts:95),
      // so accounting-mutating legs gate on .success — no marker, no chmod, no success.
      const markerWrite = await this.exec(
        `mkdir -p ${quoteShellArg(SANDBOX_MOUNTS_DIR)} && printf '%s' ${quoteShellArg(JSON.stringify(marker))} > ${quoteShellArg(markerPath)}`,
      );
      if (markerWrite.success !== true) {
        throw new Error(`sandbox mount marker write failed: exit ${markerWrite.exitCode}`);
      }
      if (readOnly) {
        // Files lose write permission; directories keep +x so the mount stays traversable.
        const chmod = await this.exec(
          `find ${quoteShellArg(mountPath)} -type f -exec chmod a-w {} +`,
        );
        if (chmod.success !== true) {
          throw new Error(`sandbox mount chmod failed: exit ${chmod.exitCode}`);
        }
      }
      this.#activeMounts.set(mountPath, record);
    } catch (error) {
      // I1: a partial materialization is never left visible — best-effort rollback, rethrow.
      // One combined command also drops a marker written before a later leg failed; a rollback
      // that itself failed is tolerated because the surface error is the mount's own failure.
      try {
        await this.exec(`rm -rf ${quoteShellArg(mountPath)} && rm -f ${quoteShellArg(markerPath)}`);
      } catch {
        // ignored on purpose — the original write failure stays the surface error.
      }
      throw error;
    }
  }

  // Unmount = tear the materialized tree down and drop the marker. The marker file is the
  // cross-process accounting source of truth, so a handle whose mirror never saw the mount
  // checks `cat marker` before declaring the path unmounted.
  async unmountBucket(mountPath: string): Promise<void> {
    const markerPath = await mountMarkerPath(mountPath);
    if (!this.#activeMounts.has(mountPath)) {
      const read = await this.exec(`cat ${quoteShellArg(markerPath)}`);
      const record = read.success === true ? parseMountMarkerRecord(read.stdout) : null;
      if (record === null) {
        // Verbatim SDK sandbox.ts:2388 wording — checkpoint cleanup matches it by includes
        // (Review Focus #5); any swallowing of this error lives in Task 10, not here.
        throw new Error(`No active mount found at path: ${mountPath}`);
      }
    }
    // Review R1 Important-1: one combined command so path and marker can never diverge
    // mid-cleanup, gated on .success (the daemon answers 200 on a non-zero exit). On failure
    // the mirror entry stays — a later retry re-attempts the real teardown instead of the
    // marker fallback declaring "No active mount" for a mount that was never fully torn down.
    const cleanup = await this.exec(
      `rm -rf ${quoteShellArg(mountPath)} && rm -f ${quoteShellArg(markerPath)}`,
    );
    if (cleanup.success !== true) {
      throw new Error(`sandbox unmount cleanup failed: exit ${cleanup.exitCode}`);
    }
    this.#activeMounts.delete(mountPath);
  }

  // Backup-chain bucket resolution (plan controller note): BACKUP_BUCKET is the backup
  // chain's default source and SANDBOX_STATE_BUCKET is where meta/state lives; the Task 11
  // factory injects both bindings with the same MinIO adapter, and the CF-side reads
  // (native-checkpoint-bundle.ts) use BACKUP_BUCKET for data+meta — so BACKUP_BUCKET wins
  // with SANDBOX_STATE_BUCKET as the fallback, keeping both stores' views of one bucket honest.
  #backupBucket(): R2BucketLike {
    const source = this.#buckets["BACKUP_BUCKET"] ?? this.#buckets["SANDBOX_STATE_BUCKET"];
    if (source === undefined) {
      throw new Error("unknown bucket for sandbox backup");
    }
    return source;
  }

  // R-P2-36 host-mediated archive legs: the backup/restore BYTES cross the provider boundary
  // through the lifecycle bridge's Docker archive routes (host-side docker getArchiveBytes /
  // putFileBytes), not through container-side curl against presigned S3 URLs — the Task 14
  // live probe proved sandbox→object-storage traffic impossible on the internal/ICC-off nets,
  // so the container holds zero credentials and zero URLs. Error style mirrors
  // #inspectSessionIp: status + short body (discrimination is status-based, R-P2-21 lineage).
  async #bridgeGetArchive(archivePath: string): Promise<Uint8Array<ArrayBuffer>> {
    const response = await this.#fetchImpl(
      `${lifecycleBridgeUrl(this.#cfg)}/sandbox/${encodeURIComponent(this.#sandboxId)}/archive?path=${encodeURIComponent(archivePath)}`,
      { headers: { "x-mosoo-selfhost-token": this.#cfg.internalToken } },
    );
    if (!response.ok) {
      const bodyText = await response.text().catch(() => "");
      throw new Error(`sandbox archive read failed: ${response.status} ${bodyText}`);
    }
    return new Uint8Array(await response.arrayBuffer());
  }

  async #bridgePutArchive(
    dirPath: string,
    fileName: string,
    contents: Uint8Array<ArrayBuffer>,
  ): Promise<void> {
    const response = await this.#fetchImpl(
      `${lifecycleBridgeUrl(this.#cfg)}/sandbox/${encodeURIComponent(this.#sandboxId)}/archive?path=${encodeURIComponent(dirPath)}&name=${encodeURIComponent(fileName)}`,
      {
        method: "PUT",
        headers: { "x-mosoo-selfhost-token": this.#cfg.internalToken },
        body: contents,
      },
    );
    if (!response.ok) {
      const bodyText = await response.text().catch(() => "");
      throw new Error(`sandbox archive write failed: ${response.status} ${bodyText}`);
    }
  }

  // Backup chain (spec §2.3, §4.2 I1/I2/I5) — byte legs host-mediated per ruling R-P2-36: the
  // archive is read back over the bridge route and stored through the server-side R2BucketLike
  // binding, so the self-host container never holds bucket credentials, presigned URLs, or a
  // curl binary for these legs. The objectStorage endpoint only needs host-side reachability
  // now (supersedes R-P2-8's both-sides requirement; Task 13 doctor checks it, Task 16 runbook
  // states it). Semantics derived from the CF SDK: localBucket=true is the server-side-binding
  // flow (doCreateBackupLocal reads env.BACKUP_BUCKET directly, sandbox dist 11045-11150) —
  // which is exactly what this path is; the unset/false production flow mounts the bucket
  // in-container (s3fs + FUSE) — impossible on self-host v1 (no FUSE, ruling R-P2-9 lineage),
  // so `localBucket` does not branch behavior here.
  async createBackup(options: {
    dir: string;
    localBucket?: boolean;
    ttl?: number;
  }): Promise<{ dir: string; id: string }> {
    assertBackupDir(options.dir);
    const bucket = this.#backupBucket();
    const id = crypto.randomUUID();
    const dataKey = `${BACKUP_STORAGE_PREFIX}/${id}/${BACKUP_ARCHIVE_OBJECT}`;
    const metaKey = `${BACKUP_STORAGE_PREFIX}/${id}/${BACKUP_META_OBJECT}`;
    const archivePath = `${BACKUP_CONTAINER_DIR}/${id}.sqsh`;
    try {
      const created = await this.#daemon.json<{ sizeBytes: number }>("POST", "/api/backup/create", {
        dir: options.dir,
        archivePath,
        gitignore: false,
        excludes: [],
      });
      // R-P2-36 upload leg: read the archive back host-side over the bridge and store it
      // through the binding. The transfer gate fails the leg before the first bucket write if
      // the copied bytes disagree with the daemon's authoritative sizeBytes.
      const bytes = await this.#bridgeGetArchive(archivePath);
      if (bytes.byteLength !== created.sizeBytes) {
        throw new Error("backup transfer size mismatch");
      }
      await bucket.put(dataKey, bytes);
      // I2: size authority is the daemon's createArchive sizeBytes, never the stream we trust.
      const head = await bucket.head(dataKey);
      if (head === null || head.size !== created.sizeBytes) {
        throw new Error("backup size verification failed");
      }
      // I1 visibility: meta is written last — an object without meta is never discoverable,
      // so every surviving step in front of this put is undone by the catch below.
      const meta: BackupMetaRecord = {
        id,
        dir: options.dir,
        name: null,
        sizeBytes: created.sizeBytes,
        ttl: options.ttl ?? null,
        createdAt: Date.now(),
      };
      await bucket.put(metaKey, JSON.stringify(meta), {
        httpMetadata: { contentType: "application/json" },
      });
      await this.exec(`rm -f ${quoteShellArg(archivePath)}`);
      return { dir: options.dir, id };
    } catch (error) {
      // I1: a failed chain leaves neither a bucket key nor a container archive visible —
      // best-effort cleanup (both key deletes are harmless-idempotent), original error rethrown.
      try {
        await bucket.delete([dataKey, metaKey]);
      } catch {
        // ignored on purpose — the chain failure stays the surface error.
      }
      try {
        await this.exec(`rm -f ${quoteShellArg(archivePath)}`);
      } catch {
        // ignored on purpose.
      }
      throw error;
    }
  }

  // Restore chain (spec §2.3, I2/I3/I4) — byte legs host-mediated per ruling R-P2-36: the
  // stored object is read through the server-side binding and checked against meta.sizeBytes
  // BEFORE the container sees anything, then pushed in through the bridge archive PUT (atomic
  // per file — which retires the curl-era `<id>.download` staging + stat + mv dance that only
  // existed to catch partial downloads). Extraction stays the persistent
  // `unsquashfs -f -d` (I3 — NOT the CF production COW overlay mount, which needs FUSE the
  // self-host image lacks).
  async restoreBackup(backup: {
    dir: string;
    id: string;
    localBucket?: boolean;
  }): Promise<{ dir: string; id: string }> {
    // id gates first: it feeds the object-key layout, so the shape check precedes any bucket hit.
    if (!BACKUP_ID_RE.test(backup.id)) {
      throw new Error("sandbox backup id must be a UUID");
    }
    assertBackupDir(backup.dir);
    const bucket = this.#backupBucket();
    const dataKey = `${BACKUP_STORAGE_PREFIX}/${backup.id}/${BACKUP_ARCHIVE_OBJECT}`;
    const metaKey = `${BACKUP_STORAGE_PREFIX}/${backup.id}/${BACKUP_META_OBJECT}`;
    const metaObject = await bucket.get(metaKey);
    if (metaObject === null) {
      throw new Error(`backup ${backup.id} not found`);
    }
    const meta = JSON.parse(await metaObject.text()) as BackupMetaRecord;
    // I4: TTL is enforced on the restore side (MinIO runs no lifecycle rules — §4.1).
    if (meta.ttl !== null && meta.createdAt + meta.ttl * 1000 < Date.now()) {
      throw new Error(`backup ${backup.id} has expired`);
    }
    // I2 verify-before-transfer: a missing object or a stored size that disagrees with meta
    // fails the same verification leg the curl-era stat gate carried (wording kept for the
    // surface contract), and it fails before any container leg runs — the old tmp-file rm has
    // nothing left to clean because the atomic PUT never lands a partial archive.
    const dataObject = await bucket.get(dataKey);
    if (dataObject === null) {
      throw new Error("backup size verification failed");
    }
    const bytes = new Uint8Array(await dataObject.arrayBuffer());
    if (bytes.byteLength !== meta.sizeBytes) {
      throw new Error("backup size verification failed");
    }
    await this.exec(`mkdir -p ${quoteShellArg(BACKUP_CONTAINER_DIR)}`);
    const archivePath = `${BACKUP_CONTAINER_DIR}/${backup.id}.sqsh`;
    await this.#bridgePutArchive(BACKUP_CONTAINER_DIR, `${backup.id}.sqsh`, bytes);
    // Task 9 review-R1 doctrine applies to the restore mutation legs too: the daemon answers
    // 200 on a non-zero exit, so extraction failure must never report a restored directory.
    const extract = await this.exec(
      `${UNSQUASHFS} ${quoteShellArg(backup.dir)} ${quoteShellArg(archivePath)}`,
    );
    if (extract.exitCode !== 0) {
      throw new Error(`backup restore failed: exit ${extract.exitCode}`);
    }
    await this.exec(`rm -f ${quoteShellArg(archivePath)}`);
    return { dir: backup.dir, id: backup.id };
  }
}

// Non-forwarded RPC guard (spec §2.2-7): every method of the DO forwarding roster this delegate
// does not implement fails fast by name instead of surfacing `undefined is not a function`
// across the RPC boundary. The prototype check at load time skips implemented members, so
// Tasks 9/10 replace a guard with a real method simply by declaring it — no list here to keep
// in sync. Error wording is plan-verbatim.
const implementedHandleMembers = new Set<string>(
  Object.getOwnPropertyNames(DockerSandboxHandle.prototype),
);
for (const method of SANDBOX_RPC_FORWARD_METHODS) {
  if (implementedHandleMembers.has(method)) continue;
  Object.defineProperty(DockerSandboxHandle.prototype, method, {
    configurable: true,
    value(): never {
      throw new Error(
        `sandbox.${method} is not available on the self-host sandbox provider (dropped in v1: tunnels/preview/cloudflared/r2-egress)`,
      );
    },
  });
}
