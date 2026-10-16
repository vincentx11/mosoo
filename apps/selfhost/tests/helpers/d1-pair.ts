import { SelfHostD1Database } from "../../src/d1/client";
import { SidecarDatabase } from "../../src/d1/sidecar-database";
import { createSidecarHandler } from "../../src/d1/sidecar-server";

export function createTestD1Pair(opts?: { setupSql?: string }): {
  client: SelfHostD1Database;
  database: SidecarDatabase;
  close(): void;
} {
  const database = new SidecarDatabase(":memory:");
  if (opts?.setupSql) {
    database.execScript(opts.setupSql);
  }
  const handler = createSidecarHandler({ database, token: "test-token-000000000" });
  const client = new SelfHostD1Database({
    url: "http://sidecar.test",
    token: "test-token-000000000",
    fetch: ((input, init) =>
      Promise.resolve(
        handler(new Request(input as string, init as RequestInit)),
      )) as typeof globalThis.fetch,
  });
  return { client, database, close: () => database.close() };
}
