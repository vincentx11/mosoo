import { request as httpRequest } from "node:http";
import type { IncomingHttpHeaders, IncomingMessage } from "node:http";

// LIVE-INCIDENT-2026-10-28: Bun's global fetch hard-caps a request at 300 seconds regardless
// of `requestTimeout` or an explicit `AbortSignal.timeout` — proven on the PoC host against a
// streaming docker exec leg on both 1.3.9 (server image) and 1.4.0 (driver image): the fetch
// rejects with a stackless `TimeoutError: The operation timed out.` at ~300.0s. Long engine
// legs are legitimate here: an exec-start streams until the in-container command exits, and
// checkpoint/restore commands (mksquashfs/unsquashfs via the daemon's serialized default
// session) run for minutes on slow disks. node:http applies no such cap — the same 400s exec
// stream completed through it (400.1s, 200) on the deployed host.
//
// engineFetch mirrors the subset of fetch() that DockerClient consumes (method/headers/string
// or Uint8Array body; ok/status/text()/json()/arrayBuffer() via a real Response) and routes
// the unix endpoint through node's `socketPath` instead of Bun's `unix` option. Callers that
// need other fetch features (redirect following — the engine does not redirect; streaming
// response bodies — every DockerClient leg buffers) never relied on them.

type UnixCapableRequestInit = RequestInit & { unix?: string };

function bodyToBuffer(body: BodyInit | null | undefined): Buffer | undefined {
  if (body === null || body === undefined) return undefined;
  if (typeof body === "string") return Buffer.from(body, "utf8");
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  throw new Error("engineFetch: unsupported RequestInit.body type");
}

function headersRecord(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, name) => {
    out[name] = value;
  });
  return out;
}

function appendResponseHeaders(source: IncomingHttpHeaders, target: Headers): void {
  for (const [name, value] of Object.entries(source)) {
    if (Array.isArray(value)) {
      for (const item of value) target.append(name, item);
    } else if (value !== undefined) {
      target.append(name, value);
    }
  }
}

// Signature-compatible with fetch for the input/init shapes DockerClient passes. It does NOT
// cover every fetch feature (Request objects, streaming bodies); the cast at the export keeps
// `typeof fetch` compatibility where those paths are unreachable.
async function engineFetchImpl(input: string | URL, init?: RequestInit): Promise<Response> {
  const url = typeof input === "string" ? new URL(input) : input;
  if (typeof input !== "string" && !(url instanceof URL)) {
    throw new Error("engineFetch: Request-object input is not supported");
  }
  const unixInit = init as UnixCapableRequestInit | undefined;
  const buffer = bodyToBuffer(init?.body);
  const headers = headersRecord(new Headers(init?.headers));
  if (buffer !== undefined) headers["content-length"] = String(buffer.byteLength);
  const method = (init?.method ?? "GET").toUpperCase();
  return await new Promise<Response>((resolve, reject) => {
    const req = httpRequest(
      {
        host: url.hostname,
        port: url.port === "" ? 80 : Number.parseInt(url.port || "80", 10),
        socketPath: unixInit?.unix,
        path: `${url.pathname}${url.search}`,
        method,
        headers,
        agent: false,
      },
      (res: IncomingMessage) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("error", reject);
        res.on("end", () => {
          const responseHeaders = new Headers();
          appendResponseHeaders(res.headers, responseHeaders);
          const status = res.statusCode ?? 0;
          // 204/304 carry no body by spec; Response rejects a non-null body for them.
          // Buffer is an ArrayBufferView, a valid BodyInit — and never aliases a larger pool
          // the way `.buffer` of a small concat would.
          const body = status === 204 || status === 304 ? null : Buffer.concat(chunks);
          resolve(
            new Response(body, {
              status,
              ...(res.statusMessage === undefined ? {} : { statusText: res.statusMessage }),
              headers: responseHeaders,
            }),
          );
        });
      },
    );
    req.on("error", reject);
    const signal = init?.signal;
    if (signal !== undefined && signal !== null) {
      if (signal.aborted) {
        req.destroy();
        reject(new Error("engineFetch: request aborted before send"));
        return;
      }
      signal.addEventListener("abort", () => req.destroy(new Error("engineFetch: aborted")), {
        once: true,
      });
    }
    if (buffer !== undefined) req.write(buffer);
    req.end();
  });
}

export const engineFetch = engineFetchImpl as unknown as typeof fetch;
