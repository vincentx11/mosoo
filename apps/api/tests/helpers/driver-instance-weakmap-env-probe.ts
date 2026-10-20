import { mock } from "bun:test";
import assert from "node:assert/strict";

// R-P2-48 reproduction: the runtime constructs Durable Objects with the RAW worker env, so
// before the fix DriverInstance fed `env.DB === undefined` to getAppDatabase and every
// /api/driver/socket request died with "Invalid value used as weak map key" (HTTP 500).
void mock.module("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  },
}));

const { DriverInstance } =
  await import("../../src/modules/runtime/infrastructure/driver-instance/do");
const { createOpaqueBootToken } =
  await import("../../src/modules/runtime/infrastructure/runtime-boot-token");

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

const DRIVER_INSTANCE_ID = "01J00000000000000000000001";

const stored = new Map<string, unknown>();
const fakeState = {
  id: { toString: () => DRIVER_INSTANCE_ID },
  acceptWebSocket() {
    /* not reached: the claim misses before the socket upgrade */
  },
  getWebSockets: () => [],
  storage: {
    async get(key: string) {
      return stored.get(key);
    },
    async put(key: string, value: unknown) {
      stored.set(key, value);
    },
    async delete(key: string) {
      stored.delete(key);
    },
    async deleteAll() {
      stored.clear();
    },
    async setAlarm() {},
    async deleteAlarm() {},
  },
  waitUntil(_promise: Promise<unknown>) {
    /* fire and forget in the probe */
  },
  blockConcurrencyWhile: async (task: () => Promise<unknown>) => {
    await task();
  },
} as unknown as DurableObjectState;

const queryBodies: string[] = [];
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  if (url.endsWith("/v1/query")) {
    queryBodies.push(String(init?.body ?? ""));
    // No row matches the boot-token claim ⇒ the DO answers 401 without a socket upgrade.
    return Response.json({ results: [], meta: { changes: 1 } });
  }
  throw new Error(`weak-map probe: unexpected fetch ${url}`);
}) as typeof globalThis.fetch;

const env = { MOSOO_SELFHOST_CONFIG: config, POSTHOG_API_HOST: "x" } as never;

const instance = new DriverInstance(fakeState, env);
const { encoded: bootToken } = await createOpaqueBootToken();
const response = await instance.fetch(
  new Request(
    `http://driver-instance.internal/api/driver/socket?driverInstanceId=${DRIVER_INSTANCE_ID}&token=${bootToken}`,
  ),
);

assert.equal(response.status, 401, `expected claim-401, got ${await response.text()}`);
const claimBody = queryBodies.find(
  (body) =>
    // drizzle emits lowercase quoted identifiers: update "driver_instance" ...
    body.includes("update") && body.includes("driver_instance"),
);
assert.ok(
  claimBody !== undefined,
  `no driver_instance claim update reached the sidecar: ${JSON.stringify(queryBodies)}`,
);
