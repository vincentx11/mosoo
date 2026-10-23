import { lifecycleBridgeUrl, type SelfHostConfig } from "@mosoo/selfhost/config";

/**
 * Lifecycle bridge client — apps/api side of the Task 5 sandbox lifecycle bridge
 * (apps/selfhost/src/sandbox/lifecycle-bridge.ts). Maps exactly the bridge's shipped routes:
 *   POST /sandbox          → ensure: create+start+connect (image-pull fallback lives server-side)
 *   GET /sandbox/:id       → inspect: {exists,running,state,containerId,sessionIp,controlIp}
 *                            or {exists:false} with 200
 *   POST /sandbox/:id/stop → stop a running container
 *   DELETE /sandbox/:id    → idempotent teardown (stop → remove --force → remove session net)
 * Every request carries the plain x-mosoo-selfhost-token header (ruling R-P2-6); the bridge
 * answers 401 without it.
 */

// R-P2-21 lineage (mirrors DaemonRequestError): non-2xx failures carry the numeric status so
// callers branch on status — never on message text. destroy() swallows 404 by `.status`.
export class BridgeRequestError extends Error {
  readonly method: string;
  readonly path: string;
  readonly status: number;
  readonly bodyText: string;

  constructor(method: string, path: string, status: number, bodyText: string) {
    // R-P2-49(3): append a 200-char body preview to the message — RUN-4's turn-2 500 was
    // unreproducible because worker-side logs carry only the message and the engine's error
    // text lived solely in bodyText. status/path/bodyText stay the branching surface
    // (R-P2-21 lineage: consumers key on .status, never message text).
    super(
      `bridge ${method} ${path} failed with status ${status}` +
        (bodyText === "" ? "" : `: ${bodyText.slice(0, 200)}`),
    );
    this.name = "BridgeRequestError";
    this.method = method;
    this.path = path;
    this.status = status;
    this.bodyText = bodyText;
  }
}

export interface BridgeEnsureResult {
  containerId: string;
  sessionIp: string;
}

export interface BridgeInspectResult {
  exists: boolean;
  running: boolean;
  sessionIp?: string;
}

export interface BridgeClient {
  ensure(sandboxId: string): Promise<BridgeEnsureResult>;
  inspect(sandboxId: string): Promise<BridgeInspectResult>;
  remove(sandboxId: string): Promise<void>;
  stop(sandboxId: string): Promise<void>;
}

export function createBridgeClient(cfg: SelfHostConfig, fetchImpl?: typeof fetch): BridgeClient {
  const doFetch = fetchImpl ?? fetch;

  async function request(
    method: "GET" | "POST" | "DELETE",
    path: string,
    body?: unknown,
  ): Promise<Response> {
    const init: RequestInit = {
      method,
      headers: { "x-mosoo-selfhost-token": cfg.internalToken },
    };
    if (body !== undefined) {
      (init.headers as Record<string, string>)["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const response = await doFetch(`${lifecycleBridgeUrl(cfg)}${path}`, init);
    if (!response.ok) {
      const bodyText = await response.text().catch(() => "");
      throw new BridgeRequestError(method, path, response.status, bodyText);
    }
    return response;
  }

  function sandboxPath(sandboxId: string): string {
    return `/sandbox/${encodeURIComponent(sandboxId)}`;
  }

  return {
    async ensure(sandboxId: string): Promise<BridgeEnsureResult> {
      const response = await request("POST", "/sandbox", { sandboxId });
      const payload = (await response.json()) as { containerId?: unknown; sessionIp?: unknown };
      if (
        typeof payload.containerId !== "string" ||
        payload.containerId === "" ||
        typeof payload.sessionIp !== "string"
      ) {
        throw new Error(`bridge ensure returned malformed response for sandbox ${sandboxId}`);
      }
      return { containerId: payload.containerId, sessionIp: payload.sessionIp };
    },

    async inspect(sandboxId: string): Promise<BridgeInspectResult> {
      const response = await request("GET", sandboxPath(sandboxId));
      const payload = (await response.json()) as {
        exists?: unknown;
        running?: unknown;
        sessionIp?: unknown;
      };
      if (payload.exists !== true) return { exists: false, running: false };
      return {
        exists: true,
        running: payload.running === true,
        ...(typeof payload.sessionIp === "string" ? { sessionIp: payload.sessionIp } : {}),
      };
    },

    async remove(sandboxId: string): Promise<void> {
      await request("DELETE", sandboxPath(sandboxId));
    },

    async stop(sandboxId: string): Promise<void> {
      // The bridge's stop route parses no body — send none. Review R1 (Important-1): the route
      // is POST /sandbox/:id/stop; posting the bare id path hits the router's 404 tail.
      await request("POST", `${sandboxPath(sandboxId)}/stop`);
    },
  };
}
