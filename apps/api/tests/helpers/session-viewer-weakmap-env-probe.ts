import { mock } from "bun:test";
import assert from "node:assert/strict";

import { parsePlatformId } from "@mosoo/id";
import type { AccountId, ProjectId, SessionId } from "@mosoo/id";

// R-P2-48 extension (task reviewer MAJOR-1): the Session DO used to pass its raw constructor
// env into SessionViewerSocketHub, whose viewer-socket legs read this.#env.DB — under the
// self-host workerd config (no DB binding) that is getAppDatabase(undefined) and the same
// "Invalid value used as weak map key" TypeError on the product Web-UI viewer path.
void mock.module("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  },
}));

const { Session } = await import("../../src/modules/sessions/infrastructure/session/do");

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

const sessionId = parsePlatformId<SessionId>("01J00000000000000000000003");
const attachment = {
  publicOrigin: "http://127.0.0.1:8787",
  projectId: parsePlatformId<ProjectId>("01J00000000000000000000002"),
  sessionId,
  viewer: {
    email: "viewer@example.invalid",
    emailVerified: true,
    id: parsePlatformId<AccountId>("01J00000000000000000000004"),
    imageUrl: null,
    name: "Viewer",
  },
};

const socketCloses: { code: number; reason: string }[] = [];
const viewerSocket = {
  readyState: 1, // WebSocket.OPEN
  deserializeAttachment: () => attachment,
  send(_frame: string) {
    /* not reached: the access check misses on the empty stub result */
  },
  close(code: number, reason: string) {
    socketCloses.push({ code, reason });
  },
};

const stored = new Map<string, unknown>();
const fakeState = {
  id: { toString: () => sessionId },
  acceptWebSocket() {
    /* not reached from syncViewers */
  },
  getWebSockets: (tag?: string) => (tag === "viewer" ? [viewerSocket] : []),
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
} as unknown as DurableObjectState;

const queryBodies: string[] = [];
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  if (url.endsWith("/v1/query")) {
    queryBodies.push(String(init?.body ?? ""));
    // No session row matches the join ⇒ sendViewerSocketStateSync closes the socket 1008.
    return Response.json({ results: [], meta: { changes: 0 } });
  }
  throw new Error(`session viewer probe: unexpected fetch ${url}`);
}) as typeof globalThis.fetch;

const env = { MOSOO_SELFHOST_CONFIG: config, POSTHOG_API_HOST: "x" } as never;

const session = new Session(fakeState, env);
await session.syncViewers(sessionId); // pre-fix: rejects with "Invalid value used as weak map key"

const accessCheck = queryBodies
  .map((body) => JSON.parse(body) as { sql: string })
  .find((req) => req.sql.includes('"session"') && req.sql.includes('"project"'));
assert.ok(
  accessCheck !== undefined,
  `no session/project access-check SELECT reached the sidecar: ${JSON.stringify(queryBodies)}`,
);
assert.deepEqual(socketCloses, [{ code: 1008, reason: "session.viewer.session.inactive" }]);
