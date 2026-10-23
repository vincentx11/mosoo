import { lifecycleBridgeUrl, type SandboxBlock, type SelfHostConfig } from "@mosoo/selfhost/config";

/**
 * Daemon-facing execution client for the self-host sandbox handle (spec §2.3 route contract,
 * §2.5 transports). Two transports chosen by `cfg.sandbox.transport`:
 *   direct     — fetch `http://${sessionIp}:${daemonPort}${path}` (Task 15 live first-validation;
 *                session IPs are RFC1918 on the mosoo-sbx-* net, allowed by the Plan-1 renderer).
 *   exec-proxy — POST `${lifecycleBridgeUrl}/sandbox/:id/daemon` (Task 5 bridge, ruling R-P2-6
 *                token header); the bridge runs in-container curl and passes the daemon's exact
 *                status+body through, so the Response here is treated as a direct daemon Response.
 */

// R-P2-21 lineage: non-2xx failures carry the numeric status + method/path so callers branch
// on status, never on message text (the process getStatus 404⇒"error" leg depends on this).
export class DaemonRequestError extends Error {
  readonly method: string;
  readonly path: string;
  readonly status: number;
  readonly bodyText: string;

  constructor(method: string, path: string, status: number, bodyText: string) {
    super(`daemon ${method} ${path} failed with status ${status}`);
    this.name = "DaemonRequestError";
    this.method = method;
    this.path = path;
    this.status = status;
    this.bodyText = bodyText;
  }
}

export interface DaemonClient {
  json<T = unknown>(method: "GET" | "POST" | "DELETE", path: string, body?: unknown): Promise<T>;
  raw(method: "GET" | "POST" | "DELETE", path: string, body?: unknown): Promise<Response>;
}

export interface DaemonClientDeps {
  cfg: SelfHostConfig;
  sandboxId: string;
  resolveSessionIp: () => Promise<string>;
  fetchImpl?: typeof fetch;
}

export function createDaemonClient(deps: DaemonClientDeps): DaemonClient {
  const { cfg, sandboxId } = deps;
  const doFetch = deps.fetchImpl ?? fetch;
  if (cfg.sandbox === undefined) {
    throw new Error("daemon client requested but config.sandbox is absent");
  }
  // Annotated const: capture narrowing inside the nested functions below would not survive.
  const sandbox: SandboxBlock = cfg.sandbox;

  async function raw(
    method: "GET" | "POST" | "DELETE",
    path: string,
    body?: unknown,
  ): Promise<Response> {
    let response: Response;
    if (sandbox.transport === "direct") {
      const sessionIp = await deps.resolveSessionIp();
      const init: RequestInit = { method };
      if (body !== undefined) {
        init.headers = { "content-type": "application/json" };
        init.body = JSON.stringify(body);
      }
      response = await doFetch(`http://${sessionIp}:${sandbox.daemonPort}${path}`, init);
    } else {
      // exec-proxy: envelope per Task 5 bridge daemonProxy; bridge returns daemon passthrough.
      const envelope: {
        method: string;
        path: string;
        body?: unknown;
        headers?: Record<string, string>;
      } = {
        method,
        path,
      };
      if (body !== undefined) {
        envelope.body = body;
        // curl inside the container needs the content-type the direct transport would have set.
        envelope.headers = { "content-type": "application/json" };
      }
      response = await doFetch(
        `${lifecycleBridgeUrl(cfg)}/sandbox/${encodeURIComponent(sandboxId)}/daemon`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            // R-P2-6: same plain header the lifecycle bridge guards on.
            "x-mosoo-selfhost-token": cfg.internalToken,
          },
          body: JSON.stringify(envelope),
        },
      );
    }
    if (!response.ok) {
      const bodyText = await response.text().catch(() => "");
      throw new DaemonRequestError(method, path, response.status, bodyText);
    }
    return response;
  }

  async function json<T = unknown>(
    method: "GET" | "POST" | "DELETE",
    path: string,
    body?: unknown,
  ): Promise<T> {
    const response = await raw(method, path, body);
    const text = await response.text();
    return (text === "" ? {} : JSON.parse(text)) as T;
  }

  return { json, raw };
}
