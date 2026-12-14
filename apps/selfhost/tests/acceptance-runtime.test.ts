/**
 * Task 15 Part B — live RUNTIME acceptance suite (Plan 2, session/control net flip R-P2-39).
 *
 * GATE: MOSOO_SELFHOST_ACCEPTANCE=1 plus MOSOO_SELFHOST_CONFIG=<inline JSON or path to the
 * self-host config> (gate idiom mirrored from apps/api/tests/selfhost-daemon-contract.test.ts:59-86).
 * Without the flag every case is a clean collection-time skip — no fetches, no spawns.
 *
 * This suite ATTACHES TO THE LIVE STACK the controller started (workerd + sidecar + lifecycle
 * bridge + squid, config-plan2b: transport "direct", egress proxy via squid, queue
 * deliveryEnabled=true, bridge 127.0.0.1:8792). It does NOT spawn the launcher — unlike the
 * Part-A loopback suite apps/selfhost/tests/acceptance.test.ts, which owns its own stack and
 * asserts the OPPOSITE queue contract (pending rows with deliveryEnabled=false). Never shut the
 * live stack down from here.
 *
 * WHAT IT PROVES: with the R-P2-39 routed bridges (Internal:false + enable_icc:"false") a real
 * agent turn round-trips: api-command queue delivery → sandbox container → in-container driver
 * dialing controlOrigin (WS + /llm/proxy) → a mock provider on host loopback 127.0.0.1:18792
 * (ephemeral fallback bind when busy — T1-F1; actual port logged + carried in stack.mock)
 * echoing the token back through the public thread events → terminal-checkpoint backup row with
 * S3-verifiable bytes → reclaim → continuation turn 2 on a fresh container. probe6/probe6b
 * (Docker Desktop 28.3.3, mac PoC, 2026-10-20) proved Internal:true cannot run turns at all
 * (no default route, host.docker.internal unresolvable); lateral session-to-session stays
 * TIMEOUT with ICC off (R-P2-36/R-P2-39 containment lineage).
 *
 * ZERO real credentials: the vendor credential holds a fake key and its api_base is test-patched
 * (R-P2-40, disclosed deviation — GraphQL validation rejects http/private apiBase via
 * validateVendorProbeBaseUrl, vendor-credential-probe.ts:222-247 insecure_api_base + blocked
 * hostnames, so the blueprint "create with apiBase" is impossible for a local mock). The patch
 * rides the sidecar D1 surface directly; production code is not weakened.
 *
 * EVIDENCE: every side-effect id logs with a [t15] prefix; every leg logs wall-clock ms with
 * [t15-timing] for the T7 harvest. The literal `session.run.terminal` is a workerd STDOUT log
 * line (not an event row — ledger R-P2-42 note), and the unsquashfs restore-stream evidence is a
 * controller-side launcher-log grep; this suite asserts only what is observable through APIs,
 * the sidecar, and the docker CLI.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  lifecycleBridgeUrl,
  parseSelfHostConfig,
  sidecarUrl,
  type SelfHostConfig,
} from "../src/config";
import { SelfHostD1Database } from "../src/d1/client";
import { createR2BucketLike, type R2BucketLike } from "../src/r2/bucket";
import { S3Client } from "../src/r2/s3";

const gated = process.env["MOSOO_SELFHOST_ACCEPTANCE"] === "1" ? describe : describe.skip;

// Per-run discriminator: email suffix, token echo, credential name, idempotency keys.
const RUN_ID = `t15-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const RUN_EMAIL = `acceptance-runtime-${RUN_ID}@mosoo.ai`;
const T1_TOKEN = `T15TOKEN_${RUN_ID}`;
const T2_TOKEN = `T15C2_${RUN_ID}`;

// Brief §B.2: cfg-independent preferred mock port. 18792 was chosen clear of the plan2b stack
// (8787/8790/8791/8792/3128). The test process runs on the host, so containers reach it only
// via the worker's llm-proxy hop (api_base 127.0.0.1 works because the WORKER makes the
// provider call on the host, never the container). T1-F1: this is the FIRST-CHOICE port only —
// startMockLlmServer falls back to an ephemeral bind when it is busy, and every URL reads the
// ACTUAL port from stack.mock.port.
const MOCK_PORT = 18792;

function loadConfig(): SelfHostConfig {
  const configEnv = process.env["MOSOO_SELFHOST_CONFIG"];
  if (configEnv === undefined || configEnv.trim() === "") {
    throw new Error(
      "live acceptance run requires MOSOO_SELFHOST_CONFIG=<inline JSON or path to self-host config>",
    );
  }
  const raw = configEnv.trimStart().startsWith("{") ? configEnv : readFileSync(configEnv, "utf8");
  const cfg = parseSelfHostConfig(raw);
  if (cfg === null || cfg.sandbox === undefined) {
    throw new Error("live acceptance run requires a parsed self-host config WITH a sandbox block");
  }
  return cfg;
}

// Wall-clock instrumentation for the T7 timing harvest (brief §B stages note).
async function timed<T>(leg: string, fn: () => Promise<T>): Promise<T> {
  const start = Date.now();
  try {
    return await fn();
  } finally {
    console.log(`[t15-timing] ${leg} ms=${Date.now() - start}`);
  }
}

async function pollUntil(
  deadlineMs: number,
  intervalMs: number,
  probe: () => Promise<boolean>,
): Promise<boolean> {
  const deadline = Date.now() + deadlineMs;
  for (;;) {
    if (await probe()) return true;
    if (Date.now() >= deadline) return false;
    await Bun.sleep(intervalMs);
  }
}

// docker CLI through the host (the controller owns the engine; tests never touch the socket
// API directly — same shape the brief pins). Returns container NAMES of mosoo-managed running
// containers (squid included — callers filter on the mosoo-sandbox- prefix).
async function managedContainerNames(): Promise<string[]> {
  const proc = Bun.spawn(
    ["docker", "ps", "--filter", "label=mosoo.managed=true", "--format", "{{.Names}}"],
    { stdout: "pipe", stderr: "pipe" },
  );
  const stdout = await new Response(proc.stdout).text();
  const stderr = await new Response(proc.stderr).text();
  const code = await proc.exited;
  if (code !== 0) throw new Error(`docker ps failed (${code}): ${stderr.trim()}`);
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

// sandbox_backup.id is a ULID-shaped column carrying the Cloudflare UUID (handle.ts
// createBackup `crypto.randomUUID()`) base32-encoded with the 7+marker scheme of
// apps/api/src/modules/runtime/infrastructure/sandbox-backup-id.ts:34-75. Object keys are
// backups/<decoded-uuid>/{data.sqsh,meta.json} (sandbox-backup-platform.ts:78-82). The
// suite decodes inline because apps/selfhost may not import @mosoo/api (placement ruling
// R-P2-32 applies in reverse).
function decodeBackupUuid(storedId: string): string {
  if (!storedId.startsWith("7") || storedId.length !== 26) return storedId;
  const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  let encoded = 0n;
  for (const ch of storedId.slice(1)) encoded = encoded * 32n + BigInt(alphabet.indexOf(ch));
  if (encoded >> 122n !== 5n) return storedId; // storage marker (UUID_STORAGE_MARKER)
  const payload = encoded & ((1n << 122n) - 1n);
  const uuid =
    ((payload >> 74n) << 80n) |
    (4n << 76n) |
    (((payload >> 62n) & 0xfffn) << 64n) |
    (2n << 62n) |
    (payload & ((1n << 62n) - 1n));
  const hex = uuid.toString(16).padStart(32, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

type ThreadEventEntry = {
  id: string;
  type: string;
  content: string;
  status: string;
  runId: string | null;
  occurredAt: number;
};

type StackShape = {
  cfg: SelfHostConfig;
  sidecar: SelfHostD1Database;
  mock: { server: ReturnType<typeof Bun.serve>; port: number } | null;
  cookie: string;
  projectId: string;
  credentialId: string;
  agentId: string;
  accessToken: string;
  threadId: string;
  sandboxId: string; // turn-1 sandbox (driver_instance join on the session id)
  reclaimSandboxIds: string[]; // every sandbox id the suite recorded, for afterAll
  backupRow: { id: string; dir: string; status: string; sandbox_id: string } | null;
};

const stack: Partial<StackShape> = { reclaimSandboxIds: [] };

function apiOrigin(cfg: SelfHostConfig): string {
  return cfg.api.publicOrigin;
}

function gqlHeaders(): Record<string, string> {
  return {
    "content-type": "application/json",
    cookie: `better-auth.session_token=${stack.cookie ?? ""}`,
  };
}

function bearerHeaders(): Record<string, string> {
  return { "content-type": "application/json", authorization: `Bearer ${stack.accessToken ?? ""}` };
}

async function gql<T>(query: string, variables?: Record<string, unknown>): Promise<T> {
  const cfg = stack.cfg!;
  const res = await fetch(`${apiOrigin(cfg)}/api/graphql`, {
    method: "POST",
    headers: gqlHeaders(),
    body: JSON.stringify({ query, ...(variables === undefined ? {} : { variables }) }),
  });
  const body = (await res.json()) as { data?: T; errors?: { message: string }[] };
  if (body.errors !== undefined && body.errors.length > 0) {
    throw new Error(`graphql errors: ${JSON.stringify(body.errors)}`);
  }
  if (body.data === undefined) throw new Error(`graphql empty data: ${JSON.stringify(body)}`);
  return body.data;
}

async function fetchThreadEvents(limit = 100): Promise<{ events: ThreadEventEntry[] }> {
  const cfg = stack.cfg!;
  const res = await fetch(
    `${apiOrigin(cfg)}/api/v1/threads/${stack.threadId}/events?limit=${limit}`,
    { headers: { authorization: `Bearer ${stack.accessToken ?? ""}` } },
  );
  if (res.status !== 200) throw new Error(`events HTTP ${res.status}: ${await res.text()}`);
  return (await res.json()) as { events: ThreadEventEntry[] };
}

// Any run.failed ⇒ fail fast with its content (brief §B.6). Returns the failed entry or null.
function findRunFailed(events: readonly ThreadEventEntry[]): ThreadEventEntry | null {
  return events.find((event) => event.type === "run.failed") ?? null;
}

// Mock provider wire: POST …/chat/completions mirrors apps/driver/tests/pi-driver-live.test.ts:54-89
// (Authorization passthrough; JSON chat.completion, SSE variant when body.stream === true);
// POST …/responses mirrors the OpenAI Responses shape, because every openai catalog preset
// (pkgs/runtime-catalog/src/catalog.ts:263-311, model gpt-5.6-sol picked per brief §B.5
// "first valid") declares protocol openai-responses, so the pi provider is booted with
// api:"openai-responses" (protocol mapping in buildModelConnection,
// runtime-model-connection.builder.ts)
// and the worker forwards …/responses to credential.api_base. Assistant text is the LAST user
// message verbatim so the echo-token instruction round-trips. Any model name is accepted; zero
// real credentials.
function startMockLlmServer(): StackShape["mock"] {
  let requests = 0;
  const bind = (port: number) =>
    Bun.serve({
      hostname: "127.0.0.1",
      port,
      fetch: async (request) => {
        const url = new URL(request.url);
        const path = url.pathname;
        if (request.method !== "POST") return new Response(null, { status: 405 });
        let parsed: { model?: unknown; stream?: boolean; messages?: unknown; input?: unknown };
        try {
          parsed = (await request.json()) as typeof parsed;
        } catch {
          return Response.json({ error: "mock: non-JSON body" }, { status: 400 });
        }
        requests += 1;
        console.log(
          `[t15] mock llm request #${requests} ${request.method} ${path} model=${String(parsed.model)}`,
        );
        const text = extractLastUserText(parsed);
        const auth = request.headers.get("authorization") ?? "(none)";
        if (!auth.startsWith("Bearer ")) {
          console.log(`[t15] mock: request carried no Bearer grant (passthrough probe)`);
        }
        if (path.endsWith("/chat/completions")) {
          const completion = {
            id: `chatcmpl-t15-${requests}`,
            object: "chat.completion",
            created: Math.floor(Date.now() / 1000),
            model: String(parsed.model ?? "mock"),
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: text },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          };
          if (parsed.stream === true) {
            // SSE variant matching the streaming chat.completion.chunk wire (pi-driver-live
            // passthrough shows the forwarder serving text/event-stream responses).
            const chunk = (delta: Record<string, unknown>, finish: string | null) =>
              `data: ${JSON.stringify({
                id: completion.id,
                object: "chat.completion.chunk",
                created: completion.created,
                model: completion.model,
                choices: [
                  { index: 0, delta, ...(finish === null ? {} : { finish_reason: finish }) },
                ],
              })}\n\n`;
            const body =
              chunk({ role: "assistant" }, null) +
              chunk({ content: text }, null) +
              chunk({}, "stop") +
              "data: [DONE]\n\n";
            return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
          }
          return Response.json(completion);
        }
        if (path.endsWith("/responses")) {
          const response = {
            id: `resp-t15-${requests}`,
            object: "response",
            created_at: Math.floor(Date.now() / 1000),
            model: String(parsed.model ?? "mock"),
            status: "completed",
            output: [
              {
                id: `msg-t15-${requests}`,
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text, annotations: [] }],
              },
            ],
            output_text: text,
            usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
          };
          if (parsed.stream === true) {
            const evt = (type: string, extra: Record<string, unknown>) =>
              `event: ${type}\ndata: ${JSON.stringify({ type, ...extra })}\n\n`;
            const body =
              evt("response.created", {
                response: { ...response, status: "in_progress", output: [] },
              }) +
              evt("response.output_item.added", {
                output_index: 0,
                item: {
                  id: `msg-t15-${requests}`,
                  type: "message",
                  role: "assistant",
                  content: [],
                },
              }) +
              evt("response.content_part.added", {
                item_id: `msg-t15-${requests}`,
                output_index: 0,
                content_index: 0,
                part: { type: "output_text", text: "", annotations: [] },
              }) +
              evt("response.output_text.delta", {
                item_id: `msg-t15-${requests}`,
                output_index: 0,
                content_index: 0,
                delta: text,
              }) +
              evt("response.output_text.done", {
                item_id: `msg-t15-${requests}`,
                output_index: 0,
                content_index: 0,
                text,
              }) +
              evt("response.completed", { response });
            return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
          }
          return Response.json(response);
        }
        return Response.json({ error: `mock: unexpected path ${path}` }, { status: 404 });
      },
    });
  // T1-F1 ruling (first live run 2026-10-20: 18792 was held by a third-party openclaw-gateway
  // process on the PoC host — user processes are NEVER killed): prefer the pinned port, fall
  // back to an EPHEMERAL bind (port 0 ⇒ server.port is the kernel-assigned one) on EADDRINUSE.
  // Every consumer reads the ACTUAL port off stack.mock — stage semantics unchanged.
  let server: ReturnType<typeof Bun.serve>;
  try {
    server = bind(MOCK_PORT);
  } catch (error) {
    const inUse =
      (error as { code?: string }).code === "EADDRINUSE" ||
      /EADDRINUSE|already in use/i.test(String(error));
    if (!inUse) {
      console.log(`[t15] mock port ${MOCK_PORT} failed to bind: ${String(error)}`);
      throw error;
    }
    console.log(`[t15] mock port ${MOCK_PORT} busy (EADDRINUSE) — ephemeral fallback`);
    server = bind(0);
  }
  // Server.port is number|undefined in Bun's typing (unix-socket variants); a TCP bind with a
  // numeric port always reports it — loud fail rather than a `undefined` leaking into api_base.
  const port = server.port;
  if (port === undefined) {
    server.stop(true);
    throw new Error("mock: Bun.serve did not report a bound TCP port");
  }
  console.log(`[t15] mock listening port=${port}`);
  return { server, port };
}

// Last-user-message extraction across chat-completions (`messages`) and responses (`input`)
// bodies; tolerant of string-vs-part-array content shapes. Falls back to the token-carrying
// marker so a failed extraction is loud (the echo assert then fails visibly).
function extractLastUserText(body: { messages?: unknown; input?: unknown }): string {
  const parts = (content: unknown): string => {
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content
        .map((part) => {
          if (typeof part === "string") return part;
          const entry = (part ?? {}) as Record<string, unknown>;
          return typeof entry["text"] === "string" ? entry["text"] : "";
        })
        .join("");
    }
    return "";
  };
  const pick = (item: unknown): { role: string; text: string } | null => {
    const entry = (item ?? {}) as Record<string, unknown>;
    const role = typeof entry["role"] === "string" ? entry["role"] : "";
    const text = parts(entry["content"] ?? entry["text"]);
    return role === "" ? null : { role, text };
  };
  const lists: unknown[] = Array.isArray(body.messages)
    ? body.messages
    : Array.isArray(body.input)
      ? body.input
      : typeof body.input === "string"
        ? [{ role: "user", content: body.input }]
        : [];
  let last = "";
  for (const item of lists) {
    const found = pick(item);
    if (found !== null && found.role === "user" && found.text.length > 0) last = found.text;
  }
  return last.length > 0 ? last : "T15-ECHO-EXTRACTION-FAILED";
}

// Best-effort reclaim through the shipped admin CLI (same code path an operator uses;
// admin.ts sandbox-reclaim <sandboxId> --yes, apps/selfhost/bin/admin.ts:401-429, config read
// from MOSOO_SELFHOST_CONFIG verbatim via resolveConfig's "env" source, admin.ts:62-77).
async function reclaimSandboxViaAdminCli(sandboxId: string): Promise<number> {
  const adminPath = join(import.meta.dir, "..", "bin", "admin.ts");
  const proc = Bun.spawn([process.execPath, adminPath, "sandbox-reclaim", sandboxId, "--yes"], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env },
  });
  const stdout = await new Response(proc.stdout).text();
  const stderr = await new Response(proc.stderr).text();
  const code = await proc.exited;
  console.log(
    `[t15] admin sandbox-reclaim ${sandboxId} exit=${code} out=${stdout.trim()} err=${stderr.trim()}`,
  );
  return code;
}

gated("self-host Part B live runtime acceptance", () => {
  afterAll(async () => {
    // Reclaim everything the suite recorded — best effort, never mask the test result.
    for (const sandboxId of stack.reclaimSandboxIds ?? []) {
      try {
        await reclaimSandboxViaAdminCli(sandboxId);
      } catch (error) {
        console.log(`[t15] afterAll reclaim ${sandboxId} failed (ignored): ${String(error)}`);
      }
    }
    // Stop the mock server; NEVER touch the live stack (controller-owned, spec §B).
    if (stack.mock) {
      try {
        stack.mock.server.stop(true);
      } catch (error) {
        console.log(`[t15] mock stop failed (ignored): ${String(error)}`);
      }
    }
  });

  test("1. health: workerd api + lifecycle bridge /health (token-exempt, R-P2-6)", async () => {
    const cfg = (stack.cfg = loadConfig());
    stack.sidecar = new SelfHostD1Database({ url: sidecarUrl(cfg), token: cfg.internalToken });
    const api = await timed("stage1-api-health", async () => fetch(`${apiOrigin(cfg)}/api/health`));
    expect(api.status).toBe(200);
    const apiBody = (await api.json()) as { ok?: unknown };
    expect(apiBody.ok).toBe(true);
    const bridge = await timed("stage1-bridge-health", async () =>
      fetch(`${lifecycleBridgeUrl(cfg)}/health`),
    );
    expect(bridge.status).toBe(200);
    const bridgeBody = (await bridge.json()) as { ok?: unknown };
    expect(bridgeBody.ok).toBe(true);
    console.log(`[t15] health ok — api=${apiOrigin(cfg)} bridge=${lifecycleBridgeUrl(cfg)}`);
    // The suite's whole premise: delivery must be enabled on the live stack (config-plan2b).
    expect(cfg.queue.deliveryEnabled).toBe(true);
  }, 60_000);

  test("2. mock LLM server on host loopback :18792 (echo-last-user-text wire)", async () => {
    stack.mock = startMockLlmServer();
    await timed("stage2-mock-selfprobe", async () => {
      const probe = await fetch(`http://127.0.0.1:${stack.mock!.port}/v1/chat/completions`, {
        method: "POST",
        headers: { authorization: "Bearer probe" },
        body: JSON.stringify({
          model: "probe",
          messages: [
            { role: "user", content: "probe A" },
            { role: "assistant", content: "not this" },
            { role: "user", content: "PROBE-OK" },
          ],
        }),
      });
      expect(probe.status).toBe(200);
      const completion = (await probe.json()) as {
        choices?: { message?: { content?: string } }[];
      };
      expect(completion.choices?.[0]?.message?.content).toBe("PROBE-OK");
    });
    console.log("[t15] mock llm probe echo verified");
  }, 60_000);

  test("3. login + bootstrap + project + openai vendor credential (fake key) + default", async () => {
    const cfg = stack.cfg!;
    const login = await timed("stage3-login", async () =>
      fetch(`${apiOrigin(cfg)}/api/auth/development-backdoor/mosoo-ai-login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: RUN_EMAIL }),
      }),
    );
    expect(login.status).toBe(200);
    const setCookie = login.headers.get("set-cookie");
    const match = setCookie === null ? null : setCookie.match(/better-auth\.session_token=([^;]+)/);
    if (match === null || match[1] === undefined) {
      throw new Error(`no session_token cookie in: ${setCookie}`);
    }
    stack.cookie = match[1];
    console.log(`[t15] login cookie captured email=${RUN_EMAIL}`);

    const onboard = await gql<{ onboardingBootstrap?: { organization?: { id?: string } } }>(
      `mutation { onboardingBootstrap(input: { name: "T15 Runtime Org" }) { completed organization { id } } }`,
    );
    const orgId = onboard.onboardingBootstrap?.organization?.id;
    if (orgId === undefined || orgId.length === 0) {
      throw new Error(`no org id: ${JSON.stringify(onboard)}`);
    }
    console.log(`[t15] org=${orgId}`);

    const project = await gql<{ createProject?: { id?: string } }>(
      `mutation CreateProject($input: CreateProjectInput!) { createProject(input: $input) { id } }`,
      { input: { name: `T15 Project ${RUN_ID}`, organizationId: orgId } },
    );
    const projectId = project.createProject?.id;
    if (projectId === undefined || projectId.length === 0) {
      throw new Error(`no project id: ${JSON.stringify(project)}`);
    }
    stack.projectId = projectId;
    console.log(`[t15] project=${projectId}`);

    // Recon (brief §B.3): createVendorCredential performs NO create-time provider probe —
    // vendor-credential-commands.ts:48-110 only validates shape + vault-stores the key +
    // inserts the row, so the fake key creates cleanly and no adaptation is needed.
    const vendor = await gql<{ createVendorCredential?: { id?: string } }>(
      `mutation CreateVendorCredential($input: CreateVendorCredentialInput!) { createVendorCredential(input: $input) { id } }`,
      {
        input: {
          projectId,
          name: `t15-openai-${RUN_ID}`,
          vendorId: "openai",
          apiKey: "sk-mosoo-acceptance-fake",
        },
      },
    );
    const credentialId = vendor.createVendorCredential?.id;
    if (credentialId === undefined || credentialId.length === 0) {
      throw new Error(`no credential id: ${JSON.stringify(vendor)}`);
    }
    stack.credentialId = credentialId;
    await gql(
      `mutation SetDefaultVendorCredential($input: SetDefaultVendorCredentialInput!) { setDefaultVendorCredential(input: $input) { id } }`,
      { input: { id: credentialId, projectId } },
    );
    console.log(`[t15] credential=${credentialId} set-default ok`);
  }, 60_000);

  test("4. test-patch api_base to the mock (R-P2-40 disclosed deviation)", async () => {
    // The GraphQL surface rejects a http/private apiBase at create time:
    // validateVendorProbeBaseUrl (apps/api/src/modules/vendor-credentials/application/
    // vendor-credential-probe.ts:222-247) returns insecure_api_base for non-https plus
    // blocked hostnames — so the blueprint "create credential with local apiBase" cannot
    // exist on this repo's validation. The sidecar UPDATE lands the same column the
    // llm-proxy reads (runtime-llm-proxy.service.ts:85-86 credential.apiBase → upstreamBaseUrl).
    // Reality note: the table is `vendor_credential` (singular, pkgs/db/src/schema/
    // vendor-credential.schema.ts:13-16) — the brief's `vendor_credentials` spelling adapted.
    await timed("stage4-api-base-patch", async () => {
      const res = await stack
        .sidecar!.prepare("UPDATE vendor_credential SET api_base = ? WHERE id = ?")
        .bind(`http://127.0.0.1:${stack.mock!.port}/v1`, stack.credentialId!)
        .run();
      console.log(
        `[t15] api_base patched credential=${stack.credentialId} meta=${JSON.stringify(res?.meta ?? {})}`,
      );
      const rows = await stack
        .sidecar!.prepare("SELECT api_base FROM vendor_credential WHERE id = ?")
        .bind(stack.credentialId!)
        .all<{ api_base: string }>();
      expect(rows.results[0]?.api_base).toBe(`http://127.0.0.1:${stack.mock!.port}/v1`);
    });
  }, 60_000);

  test("5. createAgent (pi/openai) + publish + access token", async () => {
    const cfg = stack.cfg!;
    // model: first valid vendor-openai catalog preset —
    // listPresetModelsForVendor("openai")[0] = gpt-5.6-sol (pkgs/runtime-catalog/src/
    // catalog.ts:261-267); pi declares ALL protocols (catalog.ts:468) and carries VENDOR_OPENAI
    // in MULTI_PROVIDER_VENDORS (catalog.ts:414-416), so runtimeId "pi" + provider "openai"
    // + this model is a catalog-valid triple (resolveRuntimeModelProtocol: openai preset →
    // protocol openai-responses → mock serves /responses, see stage-2 comment).
    await timed("stage5-agent-publish-token", async () => {
      const agent = await gql<{ createAgent?: { id?: string } }>(
        `mutation CreateAgent($input: CreateAgentInput!) { createAgent(input: $input) { id } }`,
        {
          input: {
            projectId: stack.projectId!,
            name: `t15-runtime-${RUN_ID}`,
            prompt: "Reply concisely. Do not use tools.",
            provider: "openai",
            model: "gpt-5.6-sol",
            runtimeId: "pi",
            skillIds: [],
          },
        },
      );
      const agentId = agent.createAgent?.id;
      if (agentId === undefined || agentId.length === 0) {
        throw new Error(`no agent id: ${JSON.stringify(agent)}`);
      }
      stack.agentId = agentId;
      await gql(
        `mutation PublishAgent($input: PublishAgentInput!) { publishAgent(input: $input) { id } }`,
        { input: { agentId, projectId: stack.projectId! } },
      );
      console.log(`[t15] agent=${agentId} published`);

      const tokenRes = await fetch(`${apiOrigin(cfg)}/api/access-tokens`, {
        method: "POST",
        headers: gqlHeaders(),
        body: JSON.stringify({ label: `t15-${RUN_ID}`, projectId: stack.projectId }),
      });
      expect(tokenRes.status).toBe(201);
      const tokenBody = (await tokenRes.json()) as { value?: string; token?: { id?: string } };
      if (typeof tokenBody.value !== "string" || tokenBody.value.length === 0) {
        throw new Error(`no access token value: ${JSON.stringify(tokenBody)}`);
      }
      stack.accessToken = tokenBody.value;
      console.log(`[t15] access-token=${tokenBody.token?.id ?? "?"} created`);
    });
  }, 60_000);

  test("6. turn 1: thread create → queue delivered → sandbox container → agent.message echoes token", async () => {
    const cfg = stack.cfg!;
    const created = await timed("stage6-thread-create", async () =>
      fetch(`${apiOrigin(cfg)}/api/v1/agents/${stack.agentId}/threads`, {
        method: "POST",
        headers: { ...bearerHeaders(), "Idempotency-Key": `t15-turn1-${RUN_ID}` },
        body: JSON.stringify({
          userId: "t15-end-user",
          input: {
            type: "user.message",
            content: [{ type: "text", text: `Reply with exactly ${T1_TOKEN}. Do not use tools.` }],
          },
        }),
      }),
    );
    const createdText = await created.text();
    if (created.status !== 200 && created.status !== 201) {
      throw new Error(`thread create HTTP ${created.status}: ${createdText.slice(0, 400)}`);
    }
    const thread = (JSON.parse(createdText) as { thread?: { id?: string } }).thread;
    const threadId = thread?.id;
    if (typeof threadId !== "string" || threadId.length === 0) {
      throw new Error(`no thread id: ${createdText.slice(0, 400)}`);
    }
    stack.threadId = threadId;
    console.log(`[t15] thread=${threadId} created (turn 1 dispatched)`);

    // THREE legs, 5s interval / 180s budget (brief §B.6). threadId IS the session row id —
    // toCreateThreadResponse presents session.id (public-thread-presenter.ts:70-82) and the
    // driver_instance join keys sandbox_session_id = session id (driver-instance-record.
    // repository.ts:103-113 binding guard + runtime.schema.ts:177) — so the queue/docker/events
    // legs below all belong to this one thread.
    let queueDelivered = false;
    let containerSeen = false;
    let tokenEchoed = false;
    let runFailed: ThreadEventEntry | null = null;
    const t0 = Date.now();
    const deadline = t0 + 180_000;
    while (!queueDelivered || !containerSeen || !tokenEchoed) {
      if (!queueDelivered) {
        const rows = await stack
          .sidecar!.prepare(
            "SELECT state FROM queue_delivery WHERE queue_name='api-command' ORDER BY created_at DESC LIMIT 5",
          )
          .all<{ state: string }>();
        queueDelivered = rows.results.some((row) => row.state === "delivered");
      }
      if (!containerSeen) {
        containerSeen = (await managedContainerNames()).some((name) =>
          name.startsWith("mosoo-sandbox-"),
        );
      }
      const { events } = await fetchThreadEvents();
      runFailed = findRunFailed(events);
      if (runFailed !== null) break; // fail fast with its content below
      // Concatenate agent.message* content — deltas may split the token across entries.
      const agentText = events
        .filter((event) => event.type.startsWith("agent.message"))
        .map((event) => event.content)
        .join("");
      tokenEchoed = agentText.includes(T1_TOKEN);
      if (Date.now() >= deadline) break;
      await Bun.sleep(5_000);
    }
    console.log(
      `[t15-timing] stage6-poll ms=${Date.now() - t0} queue=${queueDelivered} container=${containerSeen} echo=${tokenEchoed}`,
    );
    if (runFailed !== null) {
      throw new Error(`run.failed event: ${JSON.stringify(runFailed).slice(0, 600)}`);
    }
    expect(queueDelivered).toBe(true); // (a) queue engine consumed the api-command
    expect(containerSeen).toBe(true); // (b) a managed sandbox container is up
    expect(tokenEchoed).toBe(true); // (c) the R-P2-39 dial-out round-trip completed

    // Capture the turn-1 sandboxId via the driver_instance session join.
    const found = await timed("stage6-sandboxid-capture-poll", () =>
      pollUntil(60_000, 2_000, async () => {
        const rows = await stack
          .sidecar!.prepare(
            "SELECT sandbox_id, sandbox_session_id, id, status FROM driver_instance WHERE sandbox_session_id = ? ORDER BY created_at DESC LIMIT 5",
          )
          .bind(threadId)
          .all<{ sandbox_id: string; sandbox_session_id: string; id: string; status: string }>();
        const live = rows.results.find((row) => row.sandbox_id.length > 0);
        if (live === undefined) return false;
        stack.sandboxId = live.sandbox_id;
        (stack.reclaimSandboxIds ??= []).push(live.sandbox_id);
        console.log(
          `[t15] driver_instance=${live.id} status=${live.status} sandbox=${live.sandbox_id} session=${live.sandbox_session_id}`,
        );
        return true;
      }),
    );
    expect(found).toBe(true);
  }, 240_000);

  test("7. checkpoint (I2): terminal sandbox_backup ready row + S3 bytes (data.sqsh + meta.json)", async () => {
    // Terminal-run reconciliation writes the completion checkpoint (session-run-completion-
    // checkpoint.ts:121-135 + :225-244: status 'ready', dir = sandbox_session.cwd — NOT the
    // uuid; the uuid lives in row.id via encodeSandboxBackupIdForStorage). Budget 180s (brief §B.7).
    const sandboxId = stack.sandboxId!;
    const got = await timed("stage7-ready-row-poll", () =>
      pollUntil(180_000, 5_000, async () => {
        const rows = await stack
          .sidecar!.prepare(
            `SELECT id, dir, status, sandbox_id FROM sandbox_backup
             WHERE session_run_id IS NOT NULL AND sandbox_id = ?
             ORDER BY created_at DESC LIMIT 5`,
          )
          .bind(sandboxId)
          .all<{ id: string; dir: string; status: string; sandbox_id: string }>();
        const ready = rows.results.find((row) => row.status === "ready");
        if (ready === undefined) return false;
        stack.backupRow = ready;
        console.log(
          `[t15] backup row=${ready.id} dir=${ready.dir} status=${ready.status} sandbox=${ready.sandbox_id}`,
        );
        return true;
      }),
    );
    expect(got).toBe(true);
    const row = stack.backupRow!;

    const cfg = stack.cfg!;
    const s3 = new S3Client({
      endpoint: cfg.objectStorage.endpoint,
      region: cfg.objectStorage.region,
      accessKeyId: cfg.objectStorage.accessKeyId,
      secretAccessKey: cfg.objectStorage.secretAccessKey,
    });
    const bucket: R2BucketLike = createR2BucketLike(s3, cfg.objectStorage.buckets.backup);
    const uuid = decodeBackupUuid(row.id);
    console.log(`[t15] backup uuid decoded ${row.id} -> ${uuid}`);
    const head = await timed("stage7-s3-head", async () =>
      bucket.head(`backups/${uuid}/data.sqsh`),
    );
    expect(head).not.toBeNull();
    expect(head!.size).toBeGreaterThan(0);
    const metaObject = await timed("stage7-s3-meta", async () =>
      bucket.get(`backups/${uuid}/meta.json`),
    );
    expect(metaObject).not.toBeNull();
    const meta = JSON.parse(await metaObject!.text()) as {
      id: string;
      dir: string;
      name: string | null;
      sizeBytes: number;
      ttl: number | null;
      createdAt: number;
    };
    // Reality note (adapted from the brief): BackupMetaRecord carries NO sandbox_id/session
    // ids — handle.ts:63-70 pins {id, dir, name, sizeBytes, ttl, createdAt}. Cross-row
    // correlation is meta.id == decoded row.id (uuid) and meta.dir == row.dir (cwd).
    expect(meta.id).toBe(uuid);
    expect(meta.dir).toBe(row.dir);
    expect(meta.sizeBytes).toBeGreaterThan(0);
    expect(meta.sizeBytes).toBe(head!.size);
  }, 240_000);

  test("8. reclaim (admin CLI) → container gone → continuation turn 2 completes on a new container", async () => {
    const sandboxId = stack.sandboxId!;
    const code = await timed("stage8-reclaim", async () => reclaimSandboxViaAdminCli(sandboxId));
    expect(code).toBe(0);
    const gone = await timed("stage8-container-gone-poll", () =>
      pollUntil(
        30_000,
        2_000,
        async () => !(await managedContainerNames()).includes(`mosoo-sandbox-${sandboxId}`),
      ),
    );
    expect(gone).toBe(true);
    console.log(`[t15] reclaimed sandbox=${sandboxId} container gone`);

    // Continuation route recon (brief §B.8): the second-message surface EXISTS —
    // POST /api/v1/threads/{threadId}/events, variant {events:[{type:"user_message",text}]} +
    // Idempotency-Key (apps/api/src/adapters/http/routes/public-api-route.ts:267-289,
    // pkgs/contracts/src/http/public-api-openapi.contract.ts:38-124). No new thread needed.
    // NOTE: unsquashfs restore-stream evidence is controller-side launcher-log grep; the
    // suite only asserts turn-2 completion + a fresh managed container appearing.
    const cfg = stack.cfg!;
    const cont = await timed("stage8-continuation-post", async () =>
      fetch(`${apiOrigin(cfg)}/api/v1/threads/${stack.threadId}/events`, {
        method: "POST",
        headers: { ...bearerHeaders(), "Idempotency-Key": `t15-turn2-${RUN_ID}` },
        body: JSON.stringify({
          events: [
            { type: "user_message", text: `Reply with exactly ${T2_TOKEN}. Do not use tools.` },
          ],
        }),
      }),
    );
    const contText = await cont.text();
    if (cont.status !== 200) {
      throw new Error(`continuation HTTP ${cont.status}: ${contText.slice(0, 400)}`);
    }
    console.log(`[t15] continuation accepted: ${contText.slice(0, 200)}`);

    const echoed = await timed("stage8-turn2-echo-poll", () =>
      pollUntil(150_000, 5_000, async () => {
        const { events } = await fetchThreadEvents();
        const failed = findRunFailed(events);
        if (failed !== null)
          throw new Error(`run.failed event (turn 2): ${JSON.stringify(failed).slice(0, 600)}`);
        return events
          .filter((event) => event.type.startsWith("agent.message"))
          .map((event) => event.content)
          .join("")
          .includes(T2_TOKEN);
      }),
    );
    expect(echoed).toBe(true);
    const freshContainer = (await managedContainerNames()).some((name) =>
      name.startsWith("mosoo-sandbox-"),
    );
    expect(freshContainer).toBe(true);
    // Record the turn-2 sandbox for afterAll reclaim hygiene (best effort).
    const rows = await stack
      .sidecar!.prepare(
        "SELECT sandbox_id FROM driver_instance WHERE sandbox_session_id = ? ORDER BY created_at DESC LIMIT 5",
      )
      .bind(stack.threadId!)
      .all<{ sandbox_id: string }>();
    for (const row of rows.results) {
      if (row.sandbox_id.length > 0 && !(stack.reclaimSandboxIds ?? []).includes(row.sandbox_id)) {
        (stack.reclaimSandboxIds ??= []).push(row.sandbox_id);
        console.log(`[t15] recorded turn-2 sandbox=${row.sandbox_id} for afterAll`);
      }
    }
  }, 240_000);

  test("9. events spot-check §6.5: terminal-ish public events present", async () => {
    // Blueprint observable set (pkgs/contracts/src/session/session.contract.ts:138-152):
    // the public types are run.started/run.completed/run.failed/session.status/… — there is
    // NO literal `session.run.*` public event type; `session.run.terminal` is a workerd STDOUT
    // log line (ledger R-P2-42 note — controller greps the launcher log for it).
    const { events } = await timed("stage9-events-spotcheck", () => fetchThreadEvents());
    expect(events.length).toBeGreaterThan(0);
    const terminalish = events.filter(
      (event) =>
        event.type === "run.completed" ||
        event.type === "run.failed" ||
        event.type === "session.status",
    );
    expect(terminalish.length).toBeGreaterThanOrEqual(1);
    console.log(
      `[t15] events=${events.length} terminalish=${terminalish.map((e) => e.type).join(",")}`,
    );
  }, 60_000);
});
