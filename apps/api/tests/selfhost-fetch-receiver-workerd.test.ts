import { expect, test } from "bun:test";
import { join } from "node:path";

import { resolveWorkerdBinary } from "@mosoo/selfhost";

// R-P2-49(1): pins the platform semantics the worker-safe fetch fallback relies on — a bare
// global `fetch` stored in a class field and called via the receiver throws the "Illegal
// invocation" TypeError under workerd (defect A), while the wrapper-arrow fallback must not
// throw a TypeError. bun does NOT enforce the receiver check, so this must run under a real
// workerd process: `workerd test` on a minimal inline worker with sockets = [] (no port
// binding, no bundle). The worker's test() self-asserts; workerd exits non-zero on FAIL.
const workerd = resolveWorkerdBinary();
const gated = workerd === null ? test.skip : test;

gated(
  "workerd: receiver-called bare fetch throws Illegal-invocation; wrapper fallback does not",
  async () => {
    const helpersDir = join(import.meta.dir, "helpers");
    const probe = Bun.spawn(
      [workerd!, "test", join(helpersDir, "fetch-receiver-workerd-config.capnp")],
      { cwd: helpersDir, stderr: "pipe", stdout: "pipe" },
    );
    const [exitCode, stdout, stderr] = await Promise.all([
      probe.exited,
      new Response(probe.stdout).text(),
      new Response(probe.stderr).text(),
    ]);
    const combined = `${stdout}\n${stderr}`;

    expect(combined).toContain("[ PASS ] main");
    expect(exitCode).toBe(0);
    // A contract VIOLATION must surface as the worker throwing ([ FAIL ] + non-zero) — assert the
    // runner actually ran the suite rather than passing vacuously.
    expect(combined).not.toContain("[ FAIL ]");
  },
);
