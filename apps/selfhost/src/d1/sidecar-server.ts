import type { Server } from "bun";

import { sidecarDbPath, type SelfHostConfig } from "../config";
import { SidecarDatabase } from "./sidecar-database";
import type { WireQuery } from "./wire";

export type SidecarHandle = { port: number; stop(force?: boolean): Promise<void> };

export function createSidecarHandler(deps: {
  database: SidecarDatabase;
  token: string;
}): (request: Request) => Response | Promise<Response> {
  const { database, token } = deps;
  return async (request: Request): Promise<Response> => {
    if (request.headers.get("x-mosoo-sidecar-token") !== token) {
      return Response.json({ error: "unauthorized" }, { status: 401 });
    }
    const route = `${request.method} ${new URL(request.url).pathname}`;
    try {
      switch (route) {
        case "GET /v1/ping":
          return Response.json({ pong: true });
        case "POST /v1/query": {
          const query = (await request.json()) as WireQuery;
          return Response.json(database.query(query));
        }
        case "POST /v1/batch": {
          const body = (await request.json()) as { statements: WireQuery[] };
          const results = await database.batch(body.statements);
          return Response.json({ results });
        }
        case "POST /v1/exec": {
          const body = (await request.json()) as { sql: string; transaction?: boolean };
          const count = database.execScript(body.sql, { transaction: body.transaction === true });
          return Response.json({ count });
        }
        default:
          return Response.json({ error: "not found" }, { status: 404 });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return Response.json({ error: message }, { status: 422 });
    }
  };
}

export function startSidecarServer(cfg: SelfHostConfig): SidecarHandle {
  const database = new SidecarDatabase(sidecarDbPath(cfg));
  const server: Server<undefined> = Bun.serve({
    hostname: cfg.sidecar.host,
    port: cfg.sidecar.port,
    fetch: createSidecarHandler({ database, token: cfg.internalToken }),
  });
  return {
    port: server.port ?? cfg.sidecar.port,
    async stop(force = true) {
      server.stop(force);
      await database.closeGracefully();
    },
  };
}
