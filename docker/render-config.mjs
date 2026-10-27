const [
  stateDir,
  gw,
  origin,
  transport,
  apiPortStr,
  minioPortStr,
  ak,
  sk,
  it,
  ba,
  rt,
  vr,
  driverImage,
  squidImage,
  egressMode,
  emailProvider,
  smtpHost,
  smtpPort,
  smtpUseTls,
  smtpUser,
  smtpPass,
  devBackdoor,
  vendorProbeRelaxed,
  outFile,
  dockerEndpoint = "tcp://mosoo-docker-proxy:2375",
  hostStateDir = "",
  extraPortsStr = "",
  isolationArg = "",
  sessionPoolArg = "",
  guardCidrsArg = "",
  enforceArg = "",
] = process.argv.slice(2);
const apiPort = Number(apiPortStr);
const minioPort = Number(minioPortStr);

// MOSOO_EGRESS_EXTRA_PORTS: comma/space-separated ports added to the squid Safe_ports/
// SSL_ports ACLs (non-standard model gateways are denied without it — Linux live evidence
// 2026-10-30). Fail loudly on a malformed token: a silently dropped port is an egress
// outage that reads as "the model is down".
const extraPorts = [
  ...new Set(
    extraPortsStr
      .split(/[\s,]+/)
      .filter((token) => token !== "")
      .map((token) => {
        const port = Number(token);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          throw new Error(
            `invalid MOSOO_EGRESS_EXTRA_PORTS token "${token}" — expected comma-separated integers 1-65535`,
          );
        }
        return port;
      }),
  ),
].sort((a, b) => a - b);

// MOSOO_SANDBOX_ISOLATION: "gvisor" puts HostConfig.Runtime=runsc on every session
// container (apps/selfhost/src/sandbox/create-spec.ts). The host must have runsc
// installed AND registered with the docker daemon first — otherwise
// provisioning fails with "Unknown runtime specified runsc". Unknown values fail loudly:
// a silently ignored isolation request would misreport the security posture.
const isolation = isolationArg === "" ? "hardened" : isolationArg;
if (isolation !== "hardened" && isolation !== "gvisor") {
  throw new Error(
    `invalid MOSOO_SANDBOX_ISOLATION "${isolationArg}" — expected "hardened" or "gvisor"`,
  );
}

// MOSOO_HOST_GUARD_CIDRS: comma/space-separated IPv4 CIDRs the session address pool must
// never overlap (host LAN / VPC ranges — sandbox-network-design.md §5). Fail loudly on a
// malformed token here; deeper validation (pool alignment, overlap with a declared guard)
// happens at startup via parseSelfHostConfig and the launcher.
const guardCidrs = guardCidrsArg
  .split(/[\s,]+/)
  .filter((token) => token !== "");
for (const token of guardCidrs) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(token);
  const prefix = m ? Number(m[5]) : NaN;
  if (!m || prefix > 32 || [m[1], m[2], m[3], m[4]].some((o) => Number(o) > 255)) {
    throw new Error(
      `invalid MOSOO_HOST_GUARD_CIDRS token "${token}" — expected comma-separated IPv4 CIDRs (a.b.c.d/n)`,
    );
  }
}

const email =
  emailProvider === "smtp"
    ? {
        provider: "smtp",
        host: smtpHost,
        port: Number(smtpPort),
        useTls: smtpUseTls === "true",
        ...(smtpUser ? { username: smtpUser } : {}),
        ...(smtpPass ? { password: smtpPass } : {}),
      }
    : { provider: "file", dir: `${stateDir}/email` };

const squidHostPort = 3128;
const egress =
  egressMode === "proxy"
    ? {
        mode: "proxy",
        proxyOrigin: `http://${gw}:${squidHostPort}`,
        image: squidImage,
        hostPort: squidHostPort,
        // Omitted when empty — the schema default is [], and leaving the key off keeps the
        // rendered file byte-identical to pre-knob deployments.
        ...(extraPorts.length > 0 ? { extraPorts } : {}),
        // Same rule for enforce: only "true" writes the key (schema default false).
        ...(enforceArg === "true" ? { enforce: true } : {}),
      }
    : { mode: "none" };

const cfg = {
  stateDir,
  // Daemon-visible path of the same state tree (compose lane file binds); omitted when
  // empty — the direct lane shares the daemon's filesystem and needs no override.
  ...(hostStateDir !== "" ? { hostStateDir } : {}),
  internalToken: it,
  api: { host: "0.0.0.0", port: apiPort, publicOrigin: origin },
  auth: { devBackdoor: devBackdoor === "true" },
  vendorProbeRelaxed: vendorProbeRelaxed === "true",
  sidecar: { host: "127.0.0.1", port: 8790 },
  emailBridge: { host: "127.0.0.1", port: 8791 },
  objectStorage: {
    endpoint: `http://${gw}:${minioPort}`,
    region: "us-east-1",
    accessKeyId: ak,
    secretAccessKey: sk,
    buckets: { file: "mosoo-file", backup: "mosoo-sandbox-state" },
  },
  queue: { deliveryEnabled: true, leaseTimeoutMs: 900_000 },
  email,
  sandbox: {
    image: driverImage,
    docker: { endpoint: dockerEndpoint, apiVersion: "v1.43" },
    lifecycleBridge: { host: "127.0.0.1", port: 8792 },
    transport,
    isolation,
    controlNetwork: "mosoo-control",
    sessionNetworkPrefix: "mosoo-sbx-",
    expectedDaemonVersion: "0.12.9",
    controlOrigin: `http://${gw}:${apiPort}`,
    // Unset ⇒ keys omitted (byte fidelity for existing deployments; schema defaults apply).
    ...(sessionPoolArg !== "" ? { sessionNetworkPool: sessionPoolArg } : {}),
    ...(guardCidrs.length > 0 ? { hostGuardCidrs: guardCidrs } : {}),
    egress,
  },
  secrets: {
    betterAuthSecret: ba,
    runtimeActionTokenSecret: rt,
    vaultRootSecret: vr,
  },
};

require("node:fs").writeFileSync(outFile, JSON.stringify(cfg, null, 2));
