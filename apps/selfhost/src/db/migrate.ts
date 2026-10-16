import { sidecarDbPath, type SelfHostConfig } from "../config";
import { SidecarDatabase } from "../d1/sidecar-database";
import { applyPendingMigrations, DEFAULT_MIGRATIONS_DIR, migrationDbFromSidecar } from "./ledger";

/**
 * Apply the drizzle chain to the self-host sidecar database.
 *
 * This runs directly against the SQLite file — no sidecar HTTP server needed.
 * Documented in the CLI help: if the launcher process has the database open,
 * stop it before running `db-migrate` to avoid SQLite lock contention.
 */
export async function runDbMigrate(cfg: SelfHostConfig): Promise<string[]> {
  const database = new SidecarDatabase(sidecarDbPath(cfg));
  try {
    return await applyPendingMigrations(migrationDbFromSidecar(database), DEFAULT_MIGRATIONS_DIR);
  } finally {
    await database.closeGracefully();
  }
}
