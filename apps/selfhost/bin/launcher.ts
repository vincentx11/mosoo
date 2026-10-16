#!/usr/bin/env bun
import { parseSelfHostConfig } from "../src/config";
import { runLauncher } from "../src/launcher/launcher";

async function main(): Promise<number> {
  const raw = process.env["MOSOO_SELFHOST_CONFIG"];
  if (!raw) {
    process.stderr.write(
      "MOSOO_SELFHOST_CONFIG is not set. Provide the self-host config as a JSON string in the environment.\n",
    );
    return 1;
  }
  const cfg = parseSelfHostConfig(raw);
  if (cfg === null) {
    process.stderr.write("MOSOO_SELFHOST_CONFIG did not parse as a valid SelfHostConfig.\n");
    return 1;
  }

  const result = await runLauncher(cfg);
  process.stdout.write(`selfhost launcher up on port ${result.apiPort}.\n`);

  // Keep the process alive until signaled. The previous implementation used a
  // single `Bun.sleep(2**31)` (~24.85 days) which silently self-exited once
  // the sleep resolved — killing the sidecar, bridge, and tick interval, and
  // orphaning workerd. Looping on a bounded sleep keeps the daemon alive
  // indefinitely while the signal handlers below still break out via
  // process.exit() on SIGINT/SIGTERM.
  let shutdownRequested = false;
  const shutdown = async () => {
    if (shutdownRequested) return;
    shutdownRequested = true;
    process.stdout.write("\nshutting down...\n");
    try {
      await result.shutdown();
    } finally {
      process.exit(0);
    }
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());

  // Also handle uncaught startup errors in runLauncher's children: any
  // unrecoverable throw during the keep-alive loop still runs teardown via
  // the `finally` block below, so children die with the parent.
  try {
    while (!shutdownRequested) {
      // Bounded sleep: re-check shutdown flag hourly. Bun's event loop stays
      // alive while this promise is pending; signal handlers fire normally.
      await Bun.sleep(3_600_000);
    }
  } finally {
    // If we get here without shutdown having been requested, an unexpected
    // error exited the loop — still tear down children before the process
    // exits so workerd/sidecar/bridge don't outlive the parent.
    if (!shutdownRequested) {
      try {
        await result.shutdown();
      } catch {
        // swallow — we're already on the error path
      }
    }
  }
  return 0;
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`launcher: ${message}\n`);
    process.exit(1);
  });
}
