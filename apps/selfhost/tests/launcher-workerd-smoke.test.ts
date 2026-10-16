import { afterAll, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { resolveWorkerdBinary } from "../src/launcher/workerd-binary";
import { renderWorkerdConfig } from "../src/launcher/workerd-config";

const gated = process.env["MOSOO_SELFHOST_WORKERD"] === "1" ? test : test.skip;
const workerd = resolveWorkerdBinary();

describe("workerd standalone DO-disk smoke", () => {
  const stateDir = mkdtempSync(join(tmpdir(), "ms-workerd-smoke-"));
  const configDir = join(stateDir, "workerd");
  let child: Bun.Subprocess | null = null;

  function writeFixtureConfig(): string {
    mkdirSync(configDir, { recursive: true });
    mkdirSync(join(stateDir, "do"), { recursive: true });
    writeFileSync(join(configDir, ".keep"), "");
    copyFileSync(
      join(fileURLToPath(import.meta.url), "..", "fixtures", "echo-worker.mjs"),
      join(configDir, "echo-worker.mjs"),
    );
    const capnp = renderWorkerdConfig({
      bundleFileName: "echo-worker.mjs",
      socketAddress: "127.0.0.1:8788",
      doStoragePath: join(stateDir, "do"),
      vars: {},
      jsonBindings: {},
      durableObjectClasses: ["Session"],
    });
    const configPath = join(configDir, "config.capnp");
    writeFileSync(configPath, capnp);
    return configPath;
  }

  async function start(): Promise<void> {
    child = Bun.spawn([workerd!, "serve", writeFixtureConfig()], {
      cwd: configDir,
      stdout: "inherit",
      stderr: "inherit",
    });
    for (let i = 0; i < 100; i += 1) {
      try {
        const response = await fetch("http://127.0.0.1:8788/health");
        if (response.ok) return;
      } catch {}
      await Bun.sleep(100);
    }
    throw new Error("workerd did not become healthy on 8788");
  }

  afterAll(async () => {
    if (child) {
      child.kill();
      try {
        // Race: if the process doesn't exit within 2s, force-kill.
        await Promise.race([
          child.exited,
          new Promise<void>((resolve) => {
            setTimeout(() => {
              child!.kill("SIGKILL");
              resolve();
            }, 2000);
          }),
        ]);
      } catch {}
    }
  });

  gated(
    "health, DO SQL storage, and disk persistence across restart",
    async () => {
      await start();
      const first = await (await fetch("http://127.0.0.1:8788/count")).json();
      expect(first).toEqual({ rows: [{ one: 1 }] });
      const stored = await (await fetch("http://127.0.0.1:8788/store")).json();
      expect(stored).toEqual({ rows: [{ marker: "selfhost-do-disk" }] });
      const doDir = join(stateDir, "do");
      expect(existsSync(doDir)).toBe(true);
      // workerd lays out DO SQLite files under <doStoragePath>/<className>/
      // — e.g. do/Session/<objectId>.sqlite plus metadata.sqlite[-shm,-wal].
      const doFiles = await Array.fromAsync(
        new Bun.Glob("Session/*.sqlite").scan({ cwd: doDir, absolute: true }),
      );
      expect(doFiles.length).toBeGreaterThanOrEqual(2);
      child!.kill();
      await child!.exited;
      await start(); // fresh process, same stateDir
      const afterRestart = await (await fetch("http://127.0.0.1:8788/store")).json();
      expect(afterRestart.rows.length).toBe(2); // pre-kill row survived + this call's insert
      expect(afterRestart.rows[0]).toEqual({ marker: "selfhost-do-disk" });
    },
    60_000,
  );
});
