import { SANDBOX_ID_LABEL, SANDBOX_MANAGED_LABEL } from "./create-spec";
import { engineFetch } from "./engine-http";

export type DockerInspect = {
  containerId: string;
  state: string;
  running: boolean;
  networks: Record<string, { ipAddress: string }>;
};

export type DockerClientOptions = {
  /** "/var/run/docker.sock" (unix fetch) or "tcp://host:port" (http). */
  endpoint: string;
  /** cfg floor, e.g. "v1.43" — R-P2-16 negotiates down to the server value. */
  apiVersion: string;
  fetchImpl?: typeof fetch;
};

type UnixCapableRequestInit = RequestInit & { unix?: string };

// R-P2-21: every non-2xx failure carries the numeric HTTP status so callers can branch on it
// (the lifecycle bridge's 404 idempotency depends on this) — never match error message text.
export class EngineApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "EngineApiError";
    this.status = status;
  }
}

// R-P2-16: numeric min on [major, minor] after stripping a leading "v".
// Server missing/blank ApiVersion => fall back to cfg floor.
function normalizeApiVersion(value: string): string {
  return value.replace(/^v/, "");
}

function minApiVersion(cfg: string, server: string | undefined): string {
  const c = normalizeApiVersion(cfg);
  if (server === undefined || server === "") return c;
  const s = normalizeApiVersion(server);
  const [cMajor, cMinor] = parseVersionPair(c);
  const [sMajor, sMinor] = parseVersionPair(s);
  if (sMajor !== cMajor) return sMajor < cMajor ? s : c;
  return sMinor <= cMinor ? s : c;
}

function parseVersionPair(value: string): [number, number] {
  const parts = value.split(".");
  return [Number(parts[0] ?? "0"), Number(parts[1] ?? "0")];
}

// Task 6 pull: image-ref tag split — see DockerClient.pull for the rule.
function splitImageRef(ref: string): { fromImage: string; tag: string } {
  const lastSlash = ref.lastIndexOf("/");
  const lastColon = ref.lastIndexOf(":");
  if (lastColon > lastSlash) {
    return { fromImage: ref.slice(0, lastColon), tag: ref.slice(lastColon + 1) };
  }
  return { fromImage: ref, tag: "latest" };
}

// Docker stream multiplexing (non-Tty exec attach): header = [stream, 0,0,0, size BE32].
// R-P2-21: one streaming TextDecoder per channel so a multi-byte character split across a
// frame boundary survives (final flush() once the walk ends).
function demultiplexStream(buffer: ArrayBuffer): { stdout: string; stderr: string } {
  const view = new DataView(buffer);
  const stdoutDecoder = new TextDecoder();
  const stderrDecoder = new TextDecoder();
  let stdout = "";
  let stderr = "";
  let offset = 0;
  while (offset + 8 <= buffer.byteLength) {
    const streamType = view.getUint8(offset);
    const size = view.getUint32(offset + 4, false);
    const payloadStart = offset + 8;
    const payloadEnd = Math.min(payloadStart + size, buffer.byteLength);
    const payload = new Uint8Array(buffer, payloadStart, payloadEnd - payloadStart);
    if (streamType === 1) stdout += stdoutDecoder.decode(payload, { stream: true });
    else if (streamType === 2) stderr += stderrDecoder.decode(payload, { stream: true });
    offset = payloadStart + size;
  }
  stdout += stdoutDecoder.decode();
  stderr += stderrDecoder.decode();
  return { stdout, stderr };
}

// R-P2-34: bodies reach containers through the archive API (PUT .../archive?path=...), which
// takes a plain tar — no exec-start stdin (real engines reject non-hijacked octet-stream
// bodies; hijack is impossible over fetch). Minimal single-entry ustar builder, no new deps:
// 512-byte header (name, octal fields, typeflag '0', "ustar" magic v00, checksum over the
// header with the checksum field itself as spaces) + contents padded to 512 + one zero
// trailer block, total padded to whole records. Go's archive/tar (Docker's extractor) reads
// a zero block then clean EOF; the decoder-side test asserts exactly one entry survives.
function buildTar(fileName: string, contents: Uint8Array): Uint8Array<ArrayBuffer> {
  const enc = new TextEncoder();
  const nameBytes = enc.encode(fileName);
  if (nameBytes.length > 100) {
    // ustar name field is 100 bytes and we emit no prefix — fail loudly instead of truncating
    // (the bridge's "mosoo-stdin-<uuid>" is 48 ASCII bytes, far inside the limit).
    throw new Error(`putFile: fileName exceeds the 100-byte ustar name field: ${fileName}`);
  }
  const padded = Math.ceil(contents.length / 512) * 512;
  // length-constructed → already Uint8Array<ArrayBuffer> (explicit generic on the ctor call
  // would bind the buffer-wrapping overload in tsc 6.0's lib).
  const out = new Uint8Array(512 + padded + 512);
  const header = out.subarray(0, 512);
  header.set(nameBytes, 0);
  const octal = (value: number, width: number) => value.toString(8).padStart(width, "0");
  header.set(enc.encode(`${octal(0o644, 7)}\0`), 100); // mode
  header.set(enc.encode(`${octal(0, 7)}\0`), 108); // uid
  header.set(enc.encode(`${octal(0, 7)}\0`), 116); // gid
  header.set(enc.encode(`${octal(contents.length, 11)}\0`), 124); // size
  header.set(enc.encode(`${octal(Math.floor(Date.now() / 1000), 11)}\0`), 136); // mtime
  header.set(enc.encode("        "), 148); // checksum field as spaces for the sum pass
  header[156] = 0x30; // typeflag '0' — regular file
  header.set(enc.encode("ustar\0"), 257); // magic
  header.set(enc.encode("00"), 263); // version
  let sum = 0;
  for (const byte of header) sum += byte;
  header.set(enc.encode(`${octal(sum, 6)}\0 `), 148); // 6-digit octal + NUL + space
  out.set(contents, 512);
  return out;
}

// R-P2-36: the inverse of buildTar — minimal local ustar reader for the archive API's
// single-file GET response (512-byte header; magic "ustar\0"@257; name NUL-terminated in the
// 100-byte field; octal size @124 width 11; typeflag '0' @156; contents from offset 512).
// An all-zero block after the entry is the trailer; any further non-zero entry is rejected
// loudly — the backup chain only ever exchanges single-file archives, and a multi-entry
// response is foreign data we must not silently truncate. No new dependencies.
function readSingleFileTar(
  buffer: Uint8Array<ArrayBuffer>,
  context: string,
): Uint8Array<ArrayBuffer> {
  const dec = new TextDecoder();
  if (buffer.byteLength < 512) {
    throw new Error(`getArchiveBytes ${context}: archive shorter than one 512-byte header`);
  }
  const header = buffer.subarray(0, 512);
  if (dec.decode(header.subarray(257, 263)) !== "ustar\0") {
    throw new Error(`getArchiveBytes ${context}: not a ustar archive (bad magic)`);
  }
  const nameField = header.subarray(0, 100);
  const nameEnd = nameField.indexOf(0);
  if (nameEnd === -1) {
    throw new Error(`getArchiveBytes ${context}: entry name overflows the 100-byte name field`);
  }
  const sizeField = dec.decode(header.subarray(124, 135)).split("\0")[0]!.trim();
  const size = Number.parseInt(sizeField, 8);
  // finite, non-negative, and fully present in the buffer (header + contents) — malformed ⇒ loud.
  if (!Number.isSafeInteger(size) || size < 0 || size > buffer.byteLength - 512) {
    throw new Error(`getArchiveBytes ${context}: malformed entry size "${sizeField}"`);
  }
  const typeflag = String.fromCharCode(header[156]!);
  if (typeflag !== "0") {
    throw new Error(
      `getArchiveBytes ${context}: entry '${dec.decode(nameField.subarray(0, nameEnd))}' is not a regular file (typeflag ${typeflag})`,
    );
  }
  const contents = buffer.slice(512, 512 + size);
  const nextBlock = 512 + Math.ceil(size / 512) * 512;
  if (
    nextBlock + 512 <= buffer.byteLength &&
    !buffer.subarray(nextBlock, nextBlock + 512).every((byte) => byte === 0)
  ) {
    throw new Error(`getArchiveBytes ${context}: unexpected archive entry count (expected 1)`);
  }
  return contents;
}

export class DockerClient {
  /** ServerVersion from GET /version after negotiation — for doctor display. */
  public serverVersion: string | undefined = undefined;

  readonly #base: string;
  readonly #unixPath: string | undefined;
  readonly #cfgApiVersion: string;
  readonly #fetchImpl: typeof fetch;
  #prefix = "";
  #effectiveApiVersion: string | undefined = undefined;
  #negotiation: Promise<void> | undefined = undefined;

  // R-P3-SOCK: keep this method set in sync with the docker-proxy allow-list in
  // docker/docker-compose.yaml — a new API group (volumes/system/…) 403s at runtime.
  constructor(opts: DockerClientOptions) {
    if (opts.endpoint.startsWith("tcp://")) {
      this.#base = `http://${opts.endpoint.slice("tcp://".length)}`;
      this.#unixPath = undefined;
    } else {
      // http-over-unix: Bun fetch `unix` option; URL base stays http://localhost.
      this.#base = "http://localhost";
      this.#unixPath = opts.endpoint;
    }
    this.#cfgApiVersion = opts.apiVersion;
    // LIVE-INCIDENT-2026-10-28: default off global fetch onto engineFetch — Bun's fetch caps a
    // pending response at 300s, which silently killed minutes-long exec/archive legs. Tests and
    // other callers can still inject their own implementation.
    this.#fetchImpl = opts.fetchImpl ?? engineFetch;
  }

  async ping(): Promise<{ apiVersion: string }> {
    await this.#ensureNegotiated();
    return { apiVersion: `v${this.#effectiveApiVersion ?? ""}` };
  }

  // R-P2-20: absent createBody keeps the plain {Name, Driver:"bridge"} shape (back-compat);
  // mosoo-owned session/control nets must pass buildNetworkBody(name) (routed, ICC-off retained — R-P2-39).
  async ensureNetwork(name: string, createBody?: Record<string, unknown>): Promise<void> {
    const get = await this.#request(`/networks/${encodeURIComponent(name)}`);
    if (get.status === 404) {
      const create = await this.#request("/networks/create", {
        method: "POST",
        body: JSON.stringify(createBody ?? { Name: name, Driver: "bridge" }),
      });
      if (!create.ok) {
        throw new EngineApiError(
          `docker network create ${name} failed: HTTP ${create.status} ${await create.text()}`,
          create.status,
        );
      }
      return;
    }
    if (!get.ok) {
      throw new EngineApiError(
        `docker network inspect ${name} failed: HTTP ${get.status} ${await get.text()}`,
        get.status,
      );
    }
  }

  async removeNetwork(name: string): Promise<void> {
    const res = await this.#request(`/networks/${encodeURIComponent(name)}`, { method: "DELETE" });
    if (res.status === 404) return; // already gone — idempotent teardown
    if (!res.ok) {
      throw new EngineApiError(
        `docker network rm ${name} failed: HTTP ${res.status} ${await res.text()}`,
        res.status,
      );
    }
  }

  async listNetworkNames(): Promise<string[]> {
    const res = await this.#request("/networks");
    if (!res.ok)
      throw new EngineApiError(
        `docker network ls failed: HTTP ${res.status} ${await res.text()}`,
        res.status,
      );
    const rows = (await res.json()) as { Name?: string }[];
    return rows.map((row) => row.Name ?? "");
  }

  // Session address pool (sandbox-network-design.md §5): each network's IPv4 subnets as
  // declared in its IPAM config, so allocation knows what is taken. IPv6 and missing
  // entries are skipped — the pool is IPv4-only.
  async listNetworksWithSubnets(): Promise<{ name: string; subnets: string[] }[]> {
    const res = await this.#request("/networks");
    if (!res.ok)
      throw new EngineApiError(
        `docker network ls failed: HTTP ${res.status} ${await res.text()}`,
        res.status,
      );
    const rows = (await res.json()) as {
      Name?: string;
      IPAM?: { Config?: { Subnet?: string }[] };
    }[];
    return rows.map((row) => ({
      name: row.Name ?? "",
      subnets: (row.IPAM?.Config ?? [])
        .map((cfg) => cfg.Subnet ?? "")
        .filter((subnet) => /^\d/.test(subnet)),
    }));
  }

  async listNetworkAttachments(name: string): Promise<string[]> {
    const res = await this.#request(`/networks/${encodeURIComponent(name)}`);
    if (!res.ok) {
      throw new EngineApiError(
        `docker network inspect ${name} failed: HTTP ${res.status} ${await res.text()}`,
        res.status,
      );
    }
    const data = (await res.json()) as { Containers?: Record<string, unknown> };
    return Object.keys(data.Containers ?? {});
  }

  async createContainer(body: Record<string, unknown>, name: string): Promise<string> {
    const res = await this.#request(`/containers/create?name=${encodeURIComponent(name)}`, {
      method: "POST",
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw new EngineApiError(
        `docker create ${name} failed: HTTP ${res.status} ${await res.text()}`,
        res.status,
      );
    }
    const data = (await res.json()) as { Id?: string };
    if (data.Id === undefined) throw new Error(`docker create ${name}: response missing Id`);
    return data.Id;
  }

  async connectNetwork(containerId: string, network: string): Promise<void> {
    const res = await this.#request(`/networks/${encodeURIComponent(network)}/connect`, {
      method: "POST",
      body: JSON.stringify({ Container: containerId }),
    });
    if (!res.ok) {
      throw new EngineApiError(
        `docker network connect ${network} ${containerId} failed: HTTP ${res.status} ${await res.text()}`,
        res.status,
      );
    }
  }

  async disconnectNetwork(containerId: string, network: string): Promise<void> {
    const res = await this.#request(`/networks/${encodeURIComponent(network)}/disconnect`, {
      method: "POST",
      body: JSON.stringify({ Container: containerId }),
    });
    if (!res.ok) {
      throw new EngineApiError(
        `docker network disconnect ${network} ${containerId} failed: HTTP ${res.status} ${await res.text()}`,
        res.status,
      );
    }
  }

  async inspect(containerIdOrName: string): Promise<DockerInspect | null> {
    const res = await this.#request(`/containers/${encodeURIComponent(containerIdOrName)}/json`);
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new EngineApiError(
        `docker inspect ${containerIdOrName} failed: HTTP ${res.status} ${await res.text()}`,
        res.status,
      );
    }
    const data = (await res.json()) as {
      Id?: string;
      State?: { Status?: string; Running?: boolean };
      NetworkSettings?: { Networks?: Record<string, { IPAddress?: string }> };
    };
    const networks: DockerInspect["networks"] = {};
    for (const [netName, net] of Object.entries(data.NetworkSettings?.Networks ?? {})) {
      networks[netName] = { ipAddress: net.IPAddress ?? "" };
    }
    return {
      containerId: data.Id ?? containerIdOrName,
      state: data.State?.Status ?? "",
      running: data.State?.Running ?? false,
      networks,
    };
  }

  async start(containerId: string): Promise<void> {
    await this.#lifecycle(
      "start",
      containerId,
      "POST",
      `/containers/${encodeURIComponent(containerId)}/start`,
    );
  }

  async stop(containerId: string): Promise<void> {
    await this.#lifecycle(
      "stop",
      containerId,
      "POST",
      `/containers/${encodeURIComponent(containerId)}/stop`,
    );
  }

  async kill(containerId: string, signal?: string): Promise<void> {
    const q = signal !== undefined ? `?signal=${encodeURIComponent(signal)}` : "";
    await this.#lifecycle(
      "kill",
      containerId,
      "POST",
      `/containers/${encodeURIComponent(containerId)}/kill${q}`,
    );
  }

  async remove(containerId: string, opts?: { force?: boolean }): Promise<void> {
    // R-P2-22: force channel — teardown of a possibly-running sandbox must not 409 past stop.
    const q = opts?.force === true ? "?force=true" : "";
    await this.#lifecycle(
      "rm",
      containerId,
      "DELETE",
      `/containers/${encodeURIComponent(containerId)}${q}`,
    );
  }

  // Task 6: image pull fallback for create-on-missing-image (404). Docker takes fromImage
  // WITHOUT the tag and the tag as a separate param — split per the brief rule: the last ':'
  // after the last '/' is the tag separator (a registry host:port colon precedes any slash);
  // no tag ⇒ "latest". Response is a JSON progress stream: drain to completion, discard.
  async pull(imageRef: string): Promise<void> {
    const { fromImage, tag } = splitImageRef(imageRef);
    const res = await this.#request(
      `/images/create?fromImage=${encodeURIComponent(fromImage)}&tag=${encodeURIComponent(tag)}`,
      { method: "POST" },
    );
    if (!res.ok) {
      // throw BEFORE draining the progress stream (controller ruling); R-P2-21 status applies.
      throw new EngineApiError(
        `docker pull ${imageRef} failed: HTTP ${res.status} ${await res.text()}`,
        res.status,
      );
    }
    await res.arrayBuffer(); // non-streaming drain: resolves only when the progress stream ends
  }

  // Task 12 (doctor): image-presence probe. GET /images/{ref}/json — 200 present, 404 absent.
  // Was HEAD until live incident 2026-10-30: the engines in the field answer HEAD with 404 even
  // when GET on the SAME path returns 200 — proven on the Linux VM directly against the
  // Docker 29.7.0 daemon socket (no proxy in between) AND on Mac Docker Desktop; HEAD-based
  // image-presence is simply not implemented there. (GET /_ping's HEAD sibling still works —
  // docker-ping is unaffected.) The inspect body is small and discarded here.
  // Ref path encoding: Docker keeps ':' raw (tag separator) and requires '/' → %2F.
  // R-P2-21: every other status is an EngineApiError carrying the numeric HTTP status.
  async inspectImage(ref: string): Promise<boolean> {
    const res = await this.#request(`/images/${ref.replaceAll("/", "%2F")}/json`);
    if (res.status === 200) return true;
    if (res.status === 404) return false;
    throw new EngineApiError(
      `docker image inspect ${ref} failed: HTTP ${res.status} ${await res.text()}`,
      res.status,
    );
  }

  async listManaged(
    sandboxId?: string,
  ): Promise<{ containerId: string; sandboxId: string; state: string }[]> {
    const labels = [`${SANDBOX_MANAGED_LABEL}=true`];
    if (sandboxId !== undefined) labels.push(`${SANDBOX_ID_LABEL}=${sandboxId}`);
    const filters = encodeURIComponent(JSON.stringify({ label: labels }));
    const res = await this.#request(`/containers/json?all=true&filters=${filters}`);
    if (!res.ok)
      throw new EngineApiError(
        `docker ps failed: HTTP ${res.status} ${await res.text()}`,
        res.status,
      );
    const rows = (await res.json()) as {
      Id?: string;
      Labels?: Record<string, string>;
      State?: string;
    }[];
    return rows.map((row) => ({
      containerId: row.Id ?? "",
      sandboxId: row.Labels?.[SANDBOX_ID_LABEL] ?? "",
      state: row.State ?? "",
    }));
  }

  // R-P2-34 (supersedes R-P2-19): no exec stdin — a real engine 400s a non-hijacked
  // octet-stream start body (task-14-live-run.log), and hijack is impossible over fetch.
  // Body payloads reach the container via putFile (archive API) instead. The plain JSON
  // start shape (Detach:false, Tty:false) and the demuxed response read stay as in R-P2-17.
  async exec(
    containerId: string,
    argv: string[],
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const create = await this.#request(`/containers/${encodeURIComponent(containerId)}/exec`, {
      method: "POST",
      body: JSON.stringify({
        AttachStdout: true,
        AttachStderr: true,
        AttachStdin: false,
        Cmd: argv,
      }),
    });
    if (!create.ok) {
      throw new EngineApiError(
        `docker exec create on ${containerId} failed: HTTP ${create.status} ${await create.text()}`,
        create.status,
      );
    }
    const { Id: execId } = (await create.json()) as { Id?: string };
    if (execId === undefined)
      throw new Error(`docker exec create on ${containerId}: response missing Id`);

    const start = await this.#request(`/exec/${encodeURIComponent(execId)}/start`, {
      method: "POST",
      body: JSON.stringify({ Detach: false, Tty: false }),
    });
    if (!start.ok) {
      throw new EngineApiError(
        `docker exec start ${execId} failed: HTTP ${start.status} ${await start.text()}`,
        start.status,
      );
    }
    const { stdout: out, stderr: err } = demultiplexStream(await start.arrayBuffer());

    const done = await this.#request(`/exec/${encodeURIComponent(execId)}/json`);
    if (!done.ok) {
      throw new EngineApiError(
        `docker exec inspect ${execId} failed: HTTP ${done.status} ${await done.text()}`,
        done.status,
      );
    }
    const { ExitCode: exitCode } = (await done.json()) as { ExitCode?: number };
    return { exitCode: exitCode ?? -1, stdout: out, stderr: err };
  }

  // R-P2-34: extract one file into the container through the documented, non-hijacked
  // archive API. 200 and 204 both mean success; everything else is an EngineApiError with
  // the numeric status (R-P2-21 — callers branch on status, never on message text).
  // R-P2-36: string facade over putFileBytes (encode→delegate) — the f1 daemonProxy spool
  // keeps its exact behavior; binary callers use putFileBytes directly.
  async putFile(
    containerId: string,
    dirPath: string,
    fileName: string,
    contents: string,
  ): Promise<void> {
    await this.putFileBytes(containerId, dirPath, fileName, new TextEncoder().encode(contents));
  }

  // R-P2-36: binary archive write — same endpoint/tar/status semantics as putFile; backs the
  // bridge's PUT /sandbox/{id}/archive route (restore bytes in, no presigned URL anywhere).
  async putFileBytes(
    containerId: string,
    dirPath: string,
    fileName: string,
    contents: Uint8Array<ArrayBuffer>,
  ): Promise<void> {
    const res = await this.#request(
      `/containers/${encodeURIComponent(containerId)}/archive?path=${encodeURIComponent(dirPath)}`,
      {
        method: "PUT",
        body: buildTar(fileName, contents),
        headers: { "content-type": "application/x-tar" },
      },
    );
    if (!res.ok) {
      throw new EngineApiError(
        `docker put ${fileName} → ${containerId}:${dirPath} failed: HTTP ${res.status} ${await res.text()}`,
        res.status,
      );
    }
  }

  // R-P2-36: read one container file back as raw bytes — GET archive hands back a single-entry
  // tar (application/x-tar); non-2xx is an EngineApiError with the numeric status, so the
  // engine's 404 for a missing file reaches the bridge as 404 (R-P2-21). Backs the backup
  // chain's upload leg: bytes leave the container through the host, never through curl.
  async getArchiveBytes(containerId: string, path: string): Promise<Uint8Array<ArrayBuffer>> {
    const res = await this.#request(
      `/containers/${encodeURIComponent(containerId)}/archive?path=${encodeURIComponent(path)}`,
    );
    if (!res.ok) {
      throw new EngineApiError(
        `docker archive read ${path} from ${containerId} failed: HTTP ${res.status} ${await res.text()}`,
        res.status,
      );
    }
    const buffer = new Uint8Array(await res.arrayBuffer());
    return readSingleFileTar(buffer, `${containerId}:${path}`);
  }

  // start/stop/kill/rm reply 204 No Content; start/stop use 304 for no-op states.
  async #lifecycle(verb: string, containerId: string, method: string, path: string): Promise<void> {
    const res = await this.#request(path, { method });
    if (res.ok || res.status === 304) return;
    throw new EngineApiError(
      `docker ${verb} ${containerId} failed: HTTP ${res.status} ${await res.text()}`,
      res.status,
    );
  }

  async #request(path: string, init: RequestInit = {}): Promise<Response> {
    await this.#ensureNegotiated();
    return this.#send(`${this.#prefix}${path}`, init);
  }

  async #send(path: string, init: RequestInit): Promise<Response> {
    const headers = new Headers(init.headers);
    if (init.body !== undefined && !headers.has("content-type"))
      headers.set("content-type", "application/json");
    const finalInit: RequestInit = { ...init, headers };
    if (this.#unixPath !== undefined) {
      // Bun's runtime fetch accepts `unix` (http-over-UDS), but the DOM RequestInit
      // type tsc compiles against doesn't declare it — narrow cast (controller ruling).
      (finalInit as UnixCapableRequestInit).unix = this.#unixPath;
    }
    return this.#fetchImpl(`${this.#base}${path}`, finalInit);
  }

  // Negotiation runs at most once (concurrent callers share the promise).
  #ensureNegotiated(): Promise<void> {
    this.#negotiation ??= this.#negotiate().catch((err: unknown) => {
      this.#negotiation = undefined; // allow retry on the next call
      throw err;
    });
    return this.#negotiation;
  }

  async #negotiate(): Promise<void> {
    const ping = await this.#send("/_ping", {}); // unversioned, no prefix
    if (!ping.ok) {
      throw new EngineApiError(
        `docker /_ping failed: HTTP ${ping.status} ${await ping.text()}`,
        ping.status,
      );
    }
    // Engine replies plain "OK" — take ApiVersion from GET /version (R-P2-16), never JSON here.
    await ping.text();

    const version = await this.#send("/version", {});
    if (!version.ok) {
      throw new EngineApiError(
        `docker /version failed: HTTP ${version.status} ${await version.text()}`,
        version.status,
      );
    }
    const data = (await version.json()) as { ApiVersion?: string; ServerVersion?: string };
    this.serverVersion = data.ServerVersion;
    this.#effectiveApiVersion = minApiVersion(this.#cfgApiVersion, data.ApiVersion);
    this.#prefix = `/v${this.#effectiveApiVersion}`;
  }
}
