import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { evaluateHealth } from "../bin/healthcheck";

describe("evaluateHealth", () => {
  test("all green -> ok/0", () => {
    const v = evaluateHealth({ apiOk: true, sidecarOk: true, rows: [], nowMs: 1_000_000 });
    expect(v.level).toBe("ok");
    expect(v.exitCode).toBe(0);
    expect(v.line).toContain("health=ok");
  });

  test("dead rows -> warn/1, not fail", () => {
    const v = evaluateHealth({
      apiOk: true,
      sidecarOk: true,
      rows: [{ queueName: "api-command", state: "dead", count: 3, oldest: 1 }],
      nowMs: 1_000_000,
    });
    expect(v.level).toBe("warn");
    expect(v.exitCode).toBe(1);
  });

  test("pending older than 15min -> fail/2", () => {
    const v = evaluateHealth({
      apiOk: true,
      sidecarOk: true,
      rows: [
        {
          queueName: "api-command",
          state: "pending",
          count: 1,
          oldest: 1_000_000 - 901_000,
        },
      ],
      nowMs: 1_000_000,
    });
    expect(v.level).toBe("fail");
    expect(v.exitCode).toBe(2);
  });

  test("pending within window -> ok", () => {
    const v = evaluateHealth({
      apiOk: true,
      sidecarOk: true,
      rows: [
        {
          queueName: "api-command",
          state: "pending",
          count: 1,
          oldest: 1_000_000 - 899_000,
        },
      ],
      nowMs: 1_000_000,
    });
    expect(v.level).toBe("ok");
  });

  test("api down -> fail/2 even with empty queue", () => {
    const v = evaluateHealth({ apiOk: false, sidecarOk: true, rows: [], nowMs: 1 });
    expect(v.level).toBe("fail");
    expect(v.exitCode).toBe(2);
  });
});

describe("healthcheck CLI error path", () => {
  test("unreadable config -> exit 2 (fail), not exit 1 (warn)", async () => {
    const scriptPath = join(import.meta.dir, "..", "bin", "healthcheck.ts");
    const proc = Bun.spawn(["bun", scriptPath, "--config", "/nonexistent/path/config.json"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const code = await proc.exited;
    expect(code).toBe(2);
  });
});
