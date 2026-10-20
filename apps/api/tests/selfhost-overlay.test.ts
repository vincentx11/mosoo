import { describe, expect, test } from "bun:test";

import {
  withSelfHostAdapters,
  withSelfHostAdaptersForDurableObject,
} from "../src/platform/selfhost/adapters";

const config = {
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
  queue: { deliveryEnabled: false },
  email: { provider: "file", dir: "/tmp/ms/outbox" },
  secrets: {
    betterAuthSecret: "a".repeat(32),
    runtimeActionTokenSecret: "b".repeat(32),
    vaultRootSecret: "c".repeat(32),
  },
};

const baseEnv = { MOSOO_SELFHOST_CONFIG: config, POSTHOG_API_HOST: "x" } as never;
const fakeCtx = { waitUntil: () => {}, passThroughOnException: () => {} } as ExecutionContext;

// Task 11: same config plus the sandbox block — the factory injection key (ruling R-P2-12:
// without this block the overlaid env must stay byte-for-byte the Plan-1 shape).
const sandboxConfig = { ...config, sandbox: { image: "i" } };
const sandboxBaseEnv = { MOSOO_SELFHOST_CONFIG: sandboxConfig, POSTHOG_API_HOST: "x" } as never;

describe("withSelfHostAdapters runtimeSubjectHandleFactory (Task 11)", () => {
  test("sandbox block present ⇒ overlaid env carries working handle factory", async () => {
    // Bucket legs are blocked on purpose: the M4 key-completeness probe distinguishes "unknown
    // bucket for sandbox mount: <name>" (sync, key absent) from "key present ⇒ walked into
    // list()" (this stubbed fetch). No S3 endpoint is ever contacted.
    const fetchReal = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error("overlay test: bucket I/O blocked");
    }) as typeof globalThis.fetch;
    try {
      const env = withSelfHostAdapters(sandboxBaseEnv, fakeCtx) as Record<string, unknown> & {
        runtimeSubjectHandleFactory?: (id: string) => any;
      };
      expect(typeof env.runtimeSubjectHandleFactory).toBe("function");
      const handle = env.runtimeSubjectHandleFactory!("01TESTID");
      expect(typeof handle.exec).toBe("function");
      expect(typeof handle.createBackup).toBe("function");
      expect(handle[Symbol.dispose]).toBeDefined();
      // M4 (task-10 review): the injected buckets record must carry all three binding keys,
      // mirroring overlaidEnv :121-123 (BACKUP_BUCKET and SANDBOX_STATE_BUCKET share the one
      // backupBucket member — same store, disjoint key prefixes).
      for (const bucket of ["FILE_BUCKET", "BACKUP_BUCKET", "SANDBOX_STATE_BUCKET"]) {
        const error = await handle
          .mountBucket(bucket, "/tmp/probe", { localBucket: true, prefix: "" })
          .then(
            () => null,
            (thrown: unknown) => thrown as Error,
          );
        expect(error).toBeInstanceOf(Error);
        expect(error!.message).not.toContain("unknown bucket");
      }
      const control = await handle
        .mountBucket("NOPE_BUCKET", "/tmp/probe", { localBucket: true, prefix: "" })
        .then(
          () => null,
          (thrown: unknown) => thrown as Error,
        );
      expect(control!.message).toContain("unknown bucket for sandbox mount: NOPE_BUCKET");
    } finally {
      globalThis.fetch = fetchReal;
    }
  });
  test("no sandbox block ⇒ factory absent (Plan-1 shape unchanged)", () => {
    const env = withSelfHostAdapters(baseEnv, fakeCtx) as Record<string, unknown>;
    expect("runtimeSubjectHandleFactory" in env).toBe(false);
  });
});

describe("withSelfHostAdapters", () => {
  test("no config ⇒ identical env object (CF lane untouched)", () => {
    const env = { POSTHOG_API_HOST: "x" } as never;
    expect(withSelfHostAdapters(env, fakeCtx)).toBe(env);
  });
  test("D1 client identity is stable across requests (WeakMap drizzle cache)", () => {
    const first = withSelfHostAdapters(baseEnv, fakeCtx);
    const second = withSelfHostAdapters(baseEnv, fakeCtx);
    expect(first.DB).toBe(second.DB);
    expect(second.DB).toBeDefined();
  });
  test("R2 bindings map to their two physical buckets", () => {
    const env = withSelfHostAdapters(baseEnv, fakeCtx);
    expect((env as never as Record<string, { bucketName?: string }>).FILE_BUCKET).toBeDefined();
    expect((env as never as Record<string, unknown>).BACKUP_BUCKET).toBe(
      (env as never as Record<string, unknown>).SANDBOX_STATE_BUCKET,
    );
  });
  test("queue send enqueues without delivering while deliveryEnabled=false", async () => {
    const bodies: string[] = [];
    // Sibling tests capture+restore; this one leaked the stub process-wide, breaking every
    // later file's global fetch (suite-order-dependent failures). Restore like them.
    const fetchReal = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/v1/query")) {
        bodies.push(String(init?.body ?? ""));
        return Response.json({ results: [], meta: { changes: 1 } });
      }
      throw new Error(`unexpected fetch ${url}`);
    }) as typeof globalThis.fetch;
    try {
      const env = withSelfHostAdapters(baseEnv, fakeCtx);
      await (env.API_COMMAND_QUEUE as unknown as { send(body: unknown): Promise<void> }).send({
        commandId: "cmd-1",
      });
      const insertBodies = bodies.filter((body) => body.includes("INSERT INTO queue_delivery"));
      expect(insertBodies).toHaveLength(1); // row written; no delivery claim ran (deliveryEnabled=false)
    } finally {
      globalThis.fetch = fetchReal;
    }
  });
  // Live incident 2026-10-30 (Mac, W3 verification): the tick drives scheduled() with the
  // undefined ctx placeholder; the redrive's queue.send threw
  // `Cannot read properties of undefined (reading 'waitUntil')` — the durable row survived
  // and the tick's own deliverDue delivered it, but the log blamed the enqueue.
  test("queue send with the undefined-ctx placeholder does not throw when deliveryEnabled=true", async () => {
    const liveConfig = { ...config, queue: { deliveryEnabled: true } };
    const liveBaseEnv = { MOSOO_SELFHOST_CONFIG: liveConfig, POSTHOG_API_HOST: "x" } as never;
    const bodies: string[] = [];
    const fetchReal = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/v1/query")) {
        bodies.push(String(init?.body ?? ""));
        return Response.json({ results: [], meta: { changes: 1 } });
      }
      throw new Error(`unexpected fetch ${url}`);
    }) as typeof globalThis.fetch;
    try {
      const env = withSelfHostAdapters(liveBaseEnv, undefined as unknown as ExecutionContext);
      await (env.API_COMMAND_QUEUE as unknown as { send(body: unknown): Promise<void> }).send({
        commandId: "cmd-ctx-1",
      });
      expect(bodies.some((body) => body.includes("INSERT INTO queue_delivery"))).toBe(true);
    } finally {
      globalThis.fetch = fetchReal;
    }
  });
});

// R-P2-48: Durable Objects are constructed by the runtime with the RAW worker env, so the
// entry-point overlay never reaches DO code. withSelfHostAdaptersForDurableObject re-runs the
// overlay from the DO constructor, synthesizing an ExecutionContext from the DO state.
describe("withSelfHostAdaptersForDurableObject (R-P2-48)", () => {
  test("DO state env ⇒ DB overlaid (absent on raw env) and queue waitUntil forwards to state", async () => {
    // deliveryEnabled=true so queue send() routes ctx.waitUntil through the synthesized
    // ExecutionContext and we can observe the forwarding to the fake DO state.
    const doConfig = { ...sandboxConfig, queue: { deliveryEnabled: true } };
    const doBaseEnv = { MOSOO_SELFHOST_CONFIG: doConfig, POSTHOG_API_HOST: "x" } as never;
    const waitUntilTasks: Promise<unknown>[] = [];
    const fakeState = {
      waitUntil: (promise: Promise<unknown>) => {
        waitUntilTasks.push(promise);
      },
    };
    const fetchReal = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/v1/query")) {
        return Response.json({ results: [], meta: { changes: 1 } });
      }
      throw new Error(`overlay DO test: unexpected fetch ${url}`);
    }) as typeof globalThis.fetch;
    try {
      expect((doBaseEnv as unknown as Record<string, unknown>).DB).toBeUndefined();
      const env = withSelfHostAdaptersForDurableObject(fakeState, doBaseEnv);
      expect(typeof env.DB).toBe("object");
      expect(env.DB).toBeDefined();
      await (env.API_COMMAND_QUEUE as unknown as { send(body: unknown): Promise<void> }).send({
        commandId: "do-cmd-1",
      });
      expect(waitUntilTasks).toHaveLength(1);
      await Promise.all(waitUntilTasks); // empty claim results ⇒ delivery settles without S3 legs
    } finally {
      globalThis.fetch = fetchReal;
    }
  });
  test("no MOSOO_SELFHOST_CONFIG ⇒ identical env object (CF DO lane untouched)", () => {
    const state = { waitUntil: (_promise: Promise<unknown>) => {} };
    const env = { POSTHOG_API_HOST: "x" } as never;
    expect(withSelfHostAdaptersForDurableObject(state, env)).toBe(env);
  });
});
