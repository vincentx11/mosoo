import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

import type { SelfHostConfig } from "../config";
import { buildNetworkBody } from "./create-spec";
import type { DockerClient } from "./docker-client";

export const SQUID_CONTAINER_NAME = "mosoo-squid";

// Container-side listen port — the PortBindings KEY, NOT the published host port
// (sandbox.egress.hostPort is only the host side of the DNAT). A single source keeps the
// rendered http_port and the binding target from drifting apart (R-P2-45 layer 2: squid
// FATALs outright with no http_port).
const SQUID_CONTAINER_PORT = 3128;

export function renderSquidConf(cfg: SelfHostConfig): string {
  const sandbox = cfg.sandbox;
  if (sandbox === undefined || sandbox.egress.mode !== "proxy") {
    throw new Error("squid configuration requested but sandbox.egress is not in proxy mode");
  }
  // extraPorts 追加旋钮（Linux 实跑 2026-10-30：非标端口模型网关被 deny !Safe_ports 拦死）。
  // 两条 ACL 都吃同一份去重升序的追加值，各自跳过自己已内置的端口——追加为空时渲染结果与
  // 历史逐字节一致，存量部署重启不会被误判为配置变化。
  const SSL_PORTS_DEFAULT = [443];
  const SAFE_PORTS_DEFAULT = [80, 443, 8080, 3128];
  const extras = [...new Set(sandbox.egress.extraPorts)].sort((a, b) => a - b);
  const sslExtras = extras.filter((p) => !SSL_PORTS_DEFAULT.includes(p));
  const safeExtras = extras.filter((p) => !SAFE_PORTS_DEFAULT.includes(p));
  return (
    [
      // R-P2-45 (live-proven on ubuntu/squid 6.13, Docker Desktop 28.3.3): http_port MUST be
      // present ("No forward-proxy ports configured" FATAL otherwise), and the access log goes
      // to the FILE via daemon: — stdio:/dev/stdout FATALs once squid drops privileges, because
      // the 'proxy' user cannot reopen the container's stdout fd. The image entrypoint's own
      // pattern forwards file logs to stdout (`tail -F /var/log/squid/*.log`).
      // No pinger_options directive exists: it was REMOVED in 6.x — squid 6.13 ALWAYS starts the
      // ICMP pinger, so the create body grants NET_RAW via CapAdd (R-P2-45 layer 4).
      `http_port ${SQUID_CONTAINER_PORT}`,
      `acl SSL_ports port ${[...SSL_PORTS_DEFAULT, ...sslExtras].join(" ")}`,
      `acl Safe_ports port ${[...SAFE_PORTS_DEFAULT, ...safeExtras].join(" ")}`,
      "acl CONNECT method CONNECT",
      // v1 egress stance (spec §3.1): private/ULA/link-local/reserved unreachable through proxy.
      // Control-plane reach (MinIO/worker) rides gateway-published ports directly, not this proxy.
      "acl mosoo_rfc1918 dst 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16",
      "acl mosoo_ula dst fc00::/7",
      "acl mosoo_linklocal dst 169.254.0.0/16",
      "acl mosoo_reserved_ports port 22 25 135 137 138 139 445 3389",
      "http_access deny !Safe_ports",
      "http_access deny CONNECT !SSL_ports",
      "http_access deny mosoo_linklocal",
      "http_access deny mosoo_rfc1918",
      "http_access deny mosoo_ula",
      "http_access deny mosoo_reserved_ports",
      "http_access allow all",
      "cache deny all",
      "access_log daemon:/var/log/squid/access.log",
    ].join("\n") + "\n"
  );
}

export async function ensureSquid(
  client: DockerClient,
  cfg: SelfHostConfig,
  writeFile: (path: string, contents: string) => Promise<void>,
): Promise<{
  started: boolean;
  confPath: string;
  confDrift: boolean;
  reconfigured: "ok" | "failed" | "skipped";
}> {
  const sandbox = cfg.sandbox;
  if (sandbox === undefined || sandbox.egress.mode !== "proxy") {
    throw new Error("ensureSquid called but sandbox egress is not in proxy mode");
  }
  const confPath = `${cfg.stateDir}/sandbox/squid.conf`;
  // The bind source is DAEMON-side: with hostStateDir set (compose lane — the daemon cannot
  // see the launcher container's own paths) it replaces the source prefix; unset keeps the
  // historical verbatim-stateDir bind (direct lane, shared filesystem). The write above
  // stays container-side regardless (the launcher reads confPath back for drift detection).
  const bindSource = `${cfg.hostStateDir ?? cfg.stateDir}/sandbox/squid.conf`;
  mkdirSync(dirname(confPath), { recursive: true });
  const rendered = renderSquidConf(cfg);
  const previous = existsSync(confPath) ? readFileSync(confPath, "utf8") : null;
  await writeFile(confPath, rendered);
  // R-P2-39 (supersedes R-P2-20 internal-flag element): control net is routed (the squid
  // container joins it and needs a route); ICC-off is retained.
  await client.ensureNetwork(sandbox.controlNetwork, buildNetworkBody(sandbox.controlNetwork));
  const existing = await client.inspect(SQUID_CONTAINER_NAME);
  const confDrift = previous !== null && previous !== rendered;
  let reconfigured: "ok" | "failed" | "skipped" = "skipped";
  if (existing?.running) {
    if (confDrift) {
      // R-P3-SQUIDCONF: squid serves the config it parsed at boot; silent drift on a
      // bind-mounted conf is a security surprise (final review N3). Push the new config
      // in-process; stay loud when the push fails, never die on it.
      try {
        const r = await client.exec(SQUID_CONTAINER_NAME, ["squid", "-k", "reconfigure"]);
        reconfigured = r.exitCode === 0 ? "ok" : "failed";
      } catch {
        reconfigured = "failed";
      }
      if (reconfigured === "failed") {
        console.error(
          "[selfhost] WARN: squid.conf changed but `squid -k reconfigure` failed — egress policy below reflects the OLD config until the container restarts.",
        );
      }
    }
    return { started: false, confPath, confDrift, reconfigured };
  }
  if (existing !== null) {
    // R-P3-SQUIDCONF: a container we (re)start parses the fresh conf at boot — drift needs
    // no push here; the flags stay same-shape for callers (reconfigured stays "skipped").
    await client.start(existing.containerId);
    return { started: true, confPath, confDrift, reconfigured };
  }
  const body = {
    Image: sandbox.egress.image,
    Labels: { "mosoo.managed": "true", "mosoo.role": "egress-proxy" },
    HostConfig: {
      NetworkMode: sandbox.controlNetwork,
      RestartPolicy: { Name: "unless-stopped" },
      PortBindings: {
        [`${SQUID_CONTAINER_PORT}/tcp`]: [
          { HostIp: cfg.api.host, HostPort: String(sandbox.egress.hostPort) },
        ],
      },
      Binds: [`${bindSource}:/etc/squid/squid.conf:ro`],
      CapDrop: ["ALL"],
      // R-P2-45 (live-proven): CapDrop ALL alone is fatal for ubuntu/squid — SETUID/SETGID let
      // squid drop to 'proxy' (setgid EPERM ⇒ debug.cc:606 assert SIGABRT); CHOWN covers the
      // on-disk swap/cache dir creation; NET_RAW feeds the ICMP pinger squid 6.13 always starts
      // (pinger_options removed in 6.x, so caps are the only knob). This is the ONLY capability
      // grant in the self-host stack and the container sits on the control net; production
      // mitigation is the DOCKER-USER firewall leg (runbook backlog).
      CapAdd: ["SETUID", "SETGID", "CHOWN", "NET_RAW"],
      MemorySwappiness: 0,
    },
  };
  try {
    await client.createContainer(body, SQUID_CONTAINER_NAME);
  } catch (error) {
    if ((error as { status?: number }).status !== 404) throw error;
    await client.pull(sandbox.egress.image);
    await client.createContainer(body, SQUID_CONTAINER_NAME);
  }
  await client.start(SQUID_CONTAINER_NAME);
  // R-P3-SQUIDCONF: a freshly created container boots on the rendered conf — no push needed.
  return { started: true, confPath, confDrift, reconfigured };
}
