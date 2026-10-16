import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseSelfHostConfig } from "../src/config";
import { startEmailBridge } from "../src/email/bridge";

const stateDir = mkdtempSync(join(tmpdir(), "mosoo-email-bridge-"));
const outboxDir = join(stateDir, "outbox");

const fileConfig = parseSelfHostConfig({
  stateDir,
  internalToken: "0123456789abcdef0123",
  api: { host: "127.0.0.1", port: 8787, publicOrigin: "http://127.0.0.1:8787" },
  sidecar: { host: "127.0.0.1", port: 0 },
  emailBridge: { host: "127.0.0.1", port: 0 },
  objectStorage: {
    endpoint: "http://127.0.0.1:9000",
    region: "us-east-1",
    accessKeyId: "ak",
    secretAccessKey: "sk",
    buckets: { file: "mosoo-file", backup: "mosoo-sandbox-state" },
  },
  queue: {},
  email: { provider: "file", dir: outboxDir },
  secrets: {
    betterAuthSecret: "a".repeat(32),
    runtimeActionTokenSecret: "b".repeat(32),
    vaultRootSecret: "c".repeat(32),
  },
})!;

describe("email bridge", () => {
  let server: ReturnType<typeof startEmailBridge>;
  let url: string;

  beforeAll(() => {
    server = startEmailBridge(fileConfig);
    url = `http://127.0.0.1:${server.port}`;
  });

  afterAll(async () => {
    await server.stop(true);
    if (existsSync(outboxDir)) rmSync(outboxDir, { recursive: true, force: true });
  });

  test("GET /health returns provider name without token", async () => {
    const response = await fetch(`${url}/health`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { provider: string };
    expect(body.provider).toBe("file");
  });

  test("POST /email rejects missing token with 401", async () => {
    const response = await fetch(`${url}/email`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        from: "mosoo@selfhost.local",
        to: "user@example.com",
        subject: "Test",
        text: "Hello",
      }),
    });
    expect(response.status).toBe(401);
    const body = (await response.json()) as { error: string };
    expect(body.error).toBe("unauthorized");
  });

  test("POST /email rejects wrong token with 401", async () => {
    const response = await fetch(`${url}/email`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-mosoo-selfhost-token": "wrong-token",
      },
      body: JSON.stringify({
        from: "mosoo@selfhost.local",
        to: "user@example.com",
        subject: "Test",
        text: "Hello",
      }),
    });
    expect(response.status).toBe(401);
  });

  test("POST /email rejects malformed JSON with 400", async () => {
    const response = await fetch(`${url}/email`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-mosoo-selfhost-token": fileConfig.internalToken,
      },
      body: "{ not valid json",
    });
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toMatch(/json|parse|invalid/iu);
  });

  test("POST /email writes message via file provider on success", async () => {
    const message = {
      from: "mosoo@selfhost.local",
      to: "user@example.com",
      subject: "Sign in",
      text: "Your OTP is 654321",
    };
    const response = await fetch(`${url}/email`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-mosoo-selfhost-token": fileConfig.internalToken,
      },
      body: JSON.stringify(message),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { ok: boolean };
    expect(body.ok).toBe(true);

    const files = readdirSync(outboxDir);
    expect(files.length).toBeGreaterThanOrEqual(1);
    const latestFile = files.at(-1)!;
    const written = JSON.parse(readFileSync(join(outboxDir, latestFile), "utf-8"));
    expect(written).toEqual(message);
  });
});

describe("email bridge — provider 500 path", () => {
  // Use a closed ephemeral port to force the SMTP client to throw ECONNREFUSED.
  const closedPortServer = createServer();
  let closedPort: number;

  beforeAll(async () => {
    await new Promise<void>((resolve) => {
      closedPortServer.listen(0, "127.0.0.1", () => {
        const addr = closedPortServer.address();
        if (addr && typeof addr === "object") closedPort = addr.port;
        closedPortServer.close(() => resolve());
      });
    });
  });

  test("POST /email surfaces provider throw as 500 with error message", async () => {
    const smtpConfig = parseSelfHostConfig({
      stateDir: mkdtempSync(join(tmpdir(), "mosoo-email-bridge-500-")),
      internalToken: "0123456789abcdef0123",
      api: { host: "127.0.0.1", port: 8787, publicOrigin: "http://127.0.0.1:8787" },
      sidecar: { host: "127.0.0.1", port: 0 },
      emailBridge: { host: "127.0.0.1", port: 0 },
      objectStorage: {
        endpoint: "http://127.0.0.1:9000",
        region: "us-east-1",
        accessKeyId: "ak",
        secretAccessKey: "sk",
        buckets: { file: "mosoo-file", backup: "mosoo-sandbox-state" },
      },
      queue: {},
      email: { provider: "smtp", host: "127.0.0.1", port: closedPort, useTls: false },
      secrets: {
        betterAuthSecret: "a".repeat(32),
        runtimeActionTokenSecret: "b".repeat(32),
        vaultRootSecret: "c".repeat(32),
      },
    })!;

    const server = startEmailBridge(smtpConfig);
    try {
      const url = `http://127.0.0.1:${server.port}`;
      const response = await fetch(`${url}/email`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-mosoo-selfhost-token": smtpConfig.internalToken,
        },
        body: JSON.stringify({
          from: "mosoo@selfhost.local",
          to: "user@example.com",
          subject: "Test",
          text: "Hello",
        }),
      });
      expect(response.status).toBe(500);
      const body = (await response.json()) as { error: string };
      expect(body.error.length).toBeGreaterThan(0);
      // The error should mention connection refused or similar network error.
      expect(body.error).toMatch(/connect|refused|ECONNREFUSED|socket/iu);
    } finally {
      await server.stop(true);
    }
  });
});
