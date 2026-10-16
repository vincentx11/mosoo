import type { Server } from "bun";

import { type SelfHostConfig } from "../config";
import { writeOutboxMessage, type EmailMessageWire } from "./file-outbox";
import { sendSmtpMessage } from "./smtp";

/**
 * Start the email-bridge HTTP server.
 *   GET /health  → { provider }  (no token required)
 *   POST /email  → file-outbox or smtp send, guarded by x-mosoo-selfhost-token
 */
export function startEmailBridge(cfg: SelfHostConfig): Server<undefined> {
  return Bun.serve({
    hostname: cfg.emailBridge.host,
    port: cfg.emailBridge.port,
    fetch: createBridgeHandler(cfg),
  });
}

function createBridgeHandler(
  cfg: SelfHostConfig,
): (request: Request) => Response | Promise<Response> {
  return async (request: Request): Promise<Response> => {
    const route = `${request.method} ${new URL(request.url).pathname}`;

    if (route === "GET /health") {
      return Response.json({ provider: cfg.email.provider });
    }

    if (route === "POST /email") {
      if (request.headers.get("x-mosoo-selfhost-token") !== cfg.internalToken) {
        return Response.json({ error: "unauthorized" }, { status: 401 });
      }

      let body: EmailMessageWire;
      try {
        body = (await request.json()) as EmailMessageWire;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return Response.json({ error: `invalid JSON: ${message}` }, { status: 400 });
      }

      try {
        await dispatch(cfg, body);
        return Response.json({ ok: true });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return Response.json({ error: message }, { status: 500 });
      }
    }

    return Response.json({ error: "not found" }, { status: 404 });
  };
}

async function dispatch(cfg: SelfHostConfig, message: EmailMessageWire): Promise<void> {
  if (cfg.email.provider === "file") {
    await writeOutboxMessage(cfg.email.dir, message);
    return;
  }
  const smtpCfg: Parameters<typeof sendSmtpMessage>[0] = {
    host: cfg.email.host,
    port: cfg.email.port,
    useTls: cfg.email.useTls,
    timeoutMs: cfg.email.timeoutMs, // M11-1 — timeouts reject through the existing 500 path
  };
  if (cfg.email.username !== undefined) smtpCfg.username = cfg.email.username;
  if (cfg.email.password !== undefined) smtpCfg.password = cfg.email.password;
  if (cfg.email.tlsInsecure !== undefined) smtpCfg.tlsInsecure = cfg.email.tlsInsecure;
  await sendSmtpMessage(smtpCfg, message);
}
