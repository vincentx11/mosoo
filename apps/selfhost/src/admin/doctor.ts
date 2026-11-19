import {
  selfHostConfigSchema,
  sidecarUrl,
  emailBridgeUrl,
  lifecycleBridgeUrl,
  type SandboxBlock,
  type SelfHostConfig,
} from "../config";
import { SelfHostD1Database } from "../d1/client";
import { DEFAULT_MIGRATIONS_DIR, listLocalMigrations } from "../db/ledger";
import { S3Client } from "../r2/s3";
import { DockerClient } from "../sandbox/docker-client";
import { SQUID_CONTAINER_NAME } from "../sandbox/squid";

export interface CheckResult {
  name: string;
  ok: boolean;
  detail: string;
}

export interface DiagnoseResult {
  ok: boolean;
  checks: CheckResult[];
}

/**
 * Run seven independent probes over a live (or partially-live) self-host stack, plus
 * sandbox-aware legs (docker-ping, sandbox-image, control-network, egress-squid,
 * lifecycle-bridge, presign-origin) when the config carries a sandbox block.
 * Every network call goes through the injected fetch (default globalThis.fetch)
 * so tests never open real sockets. One failing probe must never abort the
 * others — each check is independently try/caught and recorded.
 *
 * No process.exit, no bun:sqlite, no side-effects beyond the injected fetch.
 */
export async function diagnoseSelfHost(
  config: SelfHostConfig,
  fetchImpl?: typeof fetch,
): Promise<DiagnoseResult> {
  const theFetch = fetchImpl ?? globalThis.fetch;
  const checks: CheckResult[] = [];

  // 1. config — zod re-validation of the parsed object.
  checks.push(checkConfig(config));

  // 2. sidecar-ping — GET {sidecarUrl}/v1/ping with the token header.
  checks.push(await checkSidecarPing(config, theFetch));

  // 3. migrations — compare d1_migrations ledger rows to the local filesystem list.
  checks.push(await checkMigrations(config, theFetch));

  // 4. buckets — listObjects(maxKeys:1) on both buckets.
  checks.push(await checkBuckets(config, theFetch));

  // 5. email-bridge — GET {emailBridgeUrl}/health (no token required).
  checks.push(await checkEmailBridge(config, theFetch));

  // 6. workerd-health — GET http://<api.host>:<api.port>/api/health must be 200.
  checks.push(await checkWorkerdHealth(config, theFetch));

  // 7. credential-hygiene — warn (never fail) while MinIO keys are the factory defaults.
  checks.push(checkCredentialHygiene(config));

  // Sandbox-aware legs (Task 12): only when the sandbox block is present.
  if (config.sandbox !== undefined) {
    const sandbox = config.sandbox;
    const docker = new DockerClient({
      endpoint: sandbox.docker.endpoint,
      apiVersion: sandbox.docker.apiVersion,
      fetchImpl: theFetch,
    });
    checks.push(await checkDockerPing(docker));
    checks.push(await checkSandboxImage(docker, sandbox.image));
    checks.push(await checkControlNetwork(docker, sandbox.controlNetwork));
    if (sandbox.egress.mode === "proxy") {
      checks.push(await checkEgressSquid(docker));
    }
    checks.push(await checkLifecycleBridge(config, theFetch));
    checks.push(checkPresignOrigins(config, sandbox));
  }

  return { ok: checks.every((c) => c.ok), checks };
}

function checkConfig(config: SelfHostConfig): CheckResult {
  try {
    selfHostConfigSchema.parse(config);
    return { name: "config", ok: true, detail: "valid" };
  } catch (error: unknown) {
    return { name: "config", ok: false, detail: formatZodIssues(error) };
  }
}

async function checkSidecarPing(
  config: SelfHostConfig,
  fetchImpl: typeof fetch,
): Promise<CheckResult> {
  try {
    const res = await fetchImpl(`${sidecarUrl(config)}/v1/ping`, {
      headers: { "x-mosoo-sidecar-token": config.internalToken },
    });
    if (!res.ok) {
      return { name: "sidecar-ping", ok: false, detail: `status ${res.status}` };
    }
    return { name: "sidecar-ping", ok: true, detail: "pong" };
  } catch (error: unknown) {
    return { name: "sidecar-ping", ok: false, detail: describeFetchError(error) };
  }
}

async function checkMigrations(
  config: SelfHostConfig,
  fetchImpl: typeof fetch,
): Promise<CheckResult> {
  try {
    const db = new SelfHostD1Database({
      url: sidecarUrl(config),
      token: config.internalToken,
      fetch: fetchImpl,
    });
    const result = await db
      .prepare('SELECT "name" FROM d1_migrations ORDER BY "id"')
      .all<{ name: string }>();
    const applied = result.results.map((row) => row.name);
    const local = listLocalMigrations(DEFAULT_MIGRATIONS_DIR);
    const appliedSet = new Set(applied);
    const pending = local.filter((file) => !appliedSet.has(file.name));
    if (pending.length === 0) {
      return {
        name: "migrations",
        ok: true,
        detail: `${applied.length} applied, 0 pending`,
      };
    }
    return {
      name: "migrations",
      ok: false,
      detail: `${pending.length} pending: ${pending.map((f) => f.name).join(", ")}`,
    };
  } catch (error: unknown) {
    return { name: "migrations", ok: false, detail: describeFetchError(error) };
  }
}

async function checkBuckets(config: SelfHostConfig, fetchImpl: typeof fetch): Promise<CheckResult> {
  const { buckets, ...s3Opts } = config.objectStorage;
  const s3 = new S3Client({ ...s3Opts, fetch: fetchImpl });
  const names = [buckets.file, buckets.backup] as const;
  for (const bucket of names) {
    try {
      await s3.listObjects(bucket, { maxKeys: 1 });
    } catch (error: unknown) {
      return {
        name: "buckets",
        ok: false,
        detail: `bucket ${bucket}: ${describeFetchError(error)}`,
      };
    }
  }
  return { name: "buckets", ok: true, detail: names.join(", ") };
}

async function checkEmailBridge(
  config: SelfHostConfig,
  fetchImpl: typeof fetch,
): Promise<CheckResult> {
  try {
    const res = await fetchImpl(`${emailBridgeUrl(config)}/health`);
    if (!res.ok) {
      return { name: "email-bridge", ok: false, detail: `status ${res.status}` };
    }
    const body = (await res.json()) as { provider?: unknown };
    const provider = typeof body.provider === "string" ? body.provider : "unknown";
    return { name: "email-bridge", ok: true, detail: `provider=${provider}` };
  } catch (error: unknown) {
    return { name: "email-bridge", ok: false, detail: describeFetchError(error) };
  }
}

async function checkWorkerdHealth(
  config: SelfHostConfig,
  fetchImpl: typeof fetch,
): Promise<CheckResult> {
  try {
    const url = `http://${config.api.host}:${config.api.port}/api/health`;
    const res = await fetchImpl(url);
    if (!res.ok) {
      return { name: "workerd-health", ok: false, detail: `status ${res.status}` };
    }
    return { name: "workerd-health", ok: true, detail: "200" };
  } catch (error: unknown) {
    return { name: "workerd-health", ok: false, detail: describeFetchError(error) };
  }
}

async function checkDockerPing(client: DockerClient): Promise<CheckResult> {
  try {
    const { apiVersion } = await client.ping();
    const server = client.serverVersion ?? "unknown";
    return { name: "docker-ping", ok: true, detail: `api ${apiVersion} server ${server}` };
  } catch (error: unknown) {
    return { name: "docker-ping", ok: false, detail: describeFetchError(error) };
  }
}

async function checkSandboxImage(client: DockerClient, image: string): Promise<CheckResult> {
  try {
    const present = await client.inspectImage(image);
    return present
      ? { name: "sandbox-image", ok: true, detail: `present: ${image}` }
      : {
          name: "sandbox-image",
          ok: false,
          detail: `missing: ${image} — pull it or let the launcher auto-pull on first create`,
        };
  } catch (error: unknown) {
    return { name: "sandbox-image", ok: false, detail: describeFetchError(error) };
  }
}

async function checkControlNetwork(client: DockerClient, name: string): Promise<CheckResult> {
  try {
    const networks = await client.listNetworkNames();
    return networks.includes(name)
      ? { name: "control-network", ok: true, detail: name }
      : {
          name: "control-network",
          ok: false,
          detail: `missing: ${name} — launcher creates it at boot (ensureNetwork)`,
        };
  } catch (error: unknown) {
    return { name: "control-network", ok: false, detail: describeFetchError(error) };
  }
}

async function checkEgressSquid(client: DockerClient): Promise<CheckResult> {
  try {
    const info = await client.inspect(SQUID_CONTAINER_NAME);
    if (info === null) {
      return {
        name: "egress-squid",
        ok: false,
        detail: `container ${SQUID_CONTAINER_NAME} absent`,
      };
    }
    return info.running
      ? { name: "egress-squid", ok: true, detail: "running" }
      : { name: "egress-squid", ok: false, detail: `state=${info.state}` };
  } catch (error: unknown) {
    return { name: "egress-squid", ok: false, detail: describeFetchError(error) };
  }
}

async function checkLifecycleBridge(
  config: SelfHostConfig,
  fetchImpl: typeof fetch,
): Promise<CheckResult> {
  try {
    const res = await fetchImpl(`${lifecycleBridgeUrl(config)}/health`);
    if (!res.ok) {
      return { name: "lifecycle-bridge", ok: false, detail: `status ${res.status}` };
    }
    return { name: "lifecycle-bridge", ok: true, detail: "ok" };
  } catch (error: unknown) {
    return { name: "lifecycle-bridge", ok: false, detail: describeFetchError(error) };
  }
}

// Task 12 (brief Step 5): hosts that containers must dial (presigned MinIO endpoint,
// control origin) have to be container-reachable — IP literals or host.docker.internal.
// A bare hostname resolves inside the container's own DNS, not the host's — warn only.
function isContainerReachableHost(hostname: string): boolean {
  const h = hostname.replace(/^\[/u, "").replace(/\]$/u, ""); // IPv6 literals come bracketed
  if (h === "host.docker.internal") return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/u.test(h)) return true; // IPv4 literal
  if (h.includes(":")) return true; // IPv6 literal
  return false;
}

function bareHostWarn(label: string, hostname: string): string {
  return `warn: ${label} host '${hostname}' is a bare hostname — containers may not resolve it; use IP or host.docker.internal`;
}

function checkPresignOrigins(config: SelfHostConfig, sandbox: SandboxBlock): CheckResult {
  const hosts: Array<{ label: string; hostname: string }> = [
    { label: "endpoint", hostname: new URL(config.objectStorage.endpoint).hostname },
  ];
  if (sandbox.controlOrigin !== undefined) {
    hosts.push({ label: "controlOrigin", hostname: new URL(sandbox.controlOrigin).hostname });
  }
  const warns = hosts
    .filter((host) => !isContainerReachableHost(host.hostname))
    .map((host) => bareHostWarn(host.label, host.hostname));
  if (warns.length > 0) {
    return { name: "presign-origin", ok: true, detail: warns.join("; ") };
  }
  return {
    name: "presign-origin",
    ok: true,
    detail: `container-reachable: ${hosts.map((h) => h.hostname).join(", ")}`,
  };
}

// Factory defaults shipped in docker/docker-compose.yaml — public in the repo, so
// naming them in the warning leaks nothing; using them in a live deployment does.
const FACTORY_MINIO_ACCESS_KEY = "mosoo";
const FACTORY_MINIO_SECRET_KEY = "mosoosecret";

function checkCredentialHygiene(config: SelfHostConfig): CheckResult {
  if (
    config.objectStorage.accessKeyId === FACTORY_MINIO_ACCESS_KEY ||
    config.objectStorage.secretAccessKey === FACTORY_MINIO_SECRET_KEY
  ) {
    return {
      name: "credential-hygiene",
      ok: true,
      detail:
        "warn: MinIO keys are still the factory defaults — set MINIO_ACCESS_KEY/MINIO_SECRET_KEY in .env and recreate the stack",
    };
  }
  return { name: "credential-hygiene", ok: true, detail: "non-default MinIO keys" };
}

function describeFetchError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function formatZodIssues(error: unknown): string {
  if (
    error !== null &&
    typeof error === "object" &&
    "issues" in error &&
    Array.isArray((error as { issues: unknown }).issues)
  ) {
    const issues = (error as { issues: Array<{ path: Array<string | number>; message: string }> })
      .issues;
    return issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ");
  }
  return error instanceof Error ? error.message : String(error);
}
