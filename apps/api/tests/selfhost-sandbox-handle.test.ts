import { describe, expect, test, beforeAll, afterAll } from "bun:test";

import { parseSelfHostConfig, type SelfHostConfig } from "@mosoo/selfhost/config";

import {
  createDaemonClient,
  DaemonRequestError,
} from "../src/platform/selfhost/sandbox/daemon-client";
import { DockerSandboxHandle } from "../src/platform/selfhost/sandbox/handle";

// cfg raw follows the Task 6 fixture family (apps/selfhost/tests/sandbox-squid.test.ts) with
// the Plan-2 sandbox block per the brief note: transport "direct" + a lifecycleBridge origin
// reserved for the fake bridge. exec-proxy transport itself is Task 15 live first-validation;
// per controller instruction the unit tests pin `direct` against the Bun.serve fake daemon.
const raw = {
  stateDir: "/tmp/ms",
  internalToken: "0123456789abcdef0123",
  api: { host: "127.0.0.1", port: 8787, publicOrigin: "http://127.0.0.1:8787" },
  sidecar: { host: "127.0.0.1", port: 8790 },
  emailBridge: { host: "127.0.0.1", port: 8791 },
  objectStorage: {
    endpoint: "http://127.0.0.1:9000",
    region: "us-east-1",
    accessKeyId: "ak",
    secretAccessKey: "sk",
    buckets: { file: "mosoo-file", backup: "mosoo-sandbox-state" },
  },
  queue: {},
  email: { provider: "file", dir: "/tmp/ms/outbox" },
  sandbox: {
    image: "i",
    lifecycleBridge: { host: "127.0.0.1", port: 8799 },
    transport: "direct",
  },
  secrets: {
    betterAuthSecret: "a".repeat(32),
    runtimeActionTokenSecret: "b".repeat(32),
    vaultRootSecret: "c".repeat(32),
  },
};

// `let`, not `const`: beforeAll re-parses this with the bridge fake's real (ephemeral) port —
// a fixed 8799 collides with whatever the full-suite neighbor holds (W3/L3 review).
let cfg = parseSelfHostConfig(JSON.stringify(raw)) as SelfHostConfig;
const daemonState: {
  lastBody: any;
  lastPath: string;
  streamExit: number;
  missingProcess: boolean;
  foreignProcessView: boolean;
  missingSessionId: boolean;
  sessionDuplicate: boolean;
  sessionCreate500: boolean;
} = {
  lastBody: null,
  lastPath: "",
  streamExit: 7,
  missingProcess: false,
  foreignProcessView: false,
  missingSessionId: false,
  sessionDuplicate: false,
  sessionCreate500: false,
};

// The fake is a MIRROR of the REAL daemon (Task 14 live probes against docker-sandbox 0.12.9,
// task-14-f2 brief findings 1-7): process ids ride `processId`/nested `process`, session ids
// ride `data.id`, logs come back in a JSON envelope, the stream is SSE `data:` frames, and
// mkdir takes a TOP-LEVEL `recursive` flag. Do not reshape any of this without a live probe.
function fakeDaemonHandler(): Bun.ServerHandler {
  const timestamp = () => new Date().toISOString();
  // Probe body 1 (task-14-f3 live battery on daemon 0.12.9): the REAL PROCESS_NOT_FOUND 404
  // envelope, key-for-key — getStatus' 404⇒"error" catch stays pinned against this exact
  // shape, not a fabricated body. The only genuine live 404 is this never-existed-id case;
  // completed records NEVER 404 (R-P2-37, contract case process-record-persistence).
  const notFoundEnvelope = (id: string) => ({
    code: "PROCESS_NOT_FOUND",
    message: `Process ${id} not found`,
    context: { processId: id },
    httpStatus: 404,
    timestamp: timestamp(),
    suggestion: "Verify the process id",
  });
  return async (req) => {
    const path = new URL(req.url).pathname;
    daemonState.lastPath = path;
    const body = req.method === "POST" ? await req.json().catch(() => null) : null;
    daemonState.lastBody = body;
    // W3/L3 lazy-start legs (mirror of the real docker-sandbox 0.12.9 daemon).
    if (path === "/api/ping") return Response.json({});
    if (path === "/api/version") return Response.json({ version: "0.12.9" });
    if (path === "/api/execute")
      return Response.json({ exitCode: 3, stdout: "out", stderr: "err" });
    if (path === "/api/read")
      return Response.json({ content: body?.encoding === "base64" ? "aGk=" : "hi" });
    if (path === "/api/write") return Response.json({});
    if (path === "/api/mkdir")
      return Response.json({
        success: true,
        path: body?.path,
        recursive: body?.recursive === true,
        timestamp: timestamp(),
      });
    if (path === "/api/process/start")
      return Response.json({
        success: true,
        processId: "proc_p1",
        pid: 4242,
        command: body?.command ?? "",
        timestamp: timestamp(),
      });
    if (path === "/api/process/proc_p1" && req.method === "GET") {
      if (daemonState.missingProcess)
        return Response.json(notFoundEnvelope("proc_p1"), { status: 404 });
      if (daemonState.foreignProcessView)
        return Response.json({ success: true, timestamp: timestamp() });
      return Response.json({
        success: true,
        process: {
          id: "proc_p1",
          pid: 4242,
          command: "agent-driver",
          status: "exited",
          exitCode: daemonState.streamExit,
        },
        timestamp: timestamp(),
      });
    }
    if (path === "/api/process/proc_p1" && req.method === "DELETE")
      return Response.json({ success: true, processId: "proc_p1", timestamp: timestamp() });
    if (path === "/api/process/proc_p1/logs")
      return Response.json({
        success: true,
        processId: "proc_p1",
        stdout: "logline\n",
        stderr: "",
        timestamp: timestamp(),
      });
    if (path === "/api/process/proc_p1/stream") {
      return new Response(
        `data: {"type":"process_info","processId":"proc_p1","pid":4242}\n\n` +
          `data: {"type":"stdout","data":"streamed\\n"}\n\n` +
          `data: {"type":"exit","processId":"proc_p1","exitCode":${daemonState.streamExit}}\n\n`,
      );
    }
    if (path === "/api/session/create") {
      if (daemonState.missingSessionId)
        return Response.json({ success: true, data: {}, timestamp: timestamp() });
      // R-P2-50 controller live probe (PoC Mac 2026-10-20, ground truth): duplicate create is
      // HTTP 409 with the SESSION_ALREADY_EXISTS envelope — the 409 STATUS proves the daemon
      // genuinely holds the session, which is what the handle-side adoption leg keys on.
      if (daemonState.sessionDuplicate)
        return Response.json(
          {
            code: "SESSION_ALREADY_EXISTS",
            message: `Session '${body?.id ?? "s1"}' already exists`,
            httpStatus: 409,
            timestamp: timestamp(),
          },
          { status: 409 },
        );
      if (daemonState.sessionCreate500)
        return Response.json(
          {
            code: "INTERNAL_ERROR",
            message: "session create exploded",
            httpStatus: 500,
            timestamp: timestamp(),
          },
          { status: 500 },
        );
      return Response.json({
        success: true,
        data: { id: body?.id ?? "s1", options: { cwd: body?.cwd ?? "", env: body?.env ?? {} } },
        timestamp: timestamp(),
      });
    }
    if (path === "/api/session/delete")
      return Response.json({ success: true, sessionId: body?.sessionId, timestamp: timestamp() });
    // Probe body 1 verbatim: a GET for an id that never existed ⇒ PROCESS_NOT_FOUND 404.
    // (Single-segment only — proc_p1, its logs and its stream legs are matched above.)
    const unknownProcessId = /^\/api\/process\/([^/]+)$/.exec(path)?.[1];
    if (unknownProcessId !== undefined && req.method === "GET")
      return Response.json(notFoundEnvelope(unknownProcessId), { status: 404 });
    return new Response("nope", { status: 500 });
  };
}

let server: ReturnType<typeof Bun.serve>;
// The lifecycleBridge fake: the W3/L3 lazy-start guard runs bridge-inspect before the
// first daemon call, so the fake answers the inspect leg as "already running" — matching
// the DO-seam steady state. Bound on an ephemeral port and re-parsed into `cfg` in
// beforeAll (see the cfg note above).
const bridgeState = { inspectCalls: 0, removeCalls: 0 };
let bridgeServer: ReturnType<typeof Bun.serve>;
beforeAll(async () => {
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: fakeDaemonHandler() });
  bridgeServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (req) => {
      const path = new URL(req.url).pathname;
      const single = /^\/sandbox\/([^/]+)$/.exec(path);
      if (single !== null && req.method === "GET") {
        bridgeState.inspectCalls += 1;
        return Response.json({
          exists: true,
          running: true,
          state: "running",
          sessionIp: "127.0.0.1",
        });
      }
      if (single !== null && req.method === "POST") {
        return Response.json({ containerId: "fake-container", sessionIp: "127.0.0.1" });
      }
      if (single !== null && req.method === "DELETE") {
        bridgeState.removeCalls += 1;
        return Response.json({ removed: true });
      }
      return new Response("bridge-nope", { status: 500 });
    },
  });
  cfg = parseSelfHostConfig(
    JSON.stringify({
      ...raw,
      sandbox: {
        ...raw.sandbox,
        lifecycleBridge: { host: "127.0.0.1", port: bridgeServer.port },
      },
    }),
  ) as SelfHostConfig;
});
afterAll(() => {
  server?.stop();
  bridgeServer?.stop();
});

function makeHandle(): DockerSandboxHandle {
  return new DockerSandboxHandle({
    sandboxId: "01SANDBOX",
    cfg,
    // direct transport + fake daemon on loopback：
    resolveSessionIp: async () => "127.0.0.1",
    daemonPortOverride: server.port,
  });
}

describe("DockerSandboxHandle execution surface", () => {
  test("exec posts {command,timeoutMs} and maps success=exitCode===0", async () => {
    const r = await makeHandle().exec("echo hi", { timeout: 5000 });
    expect(daemonState.lastPath).toBe("/api/execute");
    expect(daemonState.lastBody).toEqual({ command: "echo hi", timeoutMs: 5000 });
    expect(r).toEqual({ exitCode: 3, stdout: "out", stderr: "err", success: false });
  });
  test("readFile base64 passthrough shape", async () => {
    const r = await makeHandle().readFile("/f", { encoding: "base64" });
    expect(r).toEqual({ content: "aGk=", encoding: "base64" });
  });
  test("writeFile/mkdir bodies per contract", async () => {
    await makeHandle().writeFile("/a/b.txt", "hi", { encoding: "utf8" });
    expect(daemonState.lastPath).toBe("/api/write");
    expect(daemonState.lastBody).toEqual({ path: "/a/b.txt", content: "hi", encoding: "utf8" });
    await makeHandle().mkdir("/d", { recursive: true });
    expect(daemonState.lastBody).toEqual({ path: "/d", recursive: true });
  });
  test("startProcess handle: getStatus('error' when 404)/getLogs/kill/waitForExit", async () => {
    const p = await makeHandle().startProcess("agent-driver", {
      autoCleanup: true,
      cwd: "/workspace",
    });
    // Real daemon shape (finding 3): the id rides top-level `processId`, not `id`.
    expect(p.id).toBe("proc_p1");
    expect(p.pid).toBe(4242);
    daemonState.missingProcess = true;
    expect(await p.getStatus()).toBe("error");
    daemonState.missingProcess = false;
    // Finding 4: the live status is the nested `process.status`, not a top-level field.
    expect(await p.getStatus()).toBe("exited");
    // House rule (brief d): a 200 with a foreign/missing shape is "error", not a crash.
    daemonState.foreignProcessView = true;
    expect(await p.getStatus()).toBe("error");
    daemonState.foreignProcessView = false;
    // Finding 6: logs arrive in a JSON envelope; getLogs returns the `stdout` string.
    expect(await p.getLogs()).toContain("logline");
    // Finding 7: every stream line is SSE-prefixed `data: `; waitForExit still resolves.
    const exit = await p.waitForExit();
    expect(exit.exitCode).toBe(7);
    await p.kill();
    expect(daemonState.lastPath).toBe("/api/process/proc_p1");
  });
  test("sessions: create returns bound view; getSession mirror; delete clears mirror", async () => {
    const h = makeHandle();
    // Real daemon shape (finding 2): the session id is at `data.id`, delete echoes `sessionId`.
    const s = await h.createSession({ cwd: "/workspace", env: { A: "1" } });
    expect(s.id).toBe("s1");
    expect((await h.getSession("s1"))?.id).toBe("s1");
    expect(await h.getSession("nope")).toBeUndefined();
    const res = await h.deleteSession("s1");
    expect(res).toEqual({ sessionId: "s1", success: true, timestamp: res.timestamp });
    expect(daemonState.lastBody).toEqual({ sessionId: "s1" });
    expect(await h.getSession("s1")).toBeUndefined();
  });
  test("createSession fails closed when daemon response lacks data.id", async () => {
    const h = makeHandle();
    daemonState.missingSessionId = true;
    try {
      // Brief (b): never store an undefined-id mirror — the throw is the fail-closed leg.
      await expect(h.createSession({ cwd: "/workspace" })).rejects.toThrow(
        "daemon session/create response missing data.id",
      );
      expect(await h.getSession("s1")).toBeUndefined();
    } finally {
      daemonState.missingSessionId = false;
    }
  });
  // R-P2-50 adoption leg: the mirror is per-handle and handles are per-request, so a warm
  // daemon session presents as a fresh 409 on create. The probe fact is that a 409 MEANS the
  // daemon genuinely has the session — the handle registers the mirror and returns the view
  // instead of rethrowing; the product layer never fabricates a view from a mirror miss.
  test("R-P2-50 duplicate create (daemon 409 SESSION_ALREADY_EXISTS) is ADOPTED: view + mirror", async () => {
    const h = makeHandle();
    daemonState.sessionDuplicate = true;
    try {
      const s = await h.createSession({ id: "s1", cwd: "/workspace", env: { A: "1" } });
      expect(s.id).toBe("s1");
      expect((await h.getSession("s1"))?.id).toBe("s1");
    } finally {
      daemonState.sessionDuplicate = false;
    }
    const fresh = makeHandle();
    expect(await fresh.getSession("s1")).toBeUndefined(); // mirror is per-handle, honest miss
  });
  test("R-P2-50 non-409 session-create failure (500) still propagates with the status", async () => {
    const h = makeHandle();
    daemonState.sessionCreate500 = true;
    try {
      const error = await h.createSession({ id: "s1", cwd: "/workspace" }).then(
        () => null,
        (thrown: unknown) => thrown,
      );
      expect(error).toBeInstanceOf(DaemonRequestError);
      expect((error as DaemonRequestError).status).toBe(500);
      expect(await h.getSession("s1")).toBeUndefined(); // failed create registers nothing
    } finally {
      daemonState.sessionCreate500 = false;
    }
  });
  test("session view exec carries sessionId", async () => {
    const s = await makeHandle().createSession({ id: "s9" });
    await s.exec("ls");
    expect(daemonState.lastBody).toEqual({ command: "ls", sessionId: "s9" });
  });
  test("daemon non-2xx surfaces DaemonRequestError with path+status", async () => {
    const h = new DockerSandboxHandle({
      sandboxId: "x",
      cfg,
      resolveSessionIp: async () => "127.0.0.1",
      daemonPortOverride: server.port,
    });
    await expect(h.exec("cd /nope", {})).resolves.toBeDefined(); // /api/execute 200 even exit 3
    // Controller correction (binding): the plan line `h["#daemon"].raw(...)` is illegal syntax —
    // an ES #-private field is unreachable through any cast. Pinned assertion target unchanged:
    // raw("GET","/api/unmapped") rejects with DaemonRequestError, .status===500,
    // .path==="/api/unmapped" — reached via createDaemonClient with the daemon port pinned
    // into cfg (production signature; the port override is the test's only addition).
    const directCfg = parseSelfHostConfig(
      JSON.stringify({ ...raw, sandbox: { ...raw.sandbox, daemonPort: server.port } }),
    ) as SelfHostConfig;
    const daemon = createDaemonClient({
      cfg: directCfg,
      sandboxId: "x",
      resolveSessionIp: async () => "127.0.0.1",
    });
    const error = await daemon.raw("GET", "/api/unmapped").then(
      () => null,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(DaemonRequestError);
    expect((error as DaemonRequestError).status).toBe(500);
    expect((error as DaemonRequestError).path).toBe("/api/unmapped");
  });
  test("W3/L3 lazy start: first daemon call ensures once; explicit ensure satisfies the guard; destroy re-arms it", async () => {
    const h = makeHandle();
    bridgeState.inspectCalls = 0;
    await h.exec("one");
    await h.exec("two");
    expect(bridgeState.inspectCalls).toBe(1); // memoized across calls on the same handle

    // DO-seam pattern: an explicit ensureContainerReady marks the container started,
    // so the following exec adds no inspect leg.
    const h2 = makeHandle();
    bridgeState.inspectCalls = 0;
    await h2.ensureContainerReady({ allowRecovery: true });
    await h2.exec("three");
    expect(bridgeState.inspectCalls).toBe(1);

    // After destroy the next use boots again (CF auto-start parity).
    await h2.destroy();
    await h2.exec("four");
    expect(bridgeState.inspectCalls).toBe(2);
  });
});
