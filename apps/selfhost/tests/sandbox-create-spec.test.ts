import { describe, expect, test } from "bun:test";

import { parseSelfHostConfig } from "../src/config";
import {
  buildContainerCreateBody,
  buildNetworkBody,
  sessionNetworkName,
  SANDBOX_ID_LABEL,
  SANDBOX_MANAGED_LABEL,
} from "../src/sandbox/create-spec";

// base fixture replicated from tests/config.test.ts (module-level `base`, not exported)
// plus only the `sandbox` key, per controller resolution of brief Step 1.
const cfg = parseSelfHostConfig(
  JSON.stringify({
    stateDir: "/tmp/ms",
    internalToken: "0123456789abcdef0123",
    api: { host: "127.0.0.1", port: 8787, publicOrigin: "http://127.0.0.1:8787" },
    sidecar: { host: "127.0.0.1", port: 8790 },
    emailBridge: { host: "127.0.0.1", port: 8791 },
    objectStorage: {
      endpoint: "http://127.0.0.1:9000",
      region: "us-east-1",
      accessKeyId: "ak",
      secretAccessKey: "sk",
      buckets: { file: "mosoo-file", backup: "mosoo-sandbox-state" },
    },
    queue: {},
    email: { provider: "file", dir: "/tmp/ms/outbox" },
    sandbox: { image: "mosoo-driver:plan2" },
    secrets: {
      betterAuthSecret: "a".repeat(32),
      runtimeActionTokenSecret: "b".repeat(32),
      vaultRootSecret: "c".repeat(32),
    },
  }),
)!;
const sandbox = cfg.sandbox!;

describe("buildContainerCreateBody", () => {
  const body = buildContainerCreateBody(sandbox, "01ABC") as any;
  test("image + labels + no published ports", () => {
    expect(body.Image).toBe("mosoo-driver:plan2");
    expect(body.Labels[SANDBOX_MANAGED_LABEL]).toBe("true");
    expect(body.Labels[SANDBOX_ID_LABEL]).toBe("01ABC");
    expect(body.ExposedPorts).toEqual({});
    expect(body.HostConfig.PortBindings).toEqual({});
  });
  test("hardening baseline per spec §6.3", () => {
    expect(body.HostConfig.CapDrop).toEqual(["ALL"]);
    expect(body.HostConfig.SecurityOpt).toEqual(["no-new-privileges"]);
    expect(body.HostConfig.PidsLimit).toBe(512);
    expect(body.HostConfig.NanoCpus).toBe(1_000_000_000);
    expect(body.HostConfig.Memory).toBe(2048 * 1024 * 1024);
    expect(body.HostConfig.MemorySwappiness).toBe(0);
    expect(body.HostConfig.AutoRemove).toBe(false);
  });
  test("session network is NetworkMode (control net attached post-create)", () => {
    expect(body.HostConfig.NetworkMode).toBe(sessionNetworkName(sandbox, "01ABC"));
  });
  test("gvisor isolation adds --runtime equivalent", () => {
    const g = buildContainerCreateBody(
      { ...sandbox, isolation: "gvisor", runtimeName: "runsc" },
      "01ABC",
    ) as any;
    expect(g.HostConfig.Runtime).toBe("runsc");
    const h = buildContainerCreateBody({ ...sandbox, isolation: "hardened" }, "01ABC") as any;
    expect(h.HostConfig.Runtime).toBeUndefined();
  });
  test("ENTRYPOINT daemon: no Cmd override", () => {
    expect(body.Cmd).toBeUndefined();
    expect(body.Entrypoint).toBeUndefined();
  });
});

describe("buildNetworkBody", () => {
  test("routed bridge, ICC off — per-session bridge isolation retained (R-P2-39)", () => {
    const n = buildNetworkBody("mosoo-control") as any;
    expect(n.Name).toBe("mosoo-control");
    expect(n.Driver).toBe("bridge");
    // R-P2-39 supersedes the R-P2-20 internal-flag element: the in-container driver must
    // dial out to controlOrigin, and the control net needs a route for the squid container.
    // probe6b (Docker Desktop 28.3.3): Internal:true leaves no default route and makes
    // host.docker.internal unresolvable; lateral A→B stays TIMEOUT with ICC off.
    expect(n.Internal).toBe(false);
    expect(n.EnableIPv6).toBe(false);
    expect(n.Options["com.docker.network.bridge.enable_icc"]).toBe("false");
  });
  test("pins an explicit /24 via IPAM when given; omitted otherwise", () => {
    const body = buildNetworkBody("mosoo-sbx-abc", "172.16.7.0/24") as any;
    expect(body.IPAM).toEqual({ Driver: "default", Config: [{ Subnet: "172.16.7.0/24" }] });
    expect(buildNetworkBody("mosoo-sbx-abc")["IPAM"]).toBeUndefined(); // no subnet ⇒ legacy shape
  });
});
