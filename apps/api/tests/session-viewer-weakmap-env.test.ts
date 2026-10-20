import { expect, test } from "bun:test";

test("Session overlays self-host adapters over the raw DO env for viewer sockets (R-P2-48)", async () => {
  // Isolate the cloudflare:workers mock from the rest of the API suite (probe-subprocess
  // precedent: driver-connection-alarm.test.ts, driver-instance-weakmap-env.test.ts).
  const probe = Bun.spawn([process.execPath, "helpers/session-viewer-weakmap-env-probe.ts"], {
    cwd: import.meta.dir,
    stderr: "pipe",
    stdout: "pipe",
  });
  const [exitCode, stderr] = await Promise.all([probe.exited, new Response(probe.stderr).text()]);

  expect(stderr).toBe("");
  expect(exitCode).toBe(0);
});
