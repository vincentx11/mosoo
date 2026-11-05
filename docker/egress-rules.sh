#!/usr/bin/env bash
# mosoo selfhost — deploy-time static egress rules for the session address pool.
#
# Implements docs/selfhost/sandbox-network-design.md section 6 (deny-by-default
# whitelist, source-matched). The platform application NEVER touches the host
# firewall; this operator-run script installs one static rule set covering the
# whole session pool (every session bridge is a /24 inside POOL, so one
# source-matched chain covers all sessions — nothing to re-install per session).
#
# Usage (as root, on the Docker host):
#   ./egress-rules.sh install [KEY=VALUE ...]   # idempotent; rebuilds chains
#   ./egress-rules.sh remove  [KEY=VALUE ...]   # drops only what install added
#   ./egress-rules.sh verify  [KEY=VALUE ...]   # FAIL lines + nonzero exit if absent
#
# Keys (defaults): POOL=172.16.0.0/12 — session address pool;
#   PROXY_PORT=3128 — squid host port (fixed in the rendered config, no .env key);
#   API_PORT=8787 — platform API host port;
#   SESSION_PREFIX=mosoo-sbx- — session network name prefix (config default);
#   ALLOW_DESTS=<unset> — REQUIRED for install: space/comma-separated IPv4
#   addresses or CIDRs the sessions dial for the proxy/API lanes (usually the
#   Docker host gateway IP, plus the host LAN IP if controlOrigin uses it).
#   Without it install REFUSES — the pre-2026-11-05 port-only rules let any
#   session borrow any external host listening on the same ports (design §6
#   registered residual, closed here);
#   ENV_FILE=<unset> — path to docker/.env. When set, MOSOO_SESSION_NETWORK_POOL,
#   API_PORT and MOSOO_EGRESS_ALLOW_DESTS are read from it with grep+cut only
#   (never sourced). Explicit KEY=VALUE arguments always win over ENV_FILE
#   values.
#
# Linux only: macOS (Docker Desktop) has no reachable host netfilter — install
# refuses with a reason there, and egress-enforcement claims hold on Linux only.

set -euo pipefail

EGRESS_CHAIN="MOSOO_EGRESS"
EGRESS_IN_CHAIN="MOSOO_EGRESS_IN"
EGRESS_JUMP_COMMENT="mosoo-egress-jump"
EGRESS_IN_JUMP_COMMENT="mosoo-egress-in-jump"

POOL="172.16.0.0/12"
PROXY_PORT="3128"
API_PORT="8787"
SESSION_PREFIX="mosoo-sbx-"
ALLOW_DESTS=""
ENV_FILE=""
POOL_SET=0
PROXY_SET=0
API_SET=0
DESTS_SET=0

die() {
  echo "egress-rules: $*" >&2
  exit 1
}

usage() {
  cat >&2 <<'EOF'
usage: egress-rules.sh install|remove|verify [KEY=VALUE ...]
  keys: POOL PROXY_PORT API_PORT SESSION_PREFIX ALLOW_DESTS ENV_FILE
EOF
  exit 2
}

# ---------------------------------------------------------------- guards ----

require_guards() {
  [ "$(id -u)" -eq 0 ] || die "must run as root — this script writes host firewall rules"
  [ "$(uname -s)" = "Linux" ] || die "$(uname -s) has no host iptables that Docker forwards through — egress enforcement exists only on Linux (macOS runs Docker inside a VM this script cannot reach); see docker/README.md"
  command -v iptables >/dev/null 2>&1 || die "iptables not found"
  command -v docker >/dev/null 2>&1 || die "docker CLI not found"
}

# ---------------------------------------------------------------- input ----

env_value() { # KEY -> the last matching line's value, quotes trimmed
  local key="$1" line val
  line=$(grep -E "^[[:space:]]*${key}=" "$ENV_FILE" | tail -n 1 || true)
  [ -n "$line" ] || return 0
  val=$(printf '%s' "$line" | cut -d= -f2-)
  val="${val%\"}"; val="${val#\"}"
  val="${val%\'}"; val="${val#\'}"
  printf '%s' "$val"
}

parse_args() {
  local kv
  for kv in "$@"; do
    case "$kv" in
      POOL=*) POOL="${kv#POOL=}"; POOL_SET=1 ;;
      PROXY_PORT=*) PROXY_PORT="${kv#PROXY_PORT=}"; PROXY_SET=1 ;;
      API_PORT=*) API_PORT="${kv#API_PORT=}"; API_SET=1 ;;
      SESSION_PREFIX=*) SESSION_PREFIX="${kv#SESSION_PREFIX=}" ;;
      ALLOW_DESTS=*) ALLOW_DESTS="${kv#ALLOW_DESTS=}"; DESTS_SET=1 ;;
      ENV_FILE=*) ENV_FILE="${kv#ENV_FILE=}" ;;
      *) die "unknown argument '$kv' (expected KEY=VALUE; keys: POOL PROXY_PORT API_PORT SESSION_PREFIX ALLOW_DESTS ENV_FILE)" ;;
    esac
  done
  if [ -n "$ENV_FILE" ]; then
    [ -f "$ENV_FILE" ] || die "ENV_FILE '$ENV_FILE' is not a file"
    # Only these keys exist in docker/.env. PROXY_PORT does not: the squid
    # host port lives in the rendered config (egress.hostPort, fixed 3128 at HEAD).
    if [ "$POOL_SET" -eq 0 ]; then
      kv=$(env_value MOSOO_SESSION_NETWORK_POOL)
      [ -n "$kv" ] && POOL="$kv"
    fi
    if [ "$API_SET" -eq 0 ]; then
      kv=$(env_value API_PORT)
      [ -n "$kv" ] && API_PORT="$kv"
    fi
    if [ "$DESTS_SET" -eq 0 ]; then
      kv=$(env_value MOSOO_EGRESS_ALLOW_DESTS)
      [ -n "$kv" ] && ALLOW_DESTS="$kv"
    fi
  fi
  [[ "$POOL" =~ ^[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}/[0-9]{1,2}$ ]] ||
    die "POOL '$POOL' is not an IPv4 CIDR"
  [[ "$PROXY_PORT" =~ ^[0-9]+$ ]] || die "PROXY_PORT '$PROXY_PORT' is not a number"
  [[ "$API_PORT" =~ ^[0-9]+$ ]] || die "API_PORT '$API_PORT' is not a number"
  # Normalize ALLOW_DESTS: commas to spaces, then every token must be a bare
  # IPv4 or an IPv4 CIDR (both spellings are legal for the conntrack match).
  ALLOW_DESTS="${ALLOW_DESTS//,/ }"
  local token
  for token in $ALLOW_DESTS; do
    [[ "$token" =~ ^[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}(/[0-9]{1,2})?$ ]] ||
      die "ALLOW_DESTS token '$token' is not an IPv4 address or CIDR"
  done
}

# ------------------------------------------------------------ primitives ----

has_jump() { # chain marker -> 0 if a rule carrying the comment marker exists
  iptables -S "$1" 2>/dev/null | grep -q -- "$2"
}

drop_jump() { # chain marker — delete every rule carrying the marker, top-down
  local chain="$1" marker="$2" pos
  # `iptables -S <chain>` prints a `-N <chain>` header for user-defined chains
  # (and can carry `-P`/`-N` lines for built-ins). Rule numbers count only the
  # `-A` lines, so filter to those BEFORE numbering — grep -n on the raw output
  # is off by one on user chains and deletes the WRONG rule (live evidence
  # 2026-11-04: a second install killed a stock DOCKER-USER rule). The comment
  # renders as /* marker */, so match the marker text, not one --comment spelling.
  while pos=$(iptables -S "$chain" 2>/dev/null | grep '^-A ' | grep -n -- "$marker" | head -n 1 | cut -d: -f1 || true); do
    [ -n "$pos" ] || break
    iptables -D "$chain" "$pos"
  done
}

rebuild_chain() { # chain — create if absent, flush if present
  local chain="$1"
  iptables -N "$chain" 2>/dev/null || iptables -F "$chain"
}

remove_chain() { # chain — flush + delete if present. -X refuses a NON-EMPTY chain
  # ("Directory not empty" — live evidence 2026-11-05: removing only the jumps
  # left the chains installed forever), and it refuses a chain still referenced
  # elsewhere — neither state should abort remove, so warn instead.
  local chain="$1"
  iptables -S "$chain" >/dev/null 2>&1 || return 0
  iptables -F "$chain" && iptables -X "$chain" ||
    echo "warning: $chain could not be deleted — check 'iptables -S $chain' for foreign references" >&2
}

# Every non-session docker network's IPv4 subnets, read live. Control-plane
# nets (mosoo-control, the compose default net, the stock bridge) can land
# inside POOL — the jump matches source, so squid/platform traffic would be
# caught by the session rules unless each such subnet RETURNs first.
# Return status is meaningful: nonzero means the network LIST could not be read
# in full (install_rules dies on it). A network that already exists no more —
# session teardown racing this enumeration — is the ONE routine per-network
# failure and is skipped; anything else (daemon hiccup, half-broken daemon
# whose `ls` still answers) would silently ship an incomplete exclude list,
# and a missing exclude means control-plane traffic hits the session DROP
# rules. Live evidence 2026-11-05: an earlier `die` inside this function ran
# in a command substitution subshell, which killed only the subshell — install
# then printed "installed:" with ZERO excludes and verify passed.
non_session_subnets() {
  local ids id info err name rest subnet
  ids=$(docker network ls -q) || return 1
  for id in $ids; do
    # one inspect carries name + subnets (two calls left a window where a name
    # could be read from one generation and subnets from the next)
    if ! err=$(docker network inspect -f '{{.Name}} {{range .IPAM.Config}}{{.Subnet}} {{end}}' "$id" 2>&1); then
      case "$err" in
        *"not found"*|*"No such network"*) continue ;;
      esac
      echo "egress-rules: docker network inspect $id failed: $err" >&2
      return 1
    fi
    info="$err"
    read -r name rest <<< "$info"
    case "$name" in
      "$SESSION_PREFIX"*) continue ;;
    esac
    for subnet in $rest; do
      # IPv4 CIDRs only — pools and jumps never carry IPv6 (EnableIPv6 is false)
      [[ "$subnet" =~ ^[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}/[0-9]{1,2}$ ]] || continue
      printf '%s\n' "$subnet"
    done
  done
}

# ---------------------------------------------------------------- actions ----

install_rules() {
  iptables -S DOCKER-USER >/dev/null 2>&1 ||
    die "DOCKER-USER chain missing — start the Docker daemon before installing"

  # Fail-secure default: without declared destinations the whitelist WOULD be
  # the old port-only shape (any external host on the same ports = a relay),
  # so install refuses instead of silently shipping the registered residual.
  [ -n "$ALLOW_DESTS" ] ||
    die "ALLOW_DESTS is unset (MOSOO_EGRESS_ALLOW_DESTS) — refusing to install port-only whitelist rows: declare the IPv4 address(es) sessions dial for the proxy/API lanes, typically the host gateway address in MOSOO_GATEWAY_IP plus the host LAN IP if controlOrigin uses one"

  # Materialized BEFORE any chain is touched: feeding the loops through
  # `done < <(...)` ran the function in a subshell, where a failed enumeration
  # could not abort install — the partial list below would ship chains with no
  # excludes at rc=0. Enumerating first also means a failed install leaves the
  # PREVIOUS full rule set in place (a die after the flush would leave the old
  # jumps pointing at empty chains — enforcement silently off, fail-open).
  # One snapshot keeps both chains' excludes identical.
  local subnets
  subnets=$(non_session_subnets | sort -u) ||
    die "cannot enumerate docker networks — is the daemon reachable?"

  rebuild_chain "$EGRESS_CHAIN"
  rebuild_chain "$EGRESS_IN_CHAIN"

  # MOSOO_EGRESS — order is the spec (design section 6), do not reshuffle.
  while IFS= read -r subnet; do
    [ -n "$subnet" ] || continue
    iptables -A "$EGRESS_CHAIN" -s "$subnet" -j RETURN
  done <<< "$subnets"
  iptables -A "$EGRESS_CHAIN" -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
  iptables -A "$EGRESS_CHAIN" -p udp --dport 53 -j RETURN
  iptables -A "$EGRESS_CHAIN" -p tcp --dport 53 -j RETURN
  # Published ports DNAT before FORWARD, so --dport here would be the CONTAINER
  # port; sessions dial the host port — match the original destination port.
  # The ORIGINAL destination ADDRESS is matched too (--ctorigdst, not -d:
  # post-DNAT -d already shows the container address): a port-only RETURN let
  # sessions borrow any external host listening on the same ports as an
  # unpoliced relay — the residual registered in design §6, closed 2026-11-05.
  local dest
  for dest in $ALLOW_DESTS; do
    iptables -A "$EGRESS_CHAIN" -m conntrack --ctorigdst "$dest" --ctorigdstport "$PROXY_PORT" -j RETURN
    iptables -A "$EGRESS_CHAIN" -m conntrack --ctorigdst "$dest" --ctorigdstport "$API_PORT" -j RETURN
  done
  iptables -A "$EGRESS_CHAIN" -m limit --limit 5/min -j LOG --log-prefix "mosoo-egress-drop: "
  iptables -A "$EGRESS_CHAIN" -j DROP

  # MOSOO_EGRESS_IN — pool-source packets reach INPUT on two real paths: a
  # session dialing a host-local listener (the §6 default-deny target), and any
  # container dialing a published port whose target sits on the SAME bridge —
  # Docker skips kernel DNAT same-subnet, the userland proxy answers in INPUT
  # (live evidence 2026-11-04: mosoo-server -> host :9000 died HERE even with
  # the FORWARD lane allowed). Hence the non-session RETURN excludes here too:
  # control-plane nets land inside POOL by default. DNS arrives via the
  # embedded-DNS redirect, post-DNAT on a random host port — --dport 53 never
  # matches, only the ORIGINAL destination port does.
  while IFS= read -r subnet; do
    [ -n "$subnet" ] || continue
    iptables -A "$EGRESS_IN_CHAIN" -s "$subnet" -j RETURN
  done <<< "$subnets"
  iptables -A "$EGRESS_IN_CHAIN" -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
  iptables -A "$EGRESS_IN_CHAIN" -p udp -m conntrack --ctorigdstport 53 -j RETURN
  iptables -A "$EGRESS_IN_CHAIN" -p tcp -m conntrack --ctorigdstport 53 -j RETURN
  iptables -A "$EGRESS_IN_CHAIN" -m limit --limit 5/min -j LOG --log-prefix "mosoo-egress-in-drop: "
  iptables -A "$EGRESS_IN_CHAIN" -j DROP

  # Jumps at position 1: DOCKER-USER ships as `-A DOCKER-USER -j RETURN`, so an
  # append would sit after Docker's blanket RETURN and never be evaluated.
  # Drop first so a changed POOL converges instead of stacking a second jump.
  drop_jump DOCKER-USER "$EGRESS_JUMP_COMMENT"
  iptables -I DOCKER-USER 1 -s "$POOL" -j "$EGRESS_CHAIN" -m comment --comment "$EGRESS_JUMP_COMMENT"
  drop_jump INPUT "$EGRESS_IN_JUMP_COMMENT"
  iptables -I INPUT 1 -s "$POOL" -j "$EGRESS_IN_CHAIN" -m comment --comment "$EGRESS_IN_JUMP_COMMENT"

  echo "installed: $EGRESS_CHAIN ($POOL -> proxy :$PROXY_PORT + api :$API_PORT to [$ALLOW_DESTS], dns, established; else log+drop)"
  echo "installed: $EGRESS_IN_CHAIN ($POOL -> established + dns by original port; host listeners else log+drop)"
}

remove_rules() {
  drop_jump DOCKER-USER "$EGRESS_JUMP_COMMENT"
  drop_jump INPUT "$EGRESS_IN_JUMP_COMMENT"
  remove_chain "$EGRESS_CHAIN"
  remove_chain "$EGRESS_IN_CHAIN"
  echo "removed: jumps + $EGRESS_CHAIN + $EGRESS_IN_CHAIN (nothing else touched)"
}

verify_rules() {
  local fail=0
  echo "iptables: $(iptables --version)"
  local chain marker base
  for entry in "DOCKER-USER $EGRESS_JUMP_COMMENT $EGRESS_CHAIN" "INPUT $EGRESS_IN_JUMP_COMMENT $EGRESS_IN_CHAIN"; do
    set -- $entry
    base="$1"; marker="$2"; chain="$3"
    if ! iptables -S "$chain" >/dev/null 2>&1; then
      echo "FAIL: chain $chain is missing"
      fail=1
      continue
    fi
    echo "--- $chain"
    iptables -S "$chain"
    if ! has_jump "$base" "$marker"; then
      echo "FAIL: no jump '$marker' in $base"
      fail=1
    elif ! iptables -S "$base" | grep -- "$marker" | grep -q -- "-s $POOL "; then
      # a stale jump is a silent no-op for the configured pool — treat it as missing
      echo "FAIL: jump '$marker' in $base does not match POOL=$POOL"
      fail=1
    else
      echo "OK: jump '$marker' in $base matches POOL=$POOL"
    fi
  done
  # Rule-shape audit (the registered residual, closed 2026-11-05): a port-only
  # RETURN row is the permissive pre-fix shape and always FAILs; declared
  # dests must each have the both-condition rows for both ports.
  if iptables -S "$EGRESS_CHAIN" 2>/dev/null | grep -- '--ctorigdstport' |
    grep -qv -- '--ctorigdst '; then
    echo "FAIL: $EGRESS_CHAIN has port-only RETURN rows (old shape, destination unchecked) — re-run install with ALLOW_DESTS"
    fail=1
  fi
  local dest port
  for dest in $ALLOW_DESTS; do
    for port in "$PROXY_PORT" "$API_PORT"; do
      if ! iptables -S "$EGRESS_CHAIN" 2>/dev/null |
        grep -qF -- "--ctorigdst $dest --ctorigdstport $port -j RETURN"; then
        echo "FAIL: no RETURN row for dest $dest port $port in $EGRESS_CHAIN"
        fail=1
      fi
    done
  done
  if [ "$fail" -ne 0 ]; then
    echo "verify: FAILED — run './egress-rules.sh install'"
    exit 1
  fi
  echo "verify: OK"
}

# ------------------------------------------------------------------ main ----

[ $# -ge 1 ] || usage
COMMAND="$1"
shift
require_guards
parse_args "$@"

case "$COMMAND" in
  install) install_rules ;;
  remove) remove_rules ;;
  verify) verify_rules ;;
  *) usage ;;
esac
