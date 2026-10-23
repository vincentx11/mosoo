import type { SandboxBlock, SelfHostConfig } from "../config";
import { buildContainerCreateBody, buildNetworkBody, sessionNetworkName } from "./create-spec";
import { DockerClient, EngineApiError } from "./docker-client";
import { allocateSubnet, poolCapacity } from "./network-pool";

/**
 * Sandbox lifecycle bridge — launcher-hosted HTTP server in front of the Docker Engine API.
 *   GET /health                    → { ok: true }                      (token-exempt, R-P2-6)
 *   POST /sandbox                  → ensure net → create (404⇒pull+retry once) → start →
 *                                    inspect → 201; name-in-use 409 ⇒ R-P2-27 recovery:
 *                                    managed running → 200 noop, managed stopped → start
 *                                    (R-P3-ADOPT: a row that exits again right after start
 *                                    is force-removed so the race-retry leg creates fresh) →
 *                                    200, same body shape; concurrent same-sandboxId POSTs
 *                                    share one provisioning run (R-P3-SINGLEFLIGHT).
 *                                    D1 fix 2026-11-05: no control-net join — it stole the
 *                                    default route and bypassed source-matched egress
 *                                    enforcement (sandbox-network-followups §置顶).
 *   GET /sandbox                   → { sandboxes: [{sandboxId,state}] }
 *   GET /sandbox/:id               → label-first inspect → { exists, running, state, … }
 *   POST /sandbox/:id/stop         → best-effort stop
 *   DELETE /sandbox/:id            → stop → remove(force, R-P2-22) → removeNetwork(session net), idempotent
 *   POST /sandbox/:id/daemon       → exec-proxy transport (spec §2.5 fallback): in-container
 *                                    curl against the sandbox daemon on 127.0.0.1:daemonPort,
 *                                    request body spooled into /tmp via the container
 *                                    archive API (R-P2-34) and read back with
 *                                    curl --data-binary @file, daemon status+body passed
 *                                    through verbatim
 *   GET  /sandbox/:id/archive        → R-P2-36 host-mediated backup byte leg: read one file
 *                                    out of the container via the engine archive API; 200 raw
 *                                    bytes (application/octet-stream), engine 404 ⇒ 404
 *   PUT  /sandbox/:id/archive        → R-P2-36 restore byte leg: body = raw bytes, written
 *                                    into ?path= dir as ?name= via the archive API; 204
 * Every route except /health is guarded by x-mosoo-selfhost-token (R-P2-6).
 */
export type SandboxLifecycleBridge = {
  /** Live base URL (equals lifecycleBridgeUrl(cfg) when the configured port is fixed). */
  url: string;
  stop(): void;
  handle: (request: Request) => Promise<Response>;
};

type BridgeDeps = { client?: DockerClient };

// curl -w template pinned by the brief; the response tail carries `\n__MOSOO:<code>`.
const CURL_WRITE_OUT = "\n__MOSOO:%{http_code}";
const STATUS_MARKER = "\n__MOSOO:";

export function startSandboxLifecycleBridge(
  cfg: SelfHostConfig,
  deps: BridgeDeps = {},
): SandboxLifecycleBridge {
  const sandbox = cfg.sandbox;
  if (sandbox === undefined) {
    throw new Error("lifecycle bridge requested but config.sandbox is absent");
  }
  const client =
    deps.client ??
    new DockerClient({ endpoint: sandbox.docker.endpoint, apiVersion: sandbox.docker.apiVersion });
  const handle = createLifecycleHandler(cfg.internalToken, sandbox, client);
  // Same in-process Bun.serve pattern as the email bridge (loopback by default).
  const server = Bun.serve({
    hostname: sandbox.lifecycleBridge.host,
    port: sandbox.lifecycleBridge.port,
    fetch: handle,
  });
  return {
    url: `http://${sandbox.lifecycleBridge.host}:${server.port}`,
    stop(): void {
      void server.stop(true);
    },
    handle,
  };
}

// Session bridge creation with explicit /24 allocation from the configured address pool
// (sandbox-network-design.md §5/§4.4). Docker's own allocator is bypassed by pinning
// IPAM.Config[0].Subnet; exhaustion fails loudly — never silently falls back. Two racing
// provisions can pick the same /24: the engine answers 409 "Pool overlaps…", and we skip
// that candidate and retry with the next one, so a session never fails on the race.
export async function ensureSessionNetwork(
  client: DockerClient,
  sandbox: SandboxBlock,
  net: string,
): Promise<void> {
  const pool = sandbox.sessionNetworkPool;
  const used = (await client.listNetworksWithSubnets()).flatMap((row) => row.subnets);
  const skipped: string[] = [];
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const subnet = allocateSubnet(pool, [...used, ...skipped]);
    if (subnet === null) {
      throw new Error(
        `session network pool ${pool} exhausted — capacity ${poolCapacity(pool)} /24 bridges; widen MOSOO_SESSION_NETWORK_POOL or lower concurrency`,
      );
    }
    try {
      await client.ensureNetwork(net, buildNetworkBody(net, subnet));
      return;
    } catch (error) {
      if (
        error instanceof EngineApiError &&
        error.status >= 400 &&
        /overlap|exhaust|pool/i.test(error.message)
      ) {
        skipped.push(subnet);
        continue;
      }
      throw error;
    }
  }
  throw new Error(
    `session network ${net}: no free /24 in pool ${pool} after 16 allocation retries`,
  );
}

/**
 * Startup GC (spec §3.1/§2.4): delete `mosoo-sbx-*` session networks with zero attached
 * containers — crash windows and torn-down sandboxes must not leak internal bridges.
 * Returns the number of networks removed.
 */
export async function reconcileSandboxNets(
  client: DockerClient,
  sandbox: SandboxBlock,
): Promise<number> {
  const names = await client.listNetworkNames();
  let removed = 0;
  for (const name of names) {
    if (!name.startsWith(sandbox.sessionNetworkPrefix)) continue;
    if ((await client.listNetworkAttachments(name)).length > 0) continue;
    await client.removeNetwork(name);
    removed += 1;
  }
  return removed;
}

function createLifecycleHandler(
  internalToken: string,
  sandbox: SandboxBlock,
  client: DockerClient,
): (request: Request) => Promise<Response> {
  // R-P3-SINGLEFLIGHT: one in-flight provisioning per sandboxId, scoped to this bridge
  // instance (tests start a fresh bridge per case — the map never leaks across runs).
  const provisioning = new Map<string, Promise<Response>>();
  return async (request: Request): Promise<Response> => {
    const path = new URL(request.url).pathname;

    // R-P2-6: /health is the only token-exempt route.
    if (request.method === "GET" && path === "/health") {
      return Response.json({ ok: true });
    }
    // Same comparison idiom as the email bridge (plain !== against cfg.internalToken).
    if (request.headers.get("x-mosoo-selfhost-token") !== internalToken) {
      return Response.json({ error: "unauthorized" }, { status: 401 });
    }

    const startedAt = Date.now();
    try {
      return await route(request, path, sandbox, client, provisioning);
    } catch (error) {
      if (error instanceof ResponseError) {
        return Response.json({ error: error.message }, { status: error.status });
      }
      // R-P2-49(2): unexpected failures used to return {error: message} silently — the RUN-4
      // turn-2 500 left the launcher log mute and proved unreproducible. Log one line so any
      // recurrence self-identifies server-side. Method + pathname + elapsed + error text/stack
      // only: headers and the x-mosoo-selfhost-token must NEVER reach the log (R-P2-6 lineage).
      // Elapsed was added after the 2026-10-28 incident: a stackless "The operation timed out."
      // line could not be told apart from a mid-flight abort without cross-reading proxy logs.
      const message = error instanceof Error ? error.message : String(error);
      const stack = error instanceof Error && error.stack !== undefined ? `\n${error.stack}` : "";
      console.error(
        `lifecycle-bridge: ${request.method} ${path} failed after ${Date.now() - startedAt}ms: ${message}${stack}`,
      );
      return Response.json({ error: message }, { status: 500 });
    }
  };
}

async function route(
  request: Request,
  path: string,
  sandbox: SandboxBlock,
  client: DockerClient,
  provisioning: Map<string, Promise<Response>>,
): Promise<Response> {
  if (path === "/sandbox") {
    if (request.method === "GET") return await listSandboxes(client);
    if (request.method === "POST")
      return await createSandbox(request, sandbox, client, provisioning);
    return notFound();
  }
  const idMatch = /^\/sandbox\/([^/]+)$/.exec(path);
  if (idMatch !== null) {
    const sandboxId = decodeURIComponent(idMatch[1]!);
    if (request.method === "GET") return await getSandbox(sandboxId, sandbox, client);
    if (request.method === "DELETE") return await deleteSandbox(sandboxId, sandbox, client);
    return notFound();
  }
  const stopMatch = /^\/sandbox\/([^/]+)\/stop$/.exec(path);
  if (stopMatch !== null && request.method === "POST") {
    return await stopSandbox(decodeURIComponent(stopMatch[1]!), client);
  }
  const daemonMatch = /^\/sandbox\/([^/]+)\/daemon$/.exec(path);
  if (daemonMatch !== null && request.method === "POST") {
    return await daemonProxy(decodeURIComponent(daemonMatch[1]!), request, sandbox, client);
  }
  // R-P2-36: host-mediated archive byte legs for the backup/restore chain. Raw bodies and
  // status codes only — these routes must never carry the daemon pass-through envelope.
  const archiveMatch = /^\/sandbox\/([^/]+)\/archive$/.exec(path);
  if (archiveMatch !== null) {
    const sandboxId = decodeURIComponent(archiveMatch[1]!);
    if (request.method === "GET") return await getArchive(sandboxId, request, client);
    if (request.method === "PUT") return await putArchive(sandboxId, request, client);
    return notFound();
  }
  return notFound();
}

async function listSandboxes(client: DockerClient): Promise<Response> {
  const rows = await client.listManaged();
  return Response.json({
    sandboxes: rows.map((row) => ({ sandboxId: row.sandboxId, state: row.state })),
  });
}

async function createSandbox(
  request: Request,
  sandbox: SandboxBlock,
  client: DockerClient,
  provisioning: Map<string, Promise<Response>>,
): Promise<Response> {
  const input = await readJsonObject(request);
  if (input === null)
    return Response.json({ error: "body must be a JSON object" }, { status: 400 });
  const sandboxId = input["sandboxId"];
  if (typeof sandboxId !== "string" || sandboxId === "") {
    return Response.json({ error: "sandboxId is required" }, { status: 400 });
  }

  // R-P3-SINGLEFLIGHT (Mac PoC 2026-10-22): attachment-bearing messages fire the prewarm leg
  // and the inline-dispatch prepareRun leg within seconds — two POST /sandbox for one
  // sandboxId — and the raw race fed the recovery branch half-dead adopt rows (403
  // endpoint-exists / 409 not-running chains ⇒ runtime.provision_failed). Concurrent
  // requests join the in-flight run; each returns its own clone (memory-backed bodies, so
  // cloning is safe). A flight error surfaces identically to every joiner — the same 500 a
  // lone request used to get. The finally-guard compares THIS flight before evicting, so a
  // late cleanup can never drop a successor's run.
  const inflight = provisioning.get(sandboxId);
  if (inflight !== undefined) return (await inflight).clone();
  const flight = provisionSandbox(sandboxId, sandbox, client);
  provisioning.set(sandboxId, flight);
  try {
    const response = await flight;
    return response.clone();
  } finally {
    if (provisioning.get(sandboxId) === flight) provisioning.delete(sandboxId);
  }
}

async function provisionSandbox(
  sandboxId: string,
  sandbox: SandboxBlock,
  client: DockerClient,
): Promise<Response> {
  // R-P2-20/R-P2-39: routed bridge, ICC-off (buildNetworkBody) — plus an explicit /24 from
  // the session address pool (ensureSessionNetwork); teardown still drops the net = returns it.
  const net = sessionNetworkName(sandbox, sandboxId);
  await ensureSessionNetwork(client, sandbox, net);
  // `mosoo-sandbox-<id>` is the engine container name only; session association lives in the
  // body Labels (SANDBOX_MANAGED_LABEL/SANDBOX_ID_LABEL — buildContainerCreateBody sets them).
  // Task 6: 404 from createContainer ⇒ image absent — pull once, retry create once.
  // A second failure propagates; 404s from the other steps are NOT pulled around.
  const createBody = buildContainerCreateBody(sandbox, sandboxId);
  const containerName = `mosoo-sandbox-${sandboxId}`;

  // One create leg including the Task 6 pull-around and the R-P2-27 409 recovery branch.
  // Extracted (DRY) because R-P2-49(4) runs it up to twice; discrimination stays status-based.
  type CreateAttempt =
    | { kind: "response"; response: Response } // created (201) or R-P2-27 recovered (200)
    | { kind: "race409"; error: unknown }; // 409 with nothing adoptable — the retry decision input

  // Attempt params come from the enclosing provisionSandbox arguments — the old
  // unknown→string-narrowing parameter is gone with the body split (sandboxId is `string` here).
  async function attemptCreate(): Promise<CreateAttempt> {
    let containerId: string;
    try {
      try {
        containerId = await client.createContainer(createBody, containerName);
      } catch (error) {
        if (!isEngineStatus(error, 404)) throw error;
        await client.pull(sandbox.image);
        containerId = await client.createContainer(createBody, containerName);
      }
    } catch (error) {
      // R-P2-27: create-name-in-use (409) means a container for this sandboxId already exists —
      // the endpoint owes ensure semantics, not a create failure. Status-based discrimination
      // only (R-P2-21); every other engine error propagates unchanged. A 409 from the retried
      // create after a pull diverts here too (the inner catch re-throws non-404s).
      if (!isEngineStatus(error, 409)) throw error;
      const recovered = await recoverSandbox(sandboxId, client, net);
      if (recovered === null) {
        // R-P2-49(4): name held by a row not (yet) adoptable — hand the 409 to the race-retry
        // below instead of rethrowing straight away.
        return { kind: "race409", error };
      }
      return { kind: "response", response: recovered };
    }
    await client.start(containerId);
    // No control-net join here (D1 fix 2026-11-05): the session container stays single-homed
    // on its own bridge, so its default route is the session gateway and source-matched
    // egress rules actually bite. The driver dials controlOrigin through the host-published
    // port; both daemon transports are covered (direct → sessionIp, exec-proxy → engine exec).
    const info = await client.inspect(containerId);
    return {
      kind: "response",
      response: Response.json(
        { containerId, sessionIp: info?.networks[net]?.ipAddress ?? "" },
        { status: 201 },
      ),
    };
  }

  const first = await attemptCreate();
  if (first.kind === "response") return first.response;
  // R-P2-49(4) — HYPOTHESIS-DRIVEN hardening (not a proven root cause; the RUN-4 500 was not
  // reproducible): on macOS Docker Desktop, a force-remove can release the DELETE answer before
  // the engine frees the container name. create then 409s while recoverSandbox still sees
  // nothing (empty list, or the row vanishes between list and inspect). Wait 250ms for the lag
  // and retry the create leg ONCE. A second null recovery rethrows the fresh engine 409 exactly
  // as the single-attempt code did; no other engine error ever reaches this path. Parts 2+3 make
  // any non-race recurrence self-identifying in the logs.
  await new Promise((resolve) => setTimeout(resolve, 250));
  const second = await attemptCreate();
  if (second.kind === "response") return second.response;
  throw second.error; // name held by a non-managed container — not ours to adopt, rethrow honestly
}

async function removeQuietly(containerId: string, client: DockerClient): Promise<void> {
  try {
    await client.remove(containerId, { force: true });
  } catch (error) {
    if (!isEngineStatus(error, 404)) throw error; // already gone — the cleanup goal is met
  }
}

/**
 * R-P2-27 idempotent-ensure branch for a name-in-use 409. Running ⇒ 200 noop. Stopped ⇒
 * start; the session net was already ensured at the call site, covering the
 * container-present/net-vanished window. Post-start the re-inspect must show RUNNING:
 * a row that exits again is a corpse (R-P3-ADOPT, Mac PoC 2026-10-22 — the adopted container
 * died within seconds and poisoned the next daemon-proxy leg with 409 "is not running").
 * It is our own managed row, so force-remove it and report null: the caller's race-retry leg
 * then creates a fresh container instead of returning 200 over a corpse. null otherwise also
 * means no managed row to adopt (or it vanished), and the caller rethrows the original 409.
 * Body shape is the create path's {containerId, sessionIp}; status 200 marks "recovered,
 * not created". A legacy row may still carry the pre-D1-fix control-net attachment — start
 * preserves it and enforcement re-closes when the container is next recreated; nothing
 * re-attaches here anymore (D1 fix 2026-11-05).
 */
async function recoverSandbox(
  sandboxId: string,
  client: DockerClient,
  net: string,
): Promise<Response | null> {
  const rows = await client.listManaged(sandboxId);
  if (rows.length === 0) return null;
  const containerId = rows[0]!.containerId;
  let info = await client.inspect(containerId);
  if (info === null) return null; // vanished between list and inspect — same rethrow path
  if (!info.running) {
    await client.start(containerId);
    info = await client.inspect(containerId);
    if (info === null || !info.running) {
      await removeQuietly(containerId, client);
      return null;
    }
  }
  return Response.json(
    { containerId, sessionIp: info.networks[net]?.ipAddress ?? "" },
    { status: 200 },
  );
}

async function getSandbox(
  sandboxId: string,
  sandbox: SandboxBlock,
  client: DockerClient,
): Promise<Response> {
  const rows = await client.listManaged(sandboxId);
  if (rows.length === 0) return Response.json({ exists: false });
  const containerId = rows[0]!.containerId;
  const info = await client.inspect(containerId);
  if (info === null) return Response.json({ exists: false }); // vanished between list and inspect
  const net = sessionNetworkName(sandbox, sandboxId);
  return Response.json({
    exists: true,
    running: info.running,
    state: info.state,
    containerId,
    sessionIp: info.networks[net]?.ipAddress ?? "",
    controlIp: info.networks[sandbox.controlNetwork]?.ipAddress ?? "",
  });
}

async function stopSandbox(sandboxId: string, client: DockerClient): Promise<Response> {
  const rows = await client.listManaged(sandboxId);
  if (rows.length === 0) return Response.json({ stopped: false });
  const containerId = rows[0]!.containerId;
  try {
    await client.stop(containerId);
  } catch (error) {
    if (isEngineStatus(error, 404)) return Response.json({ stopped: false });
    throw error;
  }
  return Response.json({ stopped: true });
}

async function deleteSandbox(
  sandboxId: string,
  sandbox: SandboxBlock,
  client: DockerClient,
): Promise<Response> {
  const rows = await client.listManaged(sandboxId);
  let removed = false;
  if (rows.length > 0) {
    const containerId = rows[0]!.containerId;
    try {
      await client.stop(containerId); // best-effort: teardown must reach remove
    } catch {
      // ignored on purpose — remove below is the authoritative step; non-404 removes still surface
    }
    try {
      // R-P2-22: force remove — closes the running⇒409 hazard if stop's best-effort leg failed.
      await client.remove(containerId, { force: true });
      removed = true;
    } catch (error) {
      if (!isEngineStatus(error, 404)) throw error; // already gone ⇒ idempotent success
    }
  }
  // Always attempt the session-net teardown: covers the crash window where the container
  // is gone but its net survived; removeNetwork itself swallows 404. reconcile at boot backs this up.
  await client.removeNetwork(sessionNetworkName(sandbox, sandboxId));
  return Response.json({ removed });
}

async function daemonProxy(
  sandboxId: string,
  request: Request,
  sandbox: SandboxBlock,
  client: DockerClient,
): Promise<Response> {
  const rows = await client.listManaged(sandboxId);
  if (rows.length === 0) {
    return Response.json({ error: `sandbox ${sandboxId} not found` }, { status: 502 });
  }
  const containerId = rows[0]!.containerId;

  const input = await readJsonObject(request);
  if (input === null)
    return Response.json({ error: "body must be a JSON object" }, { status: 400 });
  const method = input["method"];
  const path = input["path"];
  const headers = input["headers"];
  const body = input["body"];
  if (typeof method !== "string" || !/^[A-Za-z]+$/.test(method)) {
    return Response.json({ error: "method must be an HTTP token" }, { status: 400 });
  }
  if (typeof path !== "string" || !path.startsWith("/")) {
    return Response.json({ error: "path must start with /" }, { status: 400 });
  }
  if (headers !== undefined && headers !== null && typeof headers !== "object") {
    return Response.json({ error: "headers must be an object" }, { status: 400 });
  }

  // Argv goes straight to exec (no shell): header/body values need no shell quoting.
  const argv: string[] = [
    "curl",
    "-sS",
    "-X",
    method.toUpperCase(),
    "-o",
    "-",
    "-w",
    CURL_WRITE_OUT,
  ];
  if (headers !== undefined && headers !== null) {
    for (const [name, value] of Object.entries(headers as Record<string, unknown>)) {
      argv.push("-H", `${name}: ${String(value)}`);
    }
  }
  // R-P2-34 (supersedes R-P2-19): exec-start stdin is rejected by real engines — spool the
  // body into /tmp through the archive API and point curl at the file. The spool path stays
  // a plain argv token (no wrapping shell), preserving this route's injection freedom.
  let spool: string | undefined;
  if (body !== undefined && body !== null) {
    const bodyText = typeof body === "string" ? body : JSON.stringify(body);
    const spoolName = `mosoo-stdin-${crypto.randomUUID()}`;
    spool = `/tmp/${spoolName}`;
    await client.putFile(containerId, "/tmp", spoolName, bodyText);
    argv.push("--data-binary", `@${spool}`);
  }
  argv.push(`http://127.0.0.1:${sandbox.daemonPort}${path}`);

  try {
    const result = await client.exec(containerId, argv);
    if (result.exitCode !== 0) {
      return Response.json(
        { error: `daemon request failed: curl exit ${result.exitCode}`, stderr: result.stderr },
        { status: 502 },
      );
    }
    const parsed = parseDaemonResponse(result.stdout);
    if (parsed === null || parsed.status < 200 || parsed.status > 599) {
      return Response.json(
        { error: "daemon response status marker missing or invalid" },
        { status: 502 },
      );
    }
    // Pass-through: the worker sees the daemon's exact status + body (spec §2.5 fallback).
    const nullBodyStatus = parsed.status === 204 || parsed.status === 304;
    return new Response(nullBodyStatus ? null : parsed.body, {
      status: parsed.status,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  } finally {
    if (spool !== undefined) {
      try {
        // best-effort: an exec throw here must never mask the primary response or error
        await client.exec(containerId, ["rm", "-f", spool]);
      } catch {
        // ignored on purpose — /tmp in a disposable sandbox; R-P2-34 cleanup is not primary
      }
    }
  }
}

// R-P2-36: shared container resolution for the archive routes. A missing managed row is a
// plain "not found" (there is no container whose archive could be read or written) — unlike
// the daemon proxy's 502 transport framing, these legs address the sandbox itself.
async function resolveArchiveContainer(
  sandboxId: string,
  client: DockerClient,
): Promise<string | null> {
  const rows = await client.listManaged(sandboxId);
  return rows.length === 0 ? null : rows[0]!.containerId;
}

function badRequest(message: string): Response {
  return Response.json({ error: message }, { status: 400 });
}

async function getArchive(
  sandboxId: string,
  request: Request,
  client: DockerClient,
): Promise<Response> {
  const query = new URL(request.url).searchParams;
  const archivePath = query.get("path");
  if (archivePath === null || !archivePath.startsWith("/")) {
    return badRequest("path must be an absolute container path");
  }
  const containerId = await resolveArchiveContainer(sandboxId, client);
  if (containerId === null) return notFound();
  try {
    const bytes = await client.getArchiveBytes(containerId, archivePath);
    return new Response(bytes, {
      status: 200,
      headers: { "content-type": "application/octet-stream" },
    });
  } catch (error) {
    // R-P2-21: the engine's 404 (missing file) surfaces as the bridge's 404 by status only.
    if (isEngineStatus(error, 404)) return notFound();
    throw error;
  }
}

async function putArchive(
  sandboxId: string,
  request: Request,
  client: DockerClient,
): Promise<Response> {
  const query = new URL(request.url).searchParams;
  const dirPath = query.get("path");
  const name = query.get("name");
  if (dirPath === null || !dirPath.startsWith("/")) {
    return badRequest("path must be an absolute container directory");
  }
  if (name === null || name === "" || name.includes("/")) {
    return badRequest("name must be a non-empty basename without /");
  }
  const containerId = await resolveArchiveContainer(sandboxId, client);
  if (containerId === null) return notFound();
  const contents = new Uint8Array(await request.arrayBuffer());
  try {
    await client.putFileBytes(containerId, dirPath, name, contents);
  } catch (error) {
    if (isEngineStatus(error, 404)) return notFound();
    throw error;
  }
  return new Response(null, { status: 204 });
}

function parseDaemonResponse(stdout: string): { status: number; body: string } | null {
  const idx = stdout.lastIndexOf(STATUS_MARKER);
  if (idx === -1) return null;
  const status = Number.parseInt(stdout.slice(idx + STATUS_MARKER.length).trim(), 10);
  if (!Number.isFinite(status)) return null;
  return { status, body: stdout.slice(0, idx) };
}

// R-P2-21: status-based discrimination only — never match error message text.
function isEngineStatus(error: unknown, status: number): boolean {
  return error instanceof EngineApiError && error.status === status;
}

async function readJsonObject(request: Request): Promise<Record<string, unknown> | null> {
  let input: unknown;
  try {
    input = await request.json();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ResponseError(`invalid JSON: ${message}`, 400);
  }
  if (typeof input !== "object" || input === null || Array.isArray(input)) return null;
  return input as Record<string, unknown>;
}

// Internal 4xx signal that bypasses the route-level 500 catch (message → 400 body).
class ResponseError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "ResponseError";
    this.status = status;
  }
}

function notFound(): Response {
  return Response.json({ error: "not found" }, { status: 404 });
}
