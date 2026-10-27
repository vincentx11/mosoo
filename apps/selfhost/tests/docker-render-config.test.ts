import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "../../../docker/render-config.mjs");

function baseArgs(outFile: string): string[] {
  return [
    "/tmp/ms-state",
    "172.17.0.1",
    "http://10.0.0.5:8787",
    "direct",
    "8787",
    "9000",
    "ak",
    "sk",
    "i".repeat(48),
    "a".repeat(48),
    "r".repeat(48),
    "v".repeat(48),
    "mosoo-driver:compose",
    `ubuntu/squid@sha256:${"0".repeat(64)}`,
    "proxy",
    "file",
    "",
    "587",
    "false",
    "",
    "",
    "false",
    "false",
    outFile,
  ];
}

function render(extra: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), "mosoo-render-"));
  const outFile = join(dir, "selfhost.config.json");
  const proc = Bun.spawnSync(["bun", SCRIPT, ...baseArgs(outFile), ...extra]);
  expect(proc.stderr.toString()).toBe("");
  const cfg = JSON.parse(readFileSync(outFile, "utf8"));
  rmSync(dir, { recursive: true, force: true });
  return cfg;
}

test("R-P3-SOCK: renders the passed docker endpoint into the sandbox config", () => {
  const cfg = render(["tcp://mosoo-docker-proxy:2375"]);
  expect(cfg.sandbox.docker.endpoint).toBe("tcp://mosoo-docker-proxy:2375");
});

test("R-P3-SOCK: defaults to the socket-proxy URI when no endpoint argument is passed", () => {
  const cfg = render();
  expect(cfg.sandbox.docker.endpoint).toBe("tcp://mosoo-docker-proxy:2375");
});

test("egress.extraPorts: 27th arg parsed (dedup + ascending), key omitted when empty", () => {
  const cfg = render(["tcp://mosoo-docker-proxy:2375", "", "9201, 443,80"]);
  expect(cfg.sandbox.egress.extraPorts).toEqual([80, 443, 9201]);
  const plain = render(["tcp://mosoo-docker-proxy:2375", ""]);
  expect("extraPorts" in plain.sandbox.egress).toBe(false);
  expect("extraPorts" in render().sandbox.egress).toBe(false);
});

test("egress.extraPorts: invalid token ⇒ fail loudly (non-zero exit, stderr names the knob)", () => {
  // The render() helper asserts an empty stderr, so this case spawns directly.
  const dir = mkdtempSync(join(tmpdir(), "mosoo-render-"));
  const outFile = join(dir, "selfhost.config.json");
  for (const bad of ["9201,0", "abc", "70000"]) {
    const proc = Bun.spawnSync([
      "bun",
      SCRIPT,
      ...baseArgs(outFile),
      "tcp://mosoo-docker-proxy:2375",
      "",
      bad,
    ]);
    expect(proc.exitCode).not.toBe(0);
    expect(proc.stderr.toString()).toContain("MOSOO_EGRESS_EXTRA_PORTS");
  }
  rmSync(dir, { recursive: true, force: true });
});

test("isolation: 28th arg selects hardened/gvisor; empty defaults to hardened", () => {
  const cfg = render(["tcp://mosoo-docker-proxy:2375", "", "", "gvisor"]);
  expect(cfg.sandbox.isolation).toBe("gvisor");
  expect(render(["tcp://mosoo-docker-proxy:2375", "", "", "hardened"]).sandbox.isolation).toBe(
    "hardened",
  );
  expect(render(["tcp://mosoo-docker-proxy:2375", "", "", ""]).sandbox.isolation).toBe("hardened");
  expect(render().sandbox.isolation).toBe("hardened");
});

test("isolation: unknown value ⇒ fail loudly (non-zero exit, stderr names the knob)", () => {
  const dir = mkdtempSync(join(tmpdir(), "mosoo-render-"));
  const outFile = join(dir, "selfhost.config.json");
  for (const bad of ["kata", "runc", "GVISOR"]) {
    const proc = Bun.spawnSync([
      "bun",
      SCRIPT,
      ...baseArgs(outFile),
      "tcp://mosoo-docker-proxy:2375",
      "",
      "",
      bad,
    ]);
    expect(proc.exitCode).not.toBe(0);
    expect(proc.stderr.toString()).toContain("MOSOO_SANDBOX_ISOLATION");
  }
  rmSync(dir, { recursive: true, force: true });
});

test("network pool knobs absent when env unset — byte fidelity for existing deployments", () => {
  const cfg = render();
  expect("sessionNetworkPool" in cfg.sandbox).toBe(false);
  expect("hostGuardCidrs" in cfg.sandbox).toBe(false);
  expect("enforce" in cfg.sandbox.egress).toBe(false);
});

test("network pool knobs rendered when set (29th–31st args)", () => {
  const cfg = render([
    "tcp://mosoo-docker-proxy:2375",
    "",
    "",
    "hardened",
    "10.200.0.0/12",
    "192.168.0.0/16, 10.10.0.0/16",
    "true",
  ]);
  expect(cfg.sandbox.sessionNetworkPool).toBe("10.200.0.0/12");
  expect(cfg.sandbox.hostGuardCidrs).toEqual(["192.168.0.0/16", "10.10.0.0/16"]);
  expect(cfg.sandbox.egress.enforce).toBe(true);
});

test("malformed guard token ⇒ fail loudly (non-zero exit, stderr names the knob)", () => {
  const dir = mkdtempSync(join(tmpdir(), "mosoo-render-"));
  const outFile = join(dir, "selfhost.config.json");
  for (const bad of ["192.168.0.0/xx", "192.168.0.0", "192.168.0.0/33"]) {
    const proc = Bun.spawnSync([
      "bun",
      SCRIPT,
      ...baseArgs(outFile),
      "tcp://mosoo-docker-proxy:2375",
      "",
      "",
      "hardened",
      "",
      bad,
      "",
    ]);
    expect(proc.exitCode).not.toBe(0);
    expect(proc.stderr.toString()).toContain("MOSOO_HOST_GUARD_CIDRS");
  }
  rmSync(dir, { recursive: true, force: true });
});
