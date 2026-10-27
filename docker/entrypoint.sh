#!/bin/sh
# mosoo self-host entrypoint
#
# Idempotent bootstrap:
#   1. stateDir + secrets
#   2. gateway IP discovery (bridge gateway, override env, fallback 172.17.0.1)
#   3. publicOrigin discovery (env override, LAN IP fallback; loopback warning)
#   4. driver image (check present; REFUSE boot if missing — built host-side
#      once via the driver-bootstrap profile service, never in-container)
#   5. squid digest image pre-pull (only when egress=proxy; works around
#      splitImageRef mis-split of `@sha256:` refs in docker-client.ts:54-61)
#   6. render + validate selfhost config JSON
#   7. exec the launcher
#
# None of these steps echo secret values.

set -eu

log() { printf '[bootstrap] %s\n' "$*" >&2; }
die() { printf '[bootstrap] FATAL: %s\n' "$*" >&2; exit 1; }

# ---------------------------------------------------------------------------
# 1. stateDir + secrets
# ---------------------------------------------------------------------------
STATE_DIR="${STATE_DIR:-/var/lib/mosoo}"
mkdir -p "$STATE_DIR/deploy" "$STATE_DIR/email" "$STATE_DIR/d1" "$STATE_DIR/sandbox"

SECRETS_FILE="$STATE_DIR/deploy/secrets.env"
if [ ! -f "$SECRETS_FILE" ]; then
  log "generating fresh secrets -> $SECRETS_FILE"
  IT="$(openssl rand -hex 24)"
  BA="$(openssl rand -hex 24)"
  RT="$(openssl rand -hex 24)"
  VR="$(openssl rand -hex 24)"
  {
    printf 'MOSOO_INTERNAL_TOKEN=%s\n' "$IT"
    printf 'MOSOO_BETTER_AUTH_SECRET=%s\n' "$BA"
    printf 'MOSOO_RUNTIME_ACTION_TOKEN_SECRET=%s\n' "$RT"
    printf 'MOSOO_VAULT_ROOT_SECRET=%s\n' "$VR"
  } > "$SECRETS_FILE"
  chmod 600 "$SECRETS_FILE"
else
  log "reusing existing secrets at $SECRETS_FILE"
fi
# shellcheck disable=SC1090
. "$SECRETS_FILE"

# ---------------------------------------------------------------------------
# 2. gateway IP — bridge gateway of the default `bridge` network. Compose
#    publishes MinIO/squid on the host; sandbox containers reach them via
#    the docker0 gateway IP (host-published ports are DNAT'd and reachable
#    from any bridge). `host.docker.internal` is NOT available on native
#    Linux (only Docker Desktop).
# ---------------------------------------------------------------------------
if [ -n "${MOSOO_GATEWAY_IP:-}" ]; then
  GATEWAY_IP="$MOSOO_GATEWAY_IP"
  log "gateway IP (override): $GATEWAY_IP"
else
  GATEWAY_IP="$(docker network inspect bridge --format '{{range .IPAM.Config}}{{.Gateway}}{{end}}' 2>/dev/null || true)"
  if [ -z "$GATEWAY_IP" ]; then
    GATEWAY_IP="172.17.0.1"
    log "gateway IP (fallback): $GATEWAY_IP"
  else
    log "gateway IP (discovered): $GATEWAY_IP"
  fi
fi

# ---------------------------------------------------------------------------
# 3. publicOrigin — the origin browsers + sandbox callbacks call back to.
#    Defaults to the host's LAN IP (detected via `ip route get 1.1.1.1`).
#    If the result is loopback/absent the dev-auth backdoor is engaged
#    (see apps/selfhost/src/auth/better-auth.ts:71 isDevelopmentBackdoorLoopbackOrigin)
#    — warn loudly so the operator sets MOSOO_PUBLIC_ORIGIN.
# ---------------------------------------------------------------------------
if [ -n "${MOSOO_PUBLIC_ORIGIN:-}" ]; then
  PUBLIC_ORIGIN="$MOSOO_PUBLIC_ORIGIN"
  log "publicOrigin (override): $PUBLIC_ORIGIN"
else
  DETECTED_IP="$(ip route get 1.1.1.1 2>/dev/null | awk '{for(i=1;i<=NF;i++) if($i=="src") print $(i+1); exit}' || true)"
  if [ -n "$DETECTED_IP" ]; then
    PUBLIC_ORIGIN="http://${DETECTED_IP}:${API_PORT:-8787}"
  else
    PUBLIC_ORIGIN="http://127.0.0.1:${API_PORT:-8787}"
  fi
  log "publicOrigin (auto): $PUBLIC_ORIGIN"
fi

case "$PUBLIC_ORIGIN" in
  # NOTE: the `[::1]` branch MUST stay quoted — unquoted it is a POSIX glob
  # CHARACTER CLASS (one char of {':','1'}), which wrongly matched every
  # origin starting with "1" (e.g. http://10.0.0.53) and printed a false
  # loopback/backdoor warning. Found via Mac logs 2026-10-21.
  http://127.0.0.1*|http://localhost*|"http://[::1]"*)
    log "WARNING: publicOrigin is loopback — development auth backdoor ENABLED."
    log "WARNING: set MOSOO_PUBLIC_ORIGIN=http://<real-host>:8787 for any non-local deployment."
    ;;
esac

# ---------------------------------------------------------------------------
# 4. driver image — REFUSE if missing; never built in-container. Since
#    R-P3-SOCK mosoo-server carries no daemon socket, so the image is built
#    once host-side by the `driver-bootstrap` compose service (profile
#    `bootstrap`). Its build context MUST be apps/driver (R-P2-33: COPY
#    paths in the driver Containerfile are driver-root-relative).
# ---------------------------------------------------------------------------
DRIVER_IMAGE="${MOSOO_DRIVER_IMAGE:-mosoo-driver:compose}"
if ! docker image inspect "$DRIVER_IMAGE" >/dev/null 2>&1; then
  die "driver image $DRIVER_IMAGE not present. Build it once (no bun needed on the host):
      docker compose --profile bootstrap run --rm driver-bootstrap
    R-P3-SOCK: mosoo-server no longer carries the daemon socket, so first-boot
    builds run through that one-shot service instead of in-container."
fi
log "driver image present: $DRIVER_IMAGE"

# ---------------------------------------------------------------------------
# 5. squid image (only when egress=proxy). Pre-pull via docker CLI — the
#    launcher's splitImageRef (docker-client.ts:54-61) mis-splits `@sha256:`
#    refs (`lastIndexOf(":")` matches the `:` inside `sha256:…`), so a
#    launcher-side auto-pull would fail. `docker pull` handles digest refs
#    correctly. Idempotent: skip when already present locally.
# ---------------------------------------------------------------------------
EGRESS_MODE="${MOSOO_EGRESS:-proxy}"
SQUID_IMAGE="${MOSOO_SQUID_IMAGE:-ubuntu/squid@sha256:6a097f68bae708cedbabd6188d68c7e2e7a38cedd05a176e1cc0ba29e3bbe029}"
# Extra sandbox egress ports squid admits (comma/space separated). The built-in
# ACLs only allow 80/443/8080/3128 — a model gateway on any other port (e.g. an
# http LAN gateway on 9201) is denied by `deny !Safe_ports` / `deny CONNECT
# !SSL_ports` (Linux live evidence 2026-10-30). The renderer fails loudly on a
# malformed token. Empty (default) ⇒ squid.conf renders byte-identical to before.
EGRESS_EXTRA_PORTS="${MOSOO_EGRESS_EXTRA_PORTS:-}"
# Session address pool: /24 bridges are allocated from this range at session create
# (docs/selfhost/sandbox-network-design.md §5). Empty ⇒ platform default 172.16.0.0/12;
# the renderer omits the key when unset. Malformed values fail at config validation.
SESSION_NETWORK_POOL="${MOSOO_SESSION_NETWORK_POOL:-}"
# Host LAN / VPC CIDRs (comma/space separated) the pool must never overlap; the launcher
# dies on a hit. Malformed tokens fail the renderer loudly.
HOST_GUARD_CIDRS="${MOSOO_HOST_GUARD_CIDRS:-}"
# Declaration that the host carries the static egress rules — the platform NEVER touches
# the firewall; docker/egress-rules.sh (run by the operator as root) installs them.
EGRESS_ENFORCE="${MOSOO_EGRESS_ENFORCE:-false}"
if [ "$EGRESS_ENFORCE" = "true" ] && [ "$EGRESS_MODE" != "proxy" ]; then
  die "MOSOO_EGRESS_ENFORCE=true requires MOSOO_EGRESS=proxy."
fi
if [ "$EGRESS_ENFORCE" = "true" ]; then
  log "WARNING: MOSOO_EGRESS_ENFORCE=true is a declaration only — install the static rules on THIS host as root via docker/egress-rules.sh (install + verify) before serving tenants; the platform never touches the firewall."
fi
# Sandbox isolation: "gvisor" routes session containers to the runsc runtime, which the
# HOST must install and register with the docker daemon FIRST (p3-runsc-reverify procedure).
# Unregistered runtime fails container create with "Unknown runtime specified runsc".
SANDBOX_ISOLATION="${MOSOO_SANDBOX_ISOLATION:-hardened}"
if [ "$SANDBOX_ISOLATION" = "gvisor" ]; then
  log "WARNING: MOSOO_SANDBOX_ISOLATION=gvisor — session containers require runsc registered in /etc/docker/daemon.json on THIS host."
fi
if [ "$EGRESS_MODE" = "proxy" ]; then
  if ! docker image inspect "$SQUID_IMAGE" >/dev/null 2>&1; then
    log "pulling squid image: $SQUID_IMAGE"
    docker pull "$SQUID_IMAGE"
  else
    log "squid image present: $SQUID_IMAGE"
  fi
else
  log "egress mode=$EGRESS_MODE — skipping squid"
fi

# ---------------------------------------------------------------------------
# 6. render + validate selfhost config
#    Uses bun with a JS template so the output is always valid JSON; secrets
#    flow in from env, never from command-line arguments.
# ---------------------------------------------------------------------------
# R-P3-SOCK: single resolution of the docker control endpoint. Same value feeds
# the config renderer; the CLI already gets DOCKER_HOST from compose env.
DOCKER_ENDPOINT="${MOSOO_DOCKER_ENDPOINT:-tcp://mosoo-docker-proxy:2375}"
log "docker endpoint: $DOCKER_ENDPOINT"
# Host-absolute path of the state tree the daemon resolves file binds against (compose
# lane; see apps/selfhost/src/config.ts hostStateDir). Empty = omit from the config.
HOST_STATE_DIR="${MOSOO_HOST_STATE_DIR:-}"

TRANSPORT="${MOSOO_TRANSPORT:-direct}"
API_PORT="${API_PORT:-8787}"
MINIO_PORT="${MINIO_PORT:-9000}"
MINIO_ACCESS_KEY="${MINIO_ACCESS_KEY:-mosoo}"
MINIO_SECRET_KEY="${MINIO_SECRET_KEY:-mosoosecret}"
# Email provider: `file` (default) writes OTP messages to $STATE_DIR/email as
# JSON files; `smtp` delivers through the email bridge. NOTE: the sender
# address is pinned to mosoo@selfhost.local (apps/selfhost/src/config.ts:153
# AUTH_EMAIL_FROM) until a knob ships — strict providers may reject it.
EMAIL_PROVIDER="${MOSOO_EMAIL_PROVIDER:-file}"
SMTP_HOST="${SMTP_HOST:-}"
SMTP_PORT="${SMTP_PORT:-587}"
SMTP_USE_TLS="${SMTP_USE_TLS:-false}"
SMTP_USERNAME="${SMTP_USERNAME:-}"
SMTP_PASSWORD="${SMTP_PASSWORD:-}"
if [ "$EMAIL_PROVIDER" = "smtp" ] && [ -z "$SMTP_HOST" ]; then
  die "MOSOO_EMAIL_PROVIDER=smtp requires SMTP_HOST to be set."
fi
log "email provider: $EMAIL_PROVIDER"

# Development auth backdoor: `true` forces the @mosoo.ai no-OTP login on ANY
# origin (default off; it also engages implicitly on a loopback publicOrigin).
DEV_BACKDOOR="${MOSOO_DEV_BACKDOOR:-false}"
if [ "$DEV_BACKDOOR" = "true" ]; then
  log "WARNING: MOSOO_DEV_BACKDOOR=true — development @mosoo.ai backdoor FORCED ON."
  log "WARNING: anyone who can reach the API can sign in as ANY @mosoo.ai address."
  log "WARNING: PoC/dev on a closed network only — NEVER on a reachable deployment."
fi

# Production profile: refuse development-only postures at startup (if/fi form — a bare
# `&&` chain under `set -e` would exit on the false branch before die() runs).
PRODUCTION="${MOSOO_PRODUCTION:-false}"
if [ "$PRODUCTION" = "true" ]; then
  if [ "$EGRESS_MODE" = "none" ]; then
    die "MOSOO_PRODUCTION=true rejects MOSOO_EGRESS=none — sandbox egress must go through the proxy."
  fi
  if [ "$DEV_BACKDOOR" = "true" ]; then
    die "MOSOO_PRODUCTION=true rejects MOSOO_DEV_BACKDOOR=true — the login backdoor is development-only."
  fi
  log "production profile: MOSOO_PRODUCTION=true (egress=$EGRESS_MODE, dev backdoor off)"
fi

# Vendor base-URL validation: `true` relaxes the strict SSRF check so model
# provider credentials may use http:// and private/LAN hosts (Ollama, vLLM,
# one-api gateways on 192.168.x.x…). Default off; Cloudflare deploys never set it.
VENDOR_RELAXED="${MOSOO_VENDOR_PROBE_RELAXED:-false}"
if [ "$VENDOR_RELAXED" = "true" ]; then
  log "WARNING: MOSOO_VENDOR_PROBE_RELAXED=true — vendor base-URL SSRF validation RELAXED."
  log "WARNING: the API will fetch ANY http/https endpoint a credential points at,"
  log "WARNING: including loopback, private and cloud-metadata addresses."
  log "WARNING: trusted self-host networks only — NEVER on a multi-tenant deployment."
fi

CONFIG_FILE="$STATE_DIR/deploy/selfhost.config.json"

log "rendering config -> $CONFIG_FILE"

bun /opt/mosoo/docker/render-config.mjs "$STATE_DIR" "$GATEWAY_IP" "$PUBLIC_ORIGIN" "$TRANSPORT" "$API_PORT" \
      "$MINIO_PORT" "$MINIO_ACCESS_KEY" "$MINIO_SECRET_KEY" \
      "$MOSOO_INTERNAL_TOKEN" "$MOSOO_BETTER_AUTH_SECRET" \
      "$MOSOO_RUNTIME_ACTION_TOKEN_SECRET" "$MOSOO_VAULT_ROOT_SECRET" \
      "$DRIVER_IMAGE" "$SQUID_IMAGE" "$EGRESS_MODE" \
      "$EMAIL_PROVIDER" "$SMTP_HOST" "$SMTP_PORT" "$SMTP_USE_TLS" \
      "$SMTP_USERNAME" "$SMTP_PASSWORD" "$DEV_BACKDOOR" "$VENDOR_RELAXED" "$CONFIG_FILE" \
      "$DOCKER_ENDPOINT" "$HOST_STATE_DIR" "$EGRESS_EXTRA_PORTS" "$SANDBOX_ISOLATION" \
      "$SESSION_NETWORK_POOL" "$HOST_GUARD_CIDRS" "$EGRESS_ENFORCE"

log "validating config via parseSelfHostConfig"
cd /opt/mosoo
# bun -e passes argv starting at argv[1] (bun omits the [eval] slot node
# inserts); verified on current bun. Do not switch to node -e without fixing.
bun -e '
import { parseSelfHostConfig } from "./apps/selfhost/src/config.ts";
import { readFileSync } from "node:fs";
const f = process.argv[1];
const raw = readFileSync(f, "utf8");
const cfg = parseSelfHostConfig(JSON.parse(raw));
if (!cfg) { console.error("[bootstrap] FATAL: config failed to parse"); process.exit(1); }
console.log("[bootstrap] config OK: stateDir=" + cfg.stateDir + " origin=" + cfg.api.publicOrigin);
' "$CONFIG_FILE"

# ---------------------------------------------------------------------------
# 7. exec launcher
# ---------------------------------------------------------------------------
MOSOO_SELFHOST_CONFIG="$(cat "$CONFIG_FILE")"
export MOSOO_SELFHOST_CONFIG

log "handing off to launcher (bun apps/selfhost/bin/launcher.ts)"
exec bun /opt/mosoo/apps/selfhost/bin/launcher.ts
