import { parseSelfHostConfig, type SelfHostConfig } from "@mosoo/selfhost/config";

import type { ApiBindings } from "../cloudflare/worker-types";
import { getQueueEngine } from "./adapters";

const TICK_PATH = "/__selfhost/tick";

export function isSelfHostTick(request: Request, env: ApiBindings): boolean {
  if (request.method !== "POST") return false;
  const config = readConfig(env);
  if (config === null) return false;
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return false;
  }
  if (url.pathname !== TICK_PATH) return false;
  const token = request.headers.get("x-mosoo-selfhost-token");
  return token === config.internalToken;
}

/**
 * Minute-tick bridge. The scheduled-task body is NOT duplicated here (nor in
 * any self-host module): the worker's own scheduled() entry — which applies
 * the env overlay and runs the body inline in create-api-worker.ts — is
 * injected as `runScheduled`. What stays here is only what self-host owns:
 * the queue engine's lease sweep and due-delivery, which have no CF-lane
 * counterpart (the platform drives those itself).
 */
export async function handleSelfHostTick(
  request: Request,
  env: ApiBindings,
  runScheduled: (env: ApiBindings, scheduledTime: number) => Promise<void>,
): Promise<Response> {
  const config = readConfig(env);
  if (config === null) {
    return Response.json({ ok: false, error: "no self-host config" }, { status: 500 });
  }
  // Validate the token again (defense in depth — isSelfHostTick already checked).
  const token = request.headers.get("x-mosoo-selfhost-token");
  if (token !== config.internalToken) {
    return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }
  await runScheduled(env, Date.now());
  if (config.queue.deliveryEnabled) {
    const engine = getQueueEngine(config);
    await engine.sweepStaleInflight(config.queue.leaseTimeoutMs);
    await engine.deliverDue();
  }
  return Response.json({ ok: true });
}

function readConfig(env: ApiBindings): SelfHostConfig | null {
  const raw = (env as { MOSOO_SELFHOST_CONFIG?: unknown })["MOSOO_SELFHOST_CONFIG"];
  return parseSelfHostConfig(raw);
}
