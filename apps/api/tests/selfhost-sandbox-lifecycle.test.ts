import { describe, expect, test, beforeAll, afterAll, beforeEach } from "bun:test";

import { parseSelfHostConfig, type SelfHostConfig } from "@mosoo/selfhost/config";

import {
  BridgeRequestError,
  createBridgeClient,
} from "../src/platform/selfhost/sandbox/bridge-client";
import { DockerSandboxHandle } from "../src/platform/selfhost/sandbox/handle";

// Task 8 lifecycle surface. cfg construction follows the Task 7 fixture family
// (selfhost-sandbox-handle.test.ts) but bakes both fake-server ports into cfg.sandbox
// (lifecycleBridge + daemonPort), so the production bridge-inspect resolveSessionIp path is
// what the lifecycle tests exercise — no test-only injections here.

const INTERNAL_TOKEN = "0123456789abcdef0123";
const SANDBOX_ID = "01SANDBOX";

const rawBase = {
  stateDir: "/tmp/ms",
  internalToken: INTERNAL_TOKEN,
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
  secrets: {
    betterAuthSecret: "a".repeat(32),
    runtimeActionTokenSecret: "b".repeat(32),
    vaultRootSecret: "c".repeat(32),
  },
};

// Fake bridge mirrors the Task 5 route semantics (apps/selfhost/src/sandbox/lifecycle-bridge.ts):
// POST /sandbox → 201 {containerId, sessionIp}; GET /sandbox/:id → {exists:false} 200 when absent;
// DELETE /sandbox/:id idempotent 200; every non-/health route guards x-mosoo-selfhost-token (R-P2-6).
const bridgeState = {
  exists: false,
  running: true,
  deleteStatus: 200,
};

const daemonState = {
  alive: true,
  version: "0.12.9",
  killAllStatus: 404,
};

const bridgeCalls: string[] = [];
const daemonCalls: string[] = [];
// Review R1 (Important-1): the stop-route pin asserts the token header rode the request too,
// so the fake records the header value per call ("" marks absent).
const bridgeTokens: string[] = [];

beforeEach(() => {
  bridgeCalls.length = 0;
  bridgeTokens.length = 0;
  daemonCalls.length = 0;
  bridgeState.exists = false;
  bridgeState.running = true;
  bridgeState.deleteStatus = 200;
  daemonState.alive = true;
  daemonState.version = "0.12.9";
  daemonState.killAllStatus = 404;
});

function fakeBridgeHandler(): Bun.ServerHandler {
  return async (req) => {
    const path = new URL(req.url).pathname;
    bridgeCalls.push(`${req.method} ${path}`);
    bridgeTokens.push(req.headers.get("x-mosoo-selfhost-token") ?? "");
    if (req.headers.get("x-mosoo-selfhost-token") !== INTERNAL_TOKEN) {
      return Response.json({ error: "unauthorized" }, { status: 401 });
    }
    if (path === "/sandbox" && req.method === "POST") {
      const body = (await req.json().catch(() => null)) as { sandboxId?: unknown } | null;
      if (typeof body?.sandboxId !== "string" || body.sandboxId === "") {
        return Response.json({ error: "sandboxId is required" }, { status: 400 });
      }
      bridgeState.exists = true;
      bridgeState.running = true;
      return Response.json({ containerId: "c-001", sessionIp: "127.0.0.1" }, { status: 201 });
    }
    const idMatch = /^\/sandbox\/([^/]+)$/.exec(path);
    if (idMatch !== null) {
      if (req.method === "GET") {
        return bridgeState.exists
          ? Response.json({
              exists: true,
              running: bridgeState.running,
              state: bridgeState.running ? "running" : "exited",
              containerId: "c-001",
              sessionIp: "127.0.0.1",
              controlIp: "10.99.0.1",
            })
          : Response.json({ exists: false });
      }
      if (req.method === "DELETE") {
        if (bridgeState.deleteStatus === 404) {
          return Response.json({ error: "gone" }, { status: 404 });
        }
        const removed = bridgeState.exists;
        bridgeState.exists = false;
        bridgeState.running = false;
        return Response.json({ removed });
      }
    }
    const stopMatch = /^\/sandbox\/([^/]+)\/stop$/.exec(path);
    if (stopMatch !== null && req.method === "POST") {
      bridgeState.running = false;
      return Response.json({ stopped: true });
    }
    return Response.json({ error: "not found" }, { status: 404 });
  };
}

// Fake daemon answers only the lifecycle legs: /api/ping, /api/version and DELETE
// /api/process/kill-all (default 404 — exercises the destroy best-effort swallow).
function fakeDaemonHandler(): Bun.ServerHandler {
  return async (req) => {
    const path = new URL(req.url).pathname;
    daemonCalls.push(path);
    if (path === "/api/ping") {
      return daemonState.alive
        ? Response.json({ status: "ok" })
        : new Response("daemon down", { status: 500 });
    }
    if (path === "/api/version") {
      return Response.json({ version: daemonState.version });
    }
    if (path === "/api/process/kill-all" && req.method === "DELETE") {
      return daemonState.killAllStatus === 200
        ? Response.json({})
        : new Response("no such route", { status: 404 });
    }
    return new Response("nope", { status: 404 });
  };
}

let bridgeServer: ReturnType<typeof Bun.serve>;
let daemonServer: ReturnType<typeof Bun.serve>;
beforeAll(() => {
  bridgeServer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: fakeBridgeHandler() });
  daemonServer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: fakeDaemonHandler() });
});
afterAll(() => {
  bridgeServer?.stop();
  daemonServer?.stop();
});

function makeHandle(overrides: { readyTimeoutMs?: number } = {}): DockerSandboxHandle {
  const sandbox = {
    image: "i",
    lifecycleBridge: { host: "127.0.0.1", port: bridgeServer.port },
    transport: "direct",
    expectedDaemonVersion: "0.12.9",
    daemonPort: daemonServer.port,
    ...(overrides.readyTimeoutMs === undefined ? {} : { readyTimeoutMs: overrides.readyTimeoutMs }),
  };
  const cfg = parseSelfHostConfig(JSON.stringify({ ...rawBase, sandbox })) as SelfHostConfig;
  return new DockerSandboxHandle({ sandboxId: SANDBOX_ID, cfg });
}

// Inlined verbatim from apps/api/src/platform/cloudflare/sandbox-startup.ts:13-21 —
// canRetryContainerStartup is not exported there. Do NOT alter the substrings
// `no container instance` / `container did not start`: the production startup-retry
// vocabulary is exactly what the self-host errors must keep passing.
function canRetryContainerStartup(error: unknown): boolean {
  if (error === undefined) return true;
  if (!(error instanceof Error)) return false;
  return /internal error|network connection lost|container suddenly disconnected|no container instance|container did not start|container request aborted|cancellation signal|timed out/i.test(
    error.message,
  );
}

async function rejection(promise: Promise<unknown>): Promise<Error> {
  const error = await promise.then(
    () => null,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(Error);
  return error as Error;
}

describe("DockerSandboxHandle lifecycle", () => {
  test("ensureContainerReady creates via bridge then pins daemon version", async () => {
    const h = makeHandle();
    await h.ensureContainerReady({ allowRecovery: false });
    expect(bridgeCalls).toContain("POST /sandbox");
    expect(daemonCalls).toContain("/api/ping");
    expect(daemonCalls).toContain("/api/version");
  });

  test("daemon version mismatch throws with startup-retry vocabulary", async () => {
    daemonState.version = "0.11.0";
    const h = makeHandle();
    const error = await rejection(h.ensureContainerReady({ allowRecovery: false }));
    expect(error.message).toBe("container did not start: sandbox daemon version 0.11.0 != 0.12.9");
    expect(canRetryContainerStartup(error)).toBe(true);
  });

  test("ping never ok within readyTimeoutMs throws startup-vocabulary error", async () => {
    daemonState.alive = false;
    const h = makeHandle({ readyTimeoutMs: 400 });
    const error = await rejection(h.ensureContainerReady({ allowRecovery: false }));
    expect(error.message).toBe(
      "container did not start: sandbox 01SANDBOX daemon unreachable within 400ms",
    );
    expect(canRetryContainerStartup(error)).toBe(true);
  });

  test("ensureContainerReady recovers a stopped container when allowRecovery", async () => {
    bridgeState.exists = true;
    bridgeState.running = false;
    const h = makeHandle();
    await h.ensureContainerReady({ allowRecovery: true });
    expect(bridgeCalls).toContain("POST /sandbox");
    expect(daemonCalls).toContain("/api/ping");
  });

  test("stopped container without recovery throws no-container-instance vocabulary", async () => {
    bridgeState.exists = true;
    bridgeState.running = false;
    const h = makeHandle();
    const error = await rejection(h.ensureContainerReady({ allowRecovery: false }));
    expect(error.message).toBe("no container instance for sandbox 01SANDBOX");
    expect(canRetryContainerStartup(error)).toBe(true);
    expect(daemonCalls).toEqual([]);
  });

  test("destroy is idempotent: remove twice ok; bridge 404 swallowed", async () => {
    const h = makeHandle();
    await h.ensureContainerReady({ allowRecovery: false });
    bridgeCalls.length = 0;
    await h.destroy();
    await h.destroy();
    expect(bridgeCalls.filter((c) => c.startsWith("DELETE"))).toHaveLength(2);
    // Fake daemon answers kill-all with 404 by default — the best-effort leg swallows it.
    expect(daemonCalls).toContain("/api/process/kill-all");
    // Bridge 404 on DELETE means "already gone" — swallowed by status, never by text (R-P2-21).
    bridgeState.deleteStatus = 404;
    await h.destroy();
    // A handle that never saw a container: kill-all cannot resolve a session IP and the
    // best-effort swallow still lets the authoritative bridge.remove run.
    const bare = makeHandle();
    await bare.destroy();
  });

  test("configureNetworkConstraints: full ok, limited throws explicit self-host guard", async () => {
    const h = makeHandle();
    await h.configureNetworkConstraints({ allowedHosts: [], networkPolicy: "full" });
    await expect(
      h.configureNetworkConstraints({ allowedHosts: ["a.com"], networkPolicy: "limited" }),
    ).rejects.toThrow(/self-host v1 supports networkPolicy=full only/);
  });

  test("setKeepAlive records the flag without daemon or bridge effect", async () => {
    const h = makeHandle();
    await h.setKeepAlive(true);
    await h.setKeepAlive(false);
    expect(daemonCalls).toEqual([]);
    expect(bridgeCalls).toEqual([]);
  });

  test("[Symbol.dispose]() does NOT destroy the container", async () => {
    const h = makeHandle();
    await h.ensureContainerReady({ allowRecovery: false });
    bridgeCalls.length = 0;
    h[Symbol.dispose]();
    expect(bridgeCalls.some((c) => c.startsWith("DELETE"))).toBe(false);
    expect(bridgeCalls).toEqual([]);
  });

  test("non-forwarded RPC methods fail fast naming the method (spec §2.2-7)", async () => {
    const h = makeHandle();
    const anyHandle = h as any;
    expect(() => anyHandle.exposePort("8080")).toThrow(
      /exposePort.*not available on the self-host sandbox provider/i,
    );
    expect(() => anyHandle.runCode("x")).toThrow(
      "sandbox.runCode is not available on the self-host sandbox provider (dropped in v1: tunnels/preview/cloudflared/r2-egress)",
    );
    // Implemented roster members must NOT be shadowed by the guard loop — the destroy and
    // mountBucket tests below pin their real best-effort/materialization behavior.
  });

  test("mountBucket/unmountBucket are the Task 9 real methods, not the pre-Task 9 stubs", async () => {
    const h = makeHandle();
    // This handle has no buckets injected, so the materializer fails on the unknown-binding
    // guard — the old "not implemented" stub wording must never resurface (checkpoint/DO
    // consumers key on the real errors).
    const error = await rejection(h.mountBucket("b", "/mnt", { prefix: "p", localBucket: true }));
    expect(error.message).toBe("unknown bucket for sandbox mount: b");
  });
});

// Review R1 (Important-1): createBridgeClient.stop must hit POST /sandbox/:id/stop — the route
// the Task 5 bridge actually serves. Called on the client directly (no handle) against the same
// token-guarded fake, so a wrong path means the fake's 404 tail ⇒ BridgeRequestError, red.
describe("BridgeClient stop routing", () => {
  function makeBridgeClient(): ReturnType<typeof createBridgeClient> {
    const cfg = parseSelfHostConfig(
      JSON.stringify({
        ...rawBase,
        sandbox: {
          image: "i",
          lifecycleBridge: { host: "127.0.0.1", port: bridgeServer.port },
        },
      }),
    ) as SelfHostConfig;
    return createBridgeClient(cfg);
  }

  test("stop posts /sandbox/:id/stop with the token header and resolves on {stopped:true}", async () => {
    await makeBridgeClient().stop(SANDBOX_ID);
    expect(bridgeCalls).toEqual([`POST /sandbox/${SANDBOX_ID}/stop`]);
    expect(bridgeTokens).toEqual([INTERNAL_TOKEN]); // passed the R-P2-6 guard, not a 401 leg
    // The stop route's side effect ran — proves the real route answered, not the notFound tail.
    expect(bridgeState.running).toBe(false);
  });
});

// R-P2-49(3): RUN-4's turn-2 500 was unreproducible because BridgeRequestError captured the
// engine body in .bodyText but the worker-side logs carry only .message — the engine's text
// never crossed the provider boundary. The message now appends a 200-char body preview.
describe("BridgeRequestError body preview (R-P2-49(3))", () => {
  function previewClient(handler: typeof fetch): ReturnType<typeof createBridgeClient> {
    const cfg = parseSelfHostConfig(
      JSON.stringify({
        ...rawBase,
        sandbox: { image: "i", lifecycleBridge: { host: "127.0.0.1", port: 8799 } },
      }),
    ) as SelfHostConfig;
    return createBridgeClient(cfg, handler);
  }

  test("non-empty error body ⇒ message appends the 200-char preview; fields unchanged", async () => {
    const engineError = `docker create mosoo-sandbox-01A failed: HTTP 409 Conflict: ${"lag ".repeat(80)}`;
    const bodyText = JSON.stringify({ error: engineError });
    const client = previewClient(
      (async () => new Response(bodyText, { status: 500 })) as typeof fetch,
    );
    const error = await client.ensure("sb").catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(BridgeRequestError);
    const bridgeError = error as BridgeRequestError;
    expect(bridgeError.status).toBe(500); // consumers branch on .status (handle.ts:585)
    expect(bridgeError.path).toBe("/sandbox");
    expect(bridgeError.bodyText).toBe(bodyText);
    expect(bridgeError.message).toBe(
      `bridge POST /sandbox failed with status 500: ${bodyText.slice(0, 200)}`,
    );
    expect(bridgeError.message.length).toBeLessThanOrEqual(
      "bridge POST /sandbox failed with status 500: ".length + 200,
    );
  });

  test("empty error body ⇒ message keeps the pre-R-P2-49 shape", async () => {
    const client = previewClient((async () => new Response(null, { status: 503 })) as typeof fetch);
    const error = await client.inspect("sb").catch((thrown: unknown) => thrown);
    const bridgeError = error as BridgeRequestError;
    expect(bridgeError).toBeInstanceOf(BridgeRequestError);
    expect(bridgeError.bodyText).toBe("");
    expect(bridgeError.message).toBe("bridge GET /sandbox/sb failed with status 503");
  });
});
