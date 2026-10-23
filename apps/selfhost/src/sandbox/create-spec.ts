import type { SandboxBlock } from "../config";

export const SANDBOX_MANAGED_LABEL = "mosoo.managed";
export const SANDBOX_ID_LABEL = "mosoo.sandbox-id";

export function sessionNetworkName(sandbox: SandboxBlock, sandboxId: string): string {
  return `${sandbox.sessionNetworkPrefix}${sandboxId}`;
}

// ruling R-P2-39 (supersedes the internal-flag element of R-P2-20; lineage R-P2-2 → R-P2-20 →
// R-P2-36 → R-P2-39): mosoo-owned bridges are ROUTED (Internal:false). probe6 proved an
// internal net leaves the session container with no default route and no host.docker.internal,
// so the pure dial-out driver can never reach controlOrigin; probe6b (Docker Desktop 28.3.3)
// kept lateral A→B session/control-IP:3000 TIMEOUT with ICC off, so per-session-bridge
// isolation + enable_icc:"false" are retained as the lateral containment. spec §3:159
// whitelist-passthrough presumes a routed path to the proxy/worker, and the squid container
// joins the control net (squid.ts NetworkMode=control) — an internal control net strands it.
// session net = one bridge per sandbox; the container joins NOTHING else — a control-net join
// (pre-D1-fix, dropped 2026-11-05) steals the default route and bypasses source-matched
// egress enforcement.
export function buildNetworkBody(name: string, subnet?: string): Record<string, unknown> {
  return {
    Name: name,
    Driver: "bridge",
    Internal: false,
    EnableIPv6: false,
    Options: { "com.docker.network.bridge.enable_icc": "false" },
    // Explicit /24 from the session address pool (design §5) bypasses Docker's built-in
    // allocator, which hands out whole /16 blocks (~13 concurrent bridges max) and would
    // strand the source-address audit trail. Omitted without subnet ⇒ legacy shape.
    ...(subnet === undefined ? {} : { IPAM: { Driver: "default", Config: [{ Subnet: subnet }] } }),
  };
}

// ruling R-P2-3 instance map; ruling R-P2-4 writable fs, no dedicated volume in v1.
export function buildContainerCreateBody(
  sandbox: SandboxBlock,
  sandboxId: string,
): Record<string, unknown> {
  const it = sandbox.instanceType;
  return {
    Image: sandbox.image,
    Labels: { [SANDBOX_MANAGED_LABEL]: "true", [SANDBOX_ID_LABEL]: sandboxId },
    Env: [],
    ExposedPorts: {},
    WorkingDir: "/",
    HostConfig: {
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges"],
      PidsLimit: it.pidsLimit,
      NanoCpus: Math.round(it.cpus * 1_000_000_000),
      Memory: it.memoryMiB * 1024 * 1024,
      MemorySwappiness: 0,
      ...(sandbox.isolation === "gvisor" ? { Runtime: sandbox.runtimeName } : {}),
      AutoRemove: false,
      NetworkMode: sessionNetworkName(sandbox, sandboxId),
      PortBindings: {},
    },
  };
}
