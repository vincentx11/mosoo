import { z } from "zod";

import { isValidCidr, isValidPoolCidr } from "./sandbox/network-pool";

const emailFile = z.object({ provider: z.literal("file"), dir: z.string() });
const emailSmtp = z.object({
  provider: z.literal("smtp"),
  host: z.string(),
  port: z.number().int().default(587),
  useTls: z.boolean().default(false),
  username: z.string().optional(),
  password: z.string().optional(),
  // M11-1: socket timeout (connect + idle) so a stalled SMTP peer can't wedge the bridge.
  timeoutMs: z.number().int().positive().default(15_000),
  // Optional escape hatch: disable TLS cert verification. Not recommended;
  // the default is strict verification, the correct posture for auth mail.
  tlsInsecure: z.boolean().optional(),
});

const sandboxInstanceType = z.object({
  cpus: z.number().positive().default(1),
  memoryMiB: z.number().int().positive().default(2048),
  pidsLimit: z.number().int().positive().default(512),
});

const sandboxEgress = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("none") }),
  z.object({
    mode: z.literal("proxy"),
    // 容器侧可达的代理 origin（bridge 网关 IP 或宿主 LAN IP + published port）
    proxyOrigin: z.string().url(),
    // R-P2-43 closed in Plan-3: the mutable `6-24.04_beta` default never existed in
    // any registry. Same digest the compose/entrypoint lanes pin.
    image: z
      .string()
      .default(
        "ubuntu/squid@sha256:6a097f68bae708cedbabd6188d68c7e2e7a38cedd05a176e1cc0ba29e3bbe029",
      ),
    hostPort: z.number().int().default(3128),
    // 追加放行的非标出口端口（渲染进 squid 的 SSL_ports/Safe_ports ACL）。默认 80/443/8080/3128
    // 之外的模型网关端口（如 http://gateway:9201）会被 `deny !Safe_ports` / `deny CONNECT
    // !SSL_ports` 拦下（Linux 实跑 2026-10-30 实测）。渲染层去重且跳过已内置端口，空数组时
    // squid.conf 与历史逐字节一致——不设该键的存量部署不会触发配置更新。
    extraPorts: z.array(z.number().int().min(1).max(65535)).default([]),
    // MOSOO_EGRESS_ENFORCE=true — the operator declares the host carries the static
    // egress rules (docker/egress-rules.sh, sandbox-network-design.md §6). The platform
    // never touches the firewall; the flag only drives startup warnings and the
    // production-profile checks.
    enforce: z.boolean().default(false),
  }),
]);

const sandboxBlock = z.object({
  image: z.string().min(1),
  docker: z
    .object({
      endpoint: z.string().default("tcp://mosoo-docker-proxy:2375"), // 或 "/var/run/docker.sock"（直挂回退，见 README）
      apiVersion: z.string().default("v1.43"),
    })
    .prefault({}),
  lifecycleBridge: z
    .object({
      host: z.string().default("127.0.0.1"),
      port: z.number().int().default(8792),
    })
    .prefault({}),
  transport: z.enum(["direct", "exec-proxy"]).default("direct"),
  isolation: z.enum(["hardened", "gvisor"]).default("hardened"),
  runtimeName: z.string().default("runsc"),
  controlNetwork: z.string().default("mosoo-control"),
  sessionNetworkPrefix: z.string().default("mosoo-sbx-"),
  expectedDaemonVersion: z.string().default("0.12.9"),
  daemonPort: z.number().int().default(3000),
  readyTimeoutMs: z.number().int().positive().default(30_000),
  controlOrigin: z.string().url().optional(),
  instanceType: sandboxInstanceType.prefault({}),
  // Session address pool: every session bridge gets an explicit /24 from this range
  // (sandbox-network-design.md §5). Must be aligned and at most /24 so it splits into
  // whole bridges; malformed values fail at startup, never silently fall back.
  sessionNetworkPool: z
    .string()
    .refine(isValidPoolCidr, {
      message: "sandbox.sessionNetworkPool must be an aligned IPv4 CIDR with prefix <= /24",
    })
    .default("172.16.0.0/12"),
  // Host LAN / VPC CIDRs the pool must never overlap; the launcher fails fast on a hit.
  hostGuardCidrs: z
    .array(z.string().refine(isValidCidr, { message: "hostGuardCidrs entries must be IPv4 CIDRs" }))
    .default([]),
  egress: sandboxEgress.prefault({
    mode: "proxy",
    proxyOrigin: "http://127.0.0.1:3128",
    hostPort: 3128,
  }),
});

export const selfHostConfigSchema = z.object({
  stateDir: z.string().min(1),
  // The same state tree as seen by the docker DAEMON host. HostConfig.Binds sources are
  // resolved against the daemon's own filesystem, so when the launcher runs inside a
  // container (the compose lane) its stateDir is invisible to the daemon and a missing
  // source path is silently auto-created as a DIRECTORY, breaking file binds (Linux VM
  // live incident 2026-10-30: squid start failed with "not a directory" in a restart
  // loop). Set to the host-absolute path of the directory compose bind-mounts at
  // stateDir. Unset ⇒ bind sources use stateDir verbatim (direct-run lane: the daemon
  // shares this filesystem, so the paths are identical — behavior unchanged).
  hostStateDir: z.string().min(1).optional(),
  internalToken: z.string().min(16),
  api: z.object({
    host: z.string().default("127.0.0.1"),
    port: z.number().int().default(8787),
    publicOrigin: z.string().url(),
  }),
  auth: z
    .object({
      // Forces the @mosoo.ai development login backdoor on beyond a loopback
      // origin. Rendered from MOSOO_DEV_BACKDOOR=true in docker/.env; the
      // entrypoint warns loudly. Development/PoC only.
      devBackdoor: z.boolean().default(false),
    })
    .prefault({}),
  // Skips the vendor base-URL SSRF validation (https-only + private-host
  // block) so credentials can point at LAN model servers over http://.
  // Rendered from MOSOO_VENDOR_PROBE_RELAXED=true in docker/.env; the
  // entrypoint warns about the SSRF trade-off. Trusted networks only.
  vendorProbeRelaxed: z.boolean().default(false),
  sidecar: z.object({
    host: z.string().default("127.0.0.1"),
    port: z.number().int().default(8790),
  }),
  emailBridge: z.object({
    host: z.string().default("127.0.0.1"),
    port: z.number().int().default(8791),
  }),
  objectStorage: z.object({
    endpoint: z.string().url(),
    region: z.string().default("us-east-1"),
    accessKeyId: z.string(),
    secretAccessKey: z.string(),
    buckets: z.object({
      file: z.string().default("mosoo-file"),
      backup: z.string().default("mosoo-sandbox-state"),
    }),
  }),
  queue: z
    .object({
      deliveryEnabled: z.boolean().default(true),
      // must exceed ENVIRONMENT_PACKAGE_ARTIFACT_MAX_BUILD_MS (600_000) — ruling R-P2-5
      leaseTimeoutMs: z.number().int().positive().default(900_000),
    })
    .prefault({ deliveryEnabled: true }),
  email: z.discriminatedUnion("provider", [emailFile, emailSmtp]),
  sandbox: sandboxBlock.optional(),
  secrets: z.object({
    betterAuthSecret: z.string().min(16),
    runtimeActionTokenSecret: z.string().min(16),
    vaultRootSecret: z.string().min(16),
  }),
});

export type SelfHostConfig = z.infer<typeof selfHostConfigSchema>;

export function parseSelfHostConfig(raw: unknown): SelfHostConfig | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === "string" && raw.trim() === "") return null;
  const value = typeof raw === "string" ? JSON.parse(raw) : raw;
  // R-P3-SOCK: the compose lane talks to the daemon through the allow-listed
  // mosoo-docker-proxy (tcp://); a direct unix socket path stays legal for
  // single-host installs (MOSOO_DOCKER_ENDPOINT=/var/run/docker.sock + sock mount).
  const sandboxCfg = (value as Record<string, unknown>)?.["sandbox"] as
    | Record<string, unknown>
    | undefined;
  const dockerCfg = sandboxCfg?.["docker"] as Record<string, unknown> | undefined;
  const endpoint = dockerCfg?.["endpoint"] as string | undefined;
  if (endpoint !== undefined && !endpoint.startsWith("tcp://") && !endpoint.startsWith("/")) {
    return null;
  }
  return selfHostConfigSchema.parse(value);
}

export function sidecarUrl(cfg: SelfHostConfig): string {
  return `http://${cfg.sidecar.host}:${cfg.sidecar.port}`;
}
export function sidecarDbPath(cfg: SelfHostConfig): string {
  return `${cfg.stateDir}/d1/mosoo.sqlite`;
}
export function emailBridgeUrl(cfg: SelfHostConfig): string {
  return `http://${cfg.emailBridge.host}:${cfg.emailBridge.port}`;
}

const DO_CLASS_VARS = {
  APP_NAME: "mosoo",
  MOSOO_ENVIRONMENT: "selfhost",
  SANDBOX_FILE_BUCKET_LOCAL: "true",
  MOSOO_RUNTIME_IMAGES_ENABLED: "false",
  // Shim for the business-side existence checks on CLOUDFLARE_ACCOUNT_ID (native-checkpoint
  // restore, sandbox bucket mount, backup-endpoint resolution): all three readers use the
  // account id ONLY when BACKUP_BUCKET_ENDPOINT / local-bucket is absent, and self-host always
  // sets both below — this value must pass a non-empty check and must never reach a URL.
  // Unresolvable on purpose: if a future path ever builds "https://selfhost.r2…" it fails
  // loudly instead of reaching a real account.
  CLOUDFLARE_ACCOUNT_ID: "selfhost",
} as const;

export function workerVars(cfg: SelfHostConfig): {
  vars: Record<string, string>;
  jsonBindings: Record<string, string>;
} {
  return {
    vars: {
      ...DO_CLASS_VARS,
      ...(cfg.sandbox !== undefined
        ? {
            MOSOO_RUNTIME_CONTROL_ORIGIN: cfg.sandbox.controlOrigin ?? cfg.api.publicOrigin,
          }
        : {}),
      ...(cfg.sandbox?.egress.mode === "proxy"
        ? {
            MOSOO_RUNTIME_HTTP_PROXY: cfg.sandbox.egress.proxyOrigin,
            MOSOO_RUNTIME_HTTPS_PROXY: cfg.sandbox.egress.proxyOrigin,
            // The driver dials the control plane on its way back with results; that lane must
            // NOT traverse the sandbox egress filter — squid's CONNECT/deny rules answer the
            // platform RPC with 403 and the run dies as "Connection error." (Linux live
            // evidence 2026-10-30). The business provisioning merges this host with its
            // loopback defaults into the driver's NO_PROXY/no_proxy.
            MOSOO_RUNTIME_NO_PROXY: new URL(cfg.sandbox.controlOrigin ?? cfg.api.publicOrigin)
              .hostname,
          }
        : {}),
      WEB_ORIGIN: cfg.api.publicOrigin,
      ...(cfg.auth.devBackdoor ? { MOSOO_DEV_BACKDOOR: "true" } : {}),
      ...(cfg.vendorProbeRelaxed ? { MOSOO_VENDOR_PROBE_RELAXED: "true" } : {}),
      AUTH_EMAIL_FROM: "mosoo@selfhost.local",
      FILE_BUCKET_NAME: cfg.objectStorage.buckets.file,
      BACKUP_BUCKET_NAME: cfg.objectStorage.buckets.backup,
      SANDBOX_STATE_BUCKET_NAME: cfg.objectStorage.buckets.backup,
      BACKUP_BUCKET_ENDPOINT: cfg.objectStorage.endpoint,
      R2_ACCESS_KEY_ID: cfg.objectStorage.accessKeyId,
      R2_SECRET_ACCESS_KEY: cfg.objectStorage.secretAccessKey,
      BETTER_AUTH_SECRET: cfg.secrets.betterAuthSecret,
      RUNTIME_ACTION_TOKEN_SECRET: cfg.secrets.runtimeActionTokenSecret,
      VAULT_ROOT_SECRET: cfg.secrets.vaultRootSecret,
    },
    jsonBindings: { MOSOO_SELFHOST_CONFIG: JSON.stringify(cfg) },
  };
}

export type SandboxBlock = z.infer<typeof sandboxBlock>;

export function lifecycleBridgeUrl(cfg: SelfHostConfig): string {
  if (cfg.sandbox === undefined) {
    throw new Error("lifecycle bridge requested but config.sandbox is absent");
  }
  return `http://${cfg.sandbox.lifecycleBridge.host}:${cfg.sandbox.lifecycleBridge.port}`;
}
