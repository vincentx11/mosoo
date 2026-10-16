import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  applyPendingMigrations,
  DEFAULT_MIGRATIONS_DIR,
  migrationDbFromClient,
  renderWorkerdConfig,
  resolveWorkerdBinary,
  SelfHostD1Database,
  sidecarUrl,
  startEmailBridge,
  startSidecarServer,
  workerVars,
  type SelfHostConfig,
} from "../../src/index";
import { API_DURABLE_OBJECT_CLASSES } from "../../src/launcher/do-classes";
import { S3Client } from "../r2/s3";
import { DockerClient } from "../sandbox/docker-client";
import {
  reconcileSandboxNets,
  startSandboxLifecycleBridge,
  type SandboxLifecycleBridge,
} from "../sandbox/lifecycle-bridge";
import { poolCapacity, poolGuardOverlapError } from "../sandbox/network-pool";
import { ensureSquid } from "../sandbox/squid";

const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));

export interface LauncherResult {
  apiPort: number;
  shutdown(): Promise<void>;
}

/**
 * Bring up the self-host stack in a single process:
 *   1. ensure state dirs (d1, do, workerd)
 *   2. copy the wrangler dry-run bundle into stateDir/workerd/bundle.mjs
 *   3. render config.capnp into stateDir/workerd/
 *   4. start the D1 sidecar HTTP server in-process
 *   5. ping the sidecar until ready, then apply pending migrations
 *   6. spawn workerd serving the rendered config
 *   7. poll /api/health until the API reports 200
 * Returns apiPort and a shutdown() that kills workerd and stops the sidecar.
 */
export async function runLauncher(cfg: SelfHostConfig): Promise<LauncherResult> {
  // 1. Ensure dirs
  const d1Dir = join(cfg.stateDir, "d1");
  const doDir = join(cfg.stateDir, "do");
  const workerdDir = join(cfg.stateDir, "workerd");
  for (const dir of [d1Dir, doDir, workerdDir]) {
    mkdirSync(dir, { recursive: true });
  }

  // 2. Copy bundle
  const sourceBundle = join(repoRoot, "target", "selfhost", "bundle.js");
  const destBundle = join(workerdDir, "bundle.mjs");
  if (!existsSync(sourceBundle)) {
    throw new Error(`Bundle not found at ${sourceBundle}. Run "just selfhost:bundle" first.`);
  }
  copyFileSync(sourceBundle, destBundle);

  // 3. Render config.capnp
  const vars = workerVars(cfg);
  const socketAddress = `${cfg.api.host}:${cfg.api.port}`;
  const capnp = renderWorkerdConfig({
    bundleFileName: "bundle.mjs",
    socketAddress,
    doStoragePath: doDir,
    vars: vars.vars,
    jsonBindings: vars.jsonBindings,
    durableObjectClasses: API_DURABLE_OBJECT_CLASSES,
  });
  const configPath = join(workerdDir, "config.capnp");
  writeFileSync(configPath, capnp);

  // 4. Start sidecar and email bridge (both in-process HTTP servers)
  if (!cfg.queue.deliveryEnabled) {
    console.warn(
      "queue delivery is DISABLED (queue.deliveryEnabled=false): queued rows accumulate without dispatch; leave this on for production",
    );
  }
  const sidecar = startSidecarServer(cfg);
  const bridge = startEmailBridge(cfg);

  // One DockerClient serves the lifecycle bridge, the startup net GC and the squid egress
  // proxy (Task 6 Step 6). Failures tear the bridge back down (Task-5 review minor (c)) —
  // an unreachable engine must not leave a dangling lifecycle listener.
  let lifecycle: SandboxLifecycleBridge | undefined;
  if (cfg.sandbox !== undefined) {
    const docker = new DockerClient({
      endpoint: cfg.sandbox.docker.endpoint,
      apiVersion: cfg.sandbox.docker.apiVersion,
    });
    lifecycle = startSandboxLifecycleBridge(cfg, { client: docker });
    try {
      // Session address pool startup gate (sandbox-network-design.md §5): the pool must not
      // overlap an operator-declared host LAN/VPC guard CIDR — a silent hijack of host
      // traffic is far worse than a config error. Overlap with live Docker networks is
      // caught per-create by ensureSessionNetwork's 409 retry (the pool-vs-daemon view).
      const pool = cfg.sandbox.sessionNetworkPool;
      const overlap = poolGuardOverlapError(pool, cfg.sandbox.hostGuardCidrs);
      if (overlap) throw new Error(overlap);
      console.log(
        `[launcher] session network pool: ${pool} (capacity ${poolCapacity(pool)} /24 bridges)`,
      );
      if (cfg.sandbox.egress.mode === "proxy" && cfg.sandbox.egress.enforce) {
        console.warn(
          "[launcher] WARN: egress enforce declared — install host rules via docker/egress-rules.sh and verify before serving tenants; the platform never touches the firewall",
        );
      }
      await reconcileSandboxNets(docker, cfg.sandbox);
      if (cfg.sandbox.egress.mode === "proxy") {
        const squid = await ensureSquid(docker, cfg, async (path, contents) => {
          await Bun.write(path, contents);
        });
        console.log(
          `[launcher] squid egress proxy: ${squid.started ? "started" : "already running"} (${squid.confPath})`,
        );
        // R-P3-SQUIDCONF (final review N3): ensureSquid already warned at the push site;
        // repeat once at boot level — egress policy below reflects the OLD config until restart.
        if (squid.reconfigured === "failed") {
          console.error(
            "[launcher] WARN: squid.conf changed but reconfigure failed — sandbox egress is still using the OLD policy.",
          );
        }
      }
    } catch (error) {
      lifecycle.stop();
      throw error;
    }
  }

  // 5. Ping sidecar + apply migrations
  const pingUrl = `${sidecarUrl(cfg)}/v1/ping`;
  let sidecarReady = false;
  for (let i = 0; i < 50; i += 1) {
    try {
      const response = await fetch(pingUrl, {
        headers: { "x-mosoo-sidecar-token": cfg.internalToken },
      });
      if (response.ok) {
        sidecarReady = true;
        break;
      }
    } catch {
      // retry
    }
    await Bun.sleep(100);
  }
  if (!sidecarReady) {
    await sidecar.stop(true);
    lifecycle?.stop();
    await bridge.stop(true);
    throw new Error("Sidecar did not become healthy after 50 retries.");
  }

  const client = new SelfHostD1Database({
    url: sidecarUrl(cfg),
    token: cfg.internalToken,
  });
  await applyPendingMigrations(migrationDbFromClient(client), DEFAULT_MIGRATIONS_DIR);

  // 5b. Ensure object-storage buckets (fail-fast; production requires object storage).
  const s3 = new S3Client({
    endpoint: cfg.objectStorage.endpoint,
    region: cfg.objectStorage.region,
    accessKeyId: cfg.objectStorage.accessKeyId,
    secretAccessKey: cfg.objectStorage.secretAccessKey,
  });
  try {
    await s3.putBucket(cfg.objectStorage.buckets.file);
    await s3.putBucket(cfg.objectStorage.buckets.backup);
  } catch (err) {
    await sidecar.stop(true);
    lifecycle?.stop();
    await bridge.stop(true);
    throw err;
  }

  // 6. Spawn workerd
  const workerdBinary = resolveWorkerdBinary();
  if (workerdBinary === null) {
    await sidecar.stop(true);
    lifecycle?.stop();
    await bridge.stop(true);
    throw new Error("workerd binary not found. Install workerd or set MOSOO_WORKERD_BIN.");
  }

  const child = Bun.spawn([workerdBinary, "serve", configPath], {
    cwd: workerdDir,
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
  });

  // Handle early exit (e.g., config parse failure)
  const earlyExit = Promise.race([
    child.exited.then((code) => {
      if (code !== 0) {
        throw new Error(`workerd exited early with code ${code}`);
      }
    }),
    Bun.sleep(500).then(() => null),
  ]);
  await earlyExit;

  // 7. Poll /api/health
  const healthUrl = `http://${socketAddress}/api/health`;
  let healthy = false;
  for (let i = 0; i < 100; i += 1) {
    try {
      const response = await fetch(healthUrl);
      if (response.ok) {
        healthy = true;
        break;
      }
    } catch {
      // retry
    }
    await Bun.sleep(200);
  }
  if (!healthy) {
    child.kill();
    await sidecar.stop(true);
    lifecycle?.stop();
    await bridge.stop(true);
    throw new Error(`workerd did not become healthy at ${healthUrl}`);
  }

  // 8. Cron tick bridge — mirrors wrangler `[triggers] crons = ["* * * * *"]`.
  // The 60s POST to /__selfhost/tick drives the worker's own scheduled() + sweep + deliverDue
  // inside the worker, replacing the CF cron trigger that workerd lacks.
  const tickUrl = `http://${socketAddress}/__selfhost/tick`;
  const tickInterval = setInterval(() => {
    void fetch(tickUrl, {
      method: "POST",
      headers: { "x-mosoo-selfhost-token": cfg.internalToken },
    }).catch((error: unknown) => console.error("tick failed", error));
  }, 60_000);

  return {
    apiPort: cfg.api.port,
    async shutdown() {
      clearInterval(tickInterval);
      child.kill();
      try {
        await Promise.race([
          child.exited,
          Bun.sleep(5000).then(() => {
            child.kill("SIGKILL");
          }),
        ]);
      } catch {
        // ignore
      }
      await sidecar.stop(true);
      lifecycle?.stop();
      await bridge.stop(true);
    },
  };
}
