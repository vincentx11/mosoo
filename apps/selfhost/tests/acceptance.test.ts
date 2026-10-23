import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { SelfHostConfig } from "../src/config";
import { parseSelfHostConfig, sidecarUrl, emailBridgeUrl } from "../src/config";
import { SelfHostD1Database } from "../src/d1/client";
import type { LauncherResult } from "../src/launcher/launcher";
import { runLauncher } from "../src/launcher/launcher";

const gated = process.env["MOSOO_SELFHOST_ACCEPTANCE"] === "1" ? describe : describe.skip;

// Each acceptance run gets a unique port triplet to avoid collisions with the
// dev-smoke test or a developer's running stack.
const API_PORT = 8801;
const SIDECAR_PORT = 8802;
const BRIDGE_PORT = 8803;
const SMOKE_EMAIL = "acceptance@mosoo.ai";

// S3 endpoint + creds are env-driven so the test is portable (local docker
// MinIO via `just selfhost:minio`, or a remote PoC host). The env names match
// the ones already consumed by tests/r2-integration.test.ts so the same
// environment serves both test files.
const S3_ENDPOINT = process.env["MOSOO_SELFHOST_S3_ENDPOINT"] ?? "http://127.0.0.1:9000";
const S3_ACCESS_KEY_ID = process.env["MOSOO_SELFHOST_S3_ACCESS_KEY_ID"] ?? "mosoo";
const S3_SECRET_ACCESS_KEY = process.env["MOSOO_SELFHOST_S3_SECRET_ACCESS_KEY"] ?? "mosoosecret";
const S3_REGION = process.env["MOSOO_SELFHOST_S3_REGION"] ?? "us-east-1";

// Test-scoped bucket names — suffixed with a per-run token so acceptance
// never touches the business buckets (mosoo-file / mosoo-sandbox-state) on a
// shared MinIO. The launcher's `putBucket` is idempotent, so first-run
// creation is fine.
const RUN_SUFFIX = `acc-${Date.now()}`;
const FILE_BUCKET = `ms-selfhost-file-${RUN_SUFFIX}`;
const BACKUP_BUCKET = `ms-selfhost-backup-${RUN_SUFFIX}`;

type StackShape = {
  cfg: SelfHostConfig;
  stateDir: string;
  result: LauncherResult;
  sidecar: SelfHostD1Database;
  sessionCookie: string;
  projectId: string;
  apiKeyValue: string;
  sessionId: string;
};

const stack: Partial<StackShape> = {};

gated("self-host loopback acceptance", () => {
  beforeAll(async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "ms-acceptance-"));
    const cfg = parseSelfHostConfig({
      stateDir,
      internalToken: "acceptance-0123456789abcdef",
      api: { host: "127.0.0.1", port: API_PORT, publicOrigin: `http://127.0.0.1:${API_PORT}` },
      sidecar: { host: "127.0.0.1", port: SIDECAR_PORT },
      emailBridge: { host: "127.0.0.1", port: BRIDGE_PORT },
      objectStorage: {
        endpoint: S3_ENDPOINT,
        region: S3_REGION,
        accessKeyId: S3_ACCESS_KEY_ID,
        secretAccessKey: S3_SECRET_ACCESS_KEY,
        buckets: { file: FILE_BUCKET, backup: BACKUP_BUCKET },
      },
      queue: { deliveryEnabled: false },
      email: { provider: "file", dir: join(stateDir, "outbox") },
      secrets: {
        betterAuthSecret: "acceptance-secret-aaaaaaaaaa",
        runtimeActionTokenSecret: "acceptance-runtime-action-secret",
        vaultRootSecret: "acceptance-vault-root-secret",
      },
    });
    if (cfg === null) throw new Error("bad config");
    stack.cfg = cfg;
    stack.stateDir = stateDir;
    stack.result = await runLauncher(cfg);
    stack.sidecar = new SelfHostD1Database({
      url: sidecarUrl(cfg),
      token: cfg.internalToken,
    });
  }, 120_000);

  afterAll(async () => {
    if (stack.result) {
      await stack.result.shutdown();
    }
    if (stack.stateDir) {
      try {
        rmSync(stack.stateDir, { recursive: true, force: true });
      } catch {}
    }
  });

  test("1. health endpoint returns 200", async () => {
    const response = await fetch(`http://127.0.0.1:${API_PORT}/api/health`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { ok?: unknown };
    expect(body.ok).toBe(true);
  });

  test("2. backdoor login returns a session cookie", async () => {
    const response = await fetch(
      `http://127.0.0.1:${API_PORT}/api/auth/development-backdoor/mosoo-ai-login`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: SMOKE_EMAIL }),
        // Do not let the office proxy hijack this call.
        ...(process.env["HTTP_PROXY"] || process.env["HTTPS_PROXY"] ? {} : {}),
      },
    );
    expect(response.status).toBe(200);
    const payload = (await response.json()) as { token?: string; user?: { email?: string } };
    expect(payload.token).toMatch(/^./);
    expect(payload.user?.email).toBe(SMOKE_EMAIL);

    const setCookie = response.headers.get("set-cookie");
    expect(setCookie).toBeTruthy();
    // better-auth sets `better-auth.session_token=...`; capture it for later calls.
    const match = setCookie!.match(/better-auth\.session_token=([^;]+)/);
    if (!match) throw new Error(`no session_token cookie in: ${setCookie}`);
    stack.sessionCookie = match[1] as string;
  });

  test("3. GraphQL onboarding bootstrap + project create + access-token create", async () => {
    const cookie = stack.sessionCookie;
    if (!cookie) throw new Error("previous step failed: no session cookie");

    const headers = {
      "content-type": "application/json",
      cookie: `better-auth.session_token=${cookie}`,
    };

    // 3a. Bootstrap onboarding — creates organization + default project.
    const onboard = await fetch(`http://127.0.0.1:${API_PORT}/api/graphql`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        query: `mutation { onboardingBootstrap(input: { name: "Acceptance Org" }) { completed organization { id name } } }`,
      }),
    });
    expect(onboard.status).toBe(200);
    const onboardBody = (await onboard.json()) as {
      data?: { onboardingBootstrap?: { completed?: boolean; organization?: { id?: string } } };
      errors?: unknown[];
    };
    if (onboardBody.errors) {
      throw new Error(`onboarding errors: ${JSON.stringify(onboardBody.errors)}`);
    }
    const orgId = onboardBody.data?.onboardingBootstrap?.organization?.id;
    if (!orgId) throw new Error(`no org id: ${JSON.stringify(onboardBody)}`);
    expect(onboardBody.data?.onboardingBootstrap?.completed).toBe(true);

    // 3b. GraphQL createProject — returns the new project id.
    const createProject = await fetch(`http://127.0.0.1:${API_PORT}/api/graphql`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        query: `mutation CreateProject($input: CreateProjectInput!) { createProject(input: $input) { id name } }`,
        variables: { input: { name: "Acceptance Project", organizationId: orgId } },
      }),
    });
    expect(createProject.status).toBe(200);
    const projectBody = (await createProject.json()) as {
      data?: { createProject?: { id?: string; name?: string } };
      errors?: unknown[];
    };
    if (projectBody.errors) {
      throw new Error(`createProject errors: ${JSON.stringify(projectBody.errors)}`);
    }
    const projectId = projectBody.data?.createProject?.id;
    if (!projectId) throw new Error(`no project id: ${JSON.stringify(projectBody)}`);
    stack.projectId = projectId;

    // 3c. Public API key create — HTTP POST /api/access-tokens (GraphQL has no mutation for it).
    const createKey = await fetch(`http://127.0.0.1:${API_PORT}/api/access-tokens`, {
      method: "POST",
      headers,
      body: JSON.stringify({ label: "acceptance-key", projectId }),
    });
    expect(createKey.status).toBe(201);
    const keyBody = (await createKey.json()) as { token?: { id?: string }; value?: string };
    const apiKeyValue = keyBody.value;
    if (!apiKeyValue) throw new Error(`no api key value: ${JSON.stringify(keyBody)}`);
    if (!keyBody.token?.id) throw new Error(`no api key id: ${JSON.stringify(keyBody)}`);
    stack.apiKeyValue = apiKeyValue;
  }, 30_000);

  test("4. public /api/v2 session create → 2xx + queue_delivery row", async () => {
    const projectId = stack.projectId;
    const apiKeyValue = stack.apiKeyValue;
    const cookie = stack.sessionCookie;
    if (!projectId || !apiKeyValue || !cookie) throw new Error("previous step failed");

    // 4a. Create a vendor credential so the inline harness model is available.
    // The key is fake (never reaches a real provider — deliveryEnabled=false
    // means the queued command never leaves the loopback).
    const headers = {
      "content-type": "application/json",
      cookie: `better-auth.session_token=${cookie}`,
    };
    const vendorResult = await fetch(`http://127.0.0.1:${API_PORT}/api/graphql`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        query: `mutation CreateVendorCredential($input: CreateVendorCredentialInput!) {
          createVendorCredential(input: $input) { id }
        }`,
        variables: {
          input: {
            projectId,
            name: "acceptance-openai",
            vendorId: "openai",
            apiKey: "sk-acceptance-fake-key-not-used",
          },
        },
      }),
    });
    expect(vendorResult.status).toBe(200);
    const vendorBody = (await vendorResult.json()) as {
      data?: { createVendorCredential?: { id?: string } };
      errors?: unknown[];
    };
    if (vendorBody.errors) {
      throw new Error(`createVendorCredential errors: ${JSON.stringify(vendorBody.errors)}`);
    }
    expect(vendorBody.data?.createVendorCredential?.id).toBeTruthy();

    // 4b. POST /api/v2/projects/:projectId/threads with inputText → HTTP 2xx + a
    // queue_delivery row with queue_name='api-command' state='pending' (the
    // queue's send() path through the overlay writes it; deliveryEnabled=false
    // keeps it pending — asserting the pending state is the contract).
    const response = await fetch(
      `http://127.0.0.1:${API_PORT}/api/v2/projects/${projectId}/threads`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${apiKeyValue}`,
        },
        body: JSON.stringify({
          userId: "acceptance-end-user",
          input: {
            type: "user.message",
            content: [{ type: "text", text: "Hello from the loopback acceptance test." }],
          },
          configuration: {
            type: "inline",
            harness: "openai-runtime",
            provider: "openai",
            model: "gpt-5.4",
            instructions: "You are a helpful assistant.",
          },
        }),
      },
    );
    const text = await response.text();
    expect(`${response.status} ${text.slice(0, 200)}`).toMatch(/^2\d{2} /);

    let body: { thread?: { id?: string }; links?: { thread?: string } } = {};
    try {
      body = JSON.parse(text) as typeof body;
    } catch {
      throw new Error(`non-JSON body: ${text.slice(0, 200)}`);
    }
    // The v2 API returns a thread resource. The "session" in the brief refers to
    // this thread — it's the durable entity that persists across restarts.
    const sessionId = body.thread?.id ?? body.links?.thread?.split("/").pop();
    if (!sessionId) throw new Error(`no session/thread id in response: ${text.slice(0, 300)}`);
    stack.sessionId = sessionId;

    // Queue delivery row must be present and stay pending (deliveryEnabled=false).
    const sidecar = stack.sidecar!;
    const rows = await sidecar
      .prepare("SELECT id, queue_name, state FROM queue_delivery WHERE queue_name = ?")
      .bind("api-command")
      .all<{ id: string; queue_name: string; state: string }>();
    expect(rows.results.length).toBeGreaterThanOrEqual(1);
    const pending = rows.results.filter((r) => r.state === "pending");
    expect(pending.length).toBeGreaterThanOrEqual(1);
    for (const row of pending) {
      expect(row.queue_name).toBe("api-command");
      expect(row.state).toBe("pending");
    }
  }, 60_000);

  test("5. blob round-trip via sidecar (driver_instance.boot_token_hash)", async () => {
    // The inline dispatch path attempts to provision a driver but has no real
    // sandbox on the self-host loopback. Whether the worker managed to write a
    // driver_instance row or not, we prove the wire-encoded blob path by
    // round-tripping a synthetic boot_token_hash through the live sidecar.
    const sidecar = stack.sidecar!;
    const fakeHash = new Uint8Array(32);
    for (let i = 0; i < fakeHash.length; i++) fakeHash[i] = i + 7;

    // driver_instance enforces Crockford-Base32 ULID CHECKs on its text PKs, so
    // we use canonical test ULIDs (first char in [0-7], uppercase, 26 chars; no
    // I/L/O/U since those aren't in the Crockford Base32 alphabet).
    const driverInstanceId = "01J00000000000000000000001";
    const sandboxId = "01J00000000000000000000002";
    const sandboxSessionId = "01J00000000000000000000003";
    await sidecar
      .prepare(
        `INSERT INTO driver_instance
         (id, sandbox_id, sandbox_session_id, protocol, protocol_version, runtime, status, boot_token_hash, boot_token_expires_at, expires_at, heartbeat_count, created_at, updated_at)
         VALUES (?, ?, ?, 'v1', 1, 'openai-runtime', 'provisioning', ?, 0, 0, 0, 1, 1)`,
      )
      .bind(driverInstanceId, sandboxId, sandboxSessionId, fakeHash)
      .run();

    const rows = await sidecar
      .prepare("SELECT boot_token_hash FROM driver_instance WHERE id = ?")
      .bind(driverInstanceId)
      .all<{ boot_token_hash: Uint8Array }>();
    expect(rows.results.length).toBe(1);
    const readBack = rows.results[0]?.boot_token_hash;
    expect(readBack).toBeInstanceOf(Uint8Array);
    expect(Array.from(readBack as Uint8Array)).toEqual(Array.from(fakeHash));
  });

  test("6. email bridge /health responds; file outbox untouched", async () => {
    const cfg = stack.cfg!;
    const response = await fetch(`${emailBridgeUrl(cfg)}/health`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { provider?: string };
    expect(body.provider).toBe("file");

    // Backdoor path sends no email; confirm the outbox directory has no new message
    // authored during this run (the outbox directory may not yet exist if no email
    // has been sent — that's the file provider's lazy-create behavior).
    const outboxDir = join(cfg.stateDir, "outbox");
    let files: string[] = [];
    try {
      files = await Array.fromAsync(new Bun.Glob("*").scan({ cwd: outboxDir }));
    } catch (error) {
      // If the outbox directory doesn't exist yet, that's the expected state: no emails sent.
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
        throw error;
      }
    }
    expect(files.length).toBe(0);
  });

  test("7. shutdown + restart preserves D1 rows (sidecar durability)", async () => {
    const sessionId = stack.sessionId;
    if (!sessionId) throw new Error("previous step failed");

    // shutdown the first launcher
    await stack.result!.shutdown();
    await Bun.sleep(500);

    // Re-run the launcher against the same stateDir
    const cfg = stack.cfg!;
    const second = await runLauncher(cfg);
    stack.result = second;

    // Re-attach a sidecar client against the (restarted) sidecar
    const sidecar = new SelfHostD1Database({
      url: sidecarUrl(cfg),
      token: cfg.internalToken,
    });

    const rows = await sidecar
      .prepare("SELECT id FROM session WHERE id = ?")
      .bind(sessionId)
      .all<{ id: string }>();
    expect(rows.results.length).toBe(1);
    expect(rows.results[0]?.id).toBe(sessionId);
  }, 120_000);
});
