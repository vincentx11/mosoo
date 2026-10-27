# mosoo self-host — `docker/` bundle

Scripted Linux bring-up of the complete mosoo self-host stack: API server
(launcher + workerd) + MinIO (S3-compatible object store) + squid egress
proxy + a socket-proxy in front of the Docker control plane + sandbox driver
image, with auto-generated secrets, auto-applied D1 migrations, auto-created
buckets, and no manual steps beyond three commands: building the API image
(`docker build`, a prerequisite), running the one-shot driver bootstrap once
(`docker compose --profile bootstrap run --rm driver-bootstrap`), and
`docker compose up -d`. This README is the production runbook for the bundle:
bind model, Docker control plane, image pinning, firewall, upgrades, token
rotation, and known limits.

## Prerequisites

- **Linux** x86_64 host. macOS is NOT supported by this bundle (the Mac
  self-host path uses `exec-proxy` transport and a different driver image
  architecture).
- **Docker Engine ≥ 24** and **Docker Compose ≥ 2.24** (validated against
  Compose v2.39 schema — service-level keys outside the spec are rejected).
- The user running `docker compose` must have access to the Docker socket —
  add the user to the `docker` group: `sudo usermod -aG docker $USER` then
  log out and back in.
- **`git clone --recursive`** — the driver image builds from `apps/driver`,
  which is a git submodule. If you already cloned without `--recursive`:
  `git submodule update --init --checkout apps/driver`.

## Quickstart — build the images manually first, then start

The mosoo images are **prerequisites**: build them by hand, before anything
boots. This compose file never builds — it runs the pre-built tags
(`MOSOO_SERVER_IMAGE` / `MOSOO_WEB_IMAGE` override the tag names).

```bash
git clone --recursive https://github.com/langgenius/mosoo.git
cd mosoo

# 1. Prerequisite: build the API image (~1-3 min, cold cache longer)
docker build -f docker/Dockerfile -t mosoo-server:local .

# optional: web console image — may fail on Cloudflare-only build deps.
# The console is an opt-in profile; skipping it never affects the API stack.
docker build -f docker/Dockerfile.web -t mosoo-web:local .

# 2. First boot only — build the driver image once:
cd docker
docker compose --profile bootstrap run --rm driver-bootstrap

# 3. Start the stack against the images just built
#    (first: create docker/.env — copy .env.example — and on the compose lane set
#    MOSOO_HOST_STATE_DIR to the state dir's host-absolute path, see below)
docker compose up -d

# to also run the web console (requires the image above):
docker compose --profile web up -d
```

Expected timeline:

- **~1-3 min**: `docker build -f docker/Dockerfile -t mosoo-server:local .`
  — API image (oven/bun:1.3.9 build stage + workspace install + driver
  bundle + workerd runtime bundle).
- **first boot, ~5-15 min if absent**: driver image build (sandbox daemon +
  four agent runtimes), run through the one-shot `driver-bootstrap` service
  before `up` (step 2 above). The mosoo container itself no longer carries
  the Docker socket, so the entrypoint never builds the driver image — it
  refuses to boot if the tag is missing (see First boot: driver bootstrap).
  Skip the build by pre-tagging an image: `MOSOO_DRIVER_IMAGE=<your-prebuilt-tag>`,
  or leave a `mosoo-driver:compose` image in the daemon before `up`.
- **~30s**: launcher boot — applies D1 migrations, creates `mosoo-file` and
  `mosoo-sandbox-state` buckets, starts squid sidecar, reconciles sandbox
  nets, spawns workerd, runs the 60s queue tick.
- **API healthy**: `docker compose ps` shows `mosoo` healthy,
  `curl -fsS http://<host>:8787/api/health` returns 200.

## Before you launch (checklist & recovery)

The path from "stack is up" to "safe to serve tenants" and back again runs
through three operator documents:

- [Pre-launch checklist](../docs/selfhost/launch-checklist.md) — every item to
  confirm before serving tenants (LAN+HTTP and domain+HTTPS shapes), and the
  shorter re-check to run after every upgrade.
- [Disaster recovery](../docs/selfhost/disaster-recovery.md) — database,
  state directory and MinIO data: prevention, snapshots, and the recovery
  procedure per failure scenario.
- [Recovery manual (workspace/checkpoints)](../docs/selfhost/recovery-manual.md)
  — session workspace and memory recovery via the checkpoint/archive channels.

## State-dir path domains (compose lane)

Two filesystems see the state dir. The **launcher container** writes there
(`sandbox/squid.conf`, the D1 database, secrets) through its mount at
`/var/lib/mosoo`. The **Docker daemon** — which the launcher creates containers
through — resolves bind-mount **sources** on the host filesystem and cannot see
inside the launcher's mount at all.

Set `MOSOO_HOST_STATE_DIR` in `docker/.env` to the host-absolute path of the
directory the `MOSOO_STATE_DIR` volume points at (default `./state`), e.g.:

```bash
echo "MOSOO_HOST_STATE_DIR=$(cd "${MOSOO_STATE_DIR:-./state}" && pwd)" >> .env
```

The entrypoint renders it into the config as `hostStateDir`; the launcher uses it
only for container bind sources (currently just squid.conf) and keeps writing
through the container-side `stateDir`.

If it is not set, the daemon auto-creates a missing bind source as a
**directory**, the directory-onto-file mount fails with `not a directory`, and
the mosoo container restart-loops. Measured on a fresh Linux host 2026-10-30;
earlier PoC hosts never surfaced this and the reason is not established — treat
the knob as required for every fresh compose deployment.

## First boot: driver bootstrap

The driver image (`mosoo-driver:compose` by default; `MOSOO_DRIVER_IMAGE`
overrides the tag) is a boot prerequisite. Since the socket-proxy change
(R-P3-SOCK) the mosoo container does NOT hold the daemon socket, so the
entrypoint cannot build it — it checks `docker image inspect` and fails
loudly with the exact command to run. First-boot builds therefore go through
the dedicated one-shot `driver-bootstrap` compose service:

```bash
cd docker
docker compose --profile bootstrap run --rm driver-bootstrap
```

How it works: the service uses the same `mosoo-server:local` image, which
bakes the complete driver build context into `/opt/mosoo-driver-build` at
image-build time (`docker/Dockerfile` — `apps/driver` sources plus the
generated `dist/driver.mjs`), so **no host-side bun or checkout is needed**
for this step. The service runs exactly one command —
`docker build -f /opt/mosoo-driver-build/Containerfile -t "$MOSOO_DRIVER_IMAGE" /opt/mosoo-driver-build`
— and is the only service besides the proxy that may touch the daemon socket,
and only while you run it explicitly. It exits when the build finishes;
`--rm` cleans it up. Expect ~5-15 min on a cold cache.

Re-run the same command to rebuild the driver image after changing driver
code (rebuild `mosoo-server:local` first, since the build context ships
inside it). New sandbox sessions pick the retagged image up on their next
container create; already-running containers keep the old image.

## What the bootstrap does

The entrypoint (`docker/entrypoint.sh`) runs these steps, idempotent. All
`docker` CLI steps talk to the daemon through the socket-proxy endpoint
(`DOCKER_HOST=tcp://mosoo-docker-proxy:2375` — see Docker control plane:
socket-proxy below); the container has no direct socket mount:

1. **stateDir + secrets** — creates `/var/lib/mosoo/{deploy,email,d1,sandbox}`;
   if `/var/lib/mosoo/deploy/secrets.env` is absent, generates four 48-hex
   secrets (internal token + better-auth + runtime-action-token + vault-root)
   via `openssl rand -hex 24`, chmod 600. Survives restarts; wiped only with
   the volume.
2. **gateway IP** — `MOSOO_GATEWAY_IP` override, else `docker network inspect
bridge`, else `172.17.0.1`. Sandbox containers reach host-published ports
   (MinIO, squid) via the bridge gateway; `host.docker.internal` does NOT
   exist on native Linux.
3. **publicOrigin** — `MOSOO_PUBLIC_ORIGIN` override, else auto-detect from
   `ip route get 1.1.1.1` (host's LAN IP) + API port. If the result is a
   loopback origin, a loud warning fires (see Security posture below).
4. **driver image present** — verifies `MOSOO_DRIVER_IMAGE` exists via
   `docker image inspect`; **refuses to boot if missing**, printing the
   `docker compose --profile bootstrap run --rm driver-bootstrap` remedy.
   The entrypoint never builds the driver image itself — that moved to the
   host-side bootstrap service (see First boot: driver bootstrap).
5. **squid image** — when `MOSOO_EGRESS=proxy`, pre-pulls the digest-pinned
   squid image via `docker pull` (the launcher's `splitImageRef` mis-splits
   `@sha256:` refs, so we do it here).
6. **render + validate config** — writes
   `/var/lib/mosoo/deploy/selfhost.config.json` via a bun template (secrets
   flow in from env, never command line), then validates it with
   `parseSelfHostConfig` (zod, `apps/selfhost/src/config.ts`). Refuses to
   boot on invalid config.
7. **exec launcher** — exports `MOSOO_SELFHOST_CONFIG` (the JSON string) and
   `exec bun /opt/mosoo/apps/selfhost/bin/launcher.ts`. The launcher owns
   migrations, buckets, squid, sidecar, email bridge, workerd, and the
   60s queue tick.

## Bind model & published ports

Since the Plan-3 bind flip, **every compose-published port defaults to
loopback**: a bare `docker compose up -d` serves only the host itself.
LAN/public exposure is an explicit, per-service decision — and MinIO is the
one deliberate exception, published on all interfaces because the sandbox
path requires it:

| Port               | Published as (compose)                          | Default bind             | Notes                                                                                                                                                                                                                                    |
| ------------------ | ----------------------------------------------- | ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 8787               | `${API_BIND:-127.0.0.1}:${API_PORT:-8787}:8787` | 127.0.0.1                | API (workerd). `API_BIND=0.0.0.0` in `.env` + recreate to expose; host port is knobable via `API_PORT`.                                                                                                                                  |
| 8080               | `${WEB_BIND:-127.0.0.1}:8080:80`                | 127.0.0.1                | web console (opt-in `web` profile). Host port is fixed 8080 at HEAD — no env knob; edit compose if you need a different one.                                                                                                             |
| 9000               | `${MINIO_PORT:-9000}:9000`                      | 0.0.0.0                  | **Deliberate exception.** No bind prefix: sandbox containers reach MinIO through the bridge gateway DNAT, and a loopback bind would break that leg. Gate access at the firewall.                                                         |
| 9001               | `${MINIO_CONSOLE_BIND:-127.0.0.1}:9001:9001`     | 127.0.0.1                | MinIO console — loopback by default like the API/web binds. Reach it over an SSH tunnel, or set `MINIO_CONSOLE_BIND` to a LAN address if you must; no host-port knob at HEAD.                                                             |
| 3128               | launcher-created squid container                | 0.0.0.0                  | Not a compose port — the launcher publishes it with `HostIp` = `api.host`, which the entrypoint renders to `0.0.0.0`. Only an operator probe path (sandboxes reach squid over the control net, not the host port); gate at the firewall. |
| 2375               | not published                                   | —                        | socket-proxy API — reachable only from the compose network (`tcp://mosoo-docker-proxy:2375`).                                                                                                                                            |
| 8790 / 8791 / 8792 | never published                                 | 127.0.0.1 (in-container) | D1 sidecar / email bridge / lifecycle bridge — in-process listeners inside the mosoo container; sandboxed containers cannot reach them via loopback (R-P2-46).                                                                           |

To expose the API/web on the LAN: set `API_BIND=0.0.0.0` /
`WEB_BIND=0.0.0.0` in `.env`, recreate (`docker compose up -d` — the env
change rewrites the config hash), and point `MOSOO_PUBLIC_ORIGIN` at the
address browsers/drivers will actually use (a loopback origin enables the
dev backdoor — see Security posture). To expose the MinIO **console** too, set
`MINIO_CONSOLE_BIND` (it defaults to loopback; prefer an SSH tunnel instead).
Control LAN/public access to the
always-published MinIO/squid ports at the firewall rather than the bind
address — see Firewall: DOCKER-USER example.

## Docker control plane: socket-proxy

The mosoo container never mounts `/var/run/docker.sock`. Docker control
(sandbox container create/start/stop/exec, network reconcile, image checks)
goes through a dedicated allow-listing proxy — the topology:

```
  ┌─────────────────────────────── docker host ────────────────────────────────┐
  │                                                                             │
  │  mosoo (launcher + workerd)          mosoo-docker-proxy                    │
  │    no daemon socket mounted  ──────▶  tecnativa/docker-socket-proxy         │
  │    DOCKER_HOST=                         (digest-pinned, read-only rootfs,   │
  │    tcp://mosoo-docker-proxy:2375        /var/run/docker.sock mounted :ro —  │
  │    (compose network only)               the only steady socket holder)      │
  │                                            │                                │
  │  driver-bootstrap (profile "bootstrap",    ▼                                │
  │    one-shot, only while you run it)     dockerd                             │
  │    /var/run/docker.sock mounted rw —                                        │
  │    builds the driver image                                                  │
  └─────────────────────────────────────────────────────────────────────────────┘
```

The proxy runs with six environment flags — `POST=1` plus `CONTAINERS=1`,
`EXEC=1`, `IMAGES=1`, `NETWORKS=1`, `VERSION=1` — mirroring the API groups
`apps/selfhost` actually calls (containers / exec / images / networks /
version, per `docker-client.ts`). `POST` is easy to miss and fatal without:
this haproxy build's first rule is `http-request deny unless METH_GET ||
env(POST)`, so with the default `POST=0` the proxy is silently **read-only** —
every create/start/stop/remove/exec/pull/network-rm call 403s before the
per-group rules are consulted. PoC-observed failure mode (2026-10-27):
recycle teardown deadlocked, subjects stuck in `destroying`, capacity
exhausted for new sessions. `BUILD` stays off: the driver build is a
bootstrap-profile job, not a launcher capability. Everything outside the
five groups (e.g. `/systeminfo`, the build endpoints, volumes, swarm,
plugins) is refused with `403` at the proxy — observed in PoC haproxy
access logs (2026-10-26).

**Residual permissions — read this before trusting a host.** The allow-list
is per API **group**, not per container. With `CONTAINERS=1` and `EXEC=1`,
mosoo can list, inspect, start, stop, kill and remove containers and exec
into them across the **whole host** — everything dockerd on that host runs,
not just mosoo's own workloads. `IMAGES=1` and `NETWORKS=1` likewise allow
image deletion and network create/delete host-wide. That is the trade-off
against raw `docker.sock`: the proxy shrinks the blast radius from
host-root-equivalent (daemon config, builds, volumes, swarm, plugins) to
all-containers-equivalent, but it does **not** scope mosoo to mosoo's
containers. Run non-mosoo workloads on this host only if you accept that a
full compromise of the mosoo API path implies control of every container on
the host.

Direct-socket fallback (if you'd rather skip the proxy entirely) — a single
compose override file carries everything, e.g.
`docker/direct-sock.override.yaml`:

```yaml
services:
  mosoo:
    environment:
      # launcher half: bare path is legal here — config.docker.endpoint;
      # anything not starting with tcp:// is treated as a unix socket path
      MOSOO_DOCKER_ENDPOINT: /var/run/docker.sock
      # entrypoint half: the docker CLI (moby) requires a scheme:// in
      # DOCKER_HOST — a bare path fails to connect
      DOCKER_HOST: unix:///var/run/docker.sock
    volumes:
      # sequence mounts merge (append) — the state bind mounts stay in place
      - /var/run/docker.sock:/var/run/docker.sock:ro
```

Why the two env entries — and why `.env` alone is not enough: the base
compose derives **both** `MOSOO_DOCKER_ENDPOINT` and `DOCKER_HOST` from the
same `${MOSOO_DOCKER_ENDPOINT:-...}` interpolation (docker-compose.yaml), so
putting only a bare `/var/run/docker.sock` in `.env` lands the bare value in
`DOCKER_HOST` too — and the image's docker CLI requires a `scheme://`,
rejecting the bare path. The entrypoint would then fail step 2's `docker
network inspect` silently (falling back to `172.17.0.1`) and die at step 4's
`docker image inspect` with the misleading "driver image not present"
message — a restart loop under `restart: unless-stopped`. The launcher half
is happy with the bare path (`docker-client.ts`: any non-`tcp://` endpoint
is used verbatim as a unix socket). Compose merges `environment` mappings
key-by-key across compose files, so the override above replaces the base's
templated values; run it with:

```bash
docker compose -f docker-compose.yaml -f direct-sock.override.yaml \
  up -d --force-recreate mosoo
# sanity-check the in-container CLI sees the daemon (with unix:// set,
# this should pass):
docker compose exec mosoo docker version
```

In this mode the residual-permissions paragraph above stops applying in one
specific sense: there is no boundary left to discuss — the container holds
the raw daemon socket, i.e. full root-equivalent Docker API access including
the endpoints the proxy 403s. Note also that the socket-proxy service still
starts (`mosoo` has a `depends_on` on it); in direct-sock mode it is
idle-but-harmless, and this v1 recipe deliberately does not prescribe
`depends_on` surgery. `driver-bootstrap` works unchanged in either mode.

## Image pinning

Digest = version. A `@sha256:` reference is immutable content addressing; a
mutable tag can change under you between two pulls. The compose defaults at
HEAD split deliberately:

| Image                                   | Default reference                                                           | Pin                                       | Rationale / knob                                                                                                                                                                                                                                        |
| --------------------------------------- | --------------------------------------------------------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tecnativa/docker-socket-proxy`         | `…@sha256:1f5038b54f06c3e18422902cf00ba21803d1c97805aae032e5e6673d532d3459` | **digest-pinned**                         | Control-plane component; pinned by default. Override `MOSOO_SOCKET_PROXY_IMAGE` for a mirror.                                                                                                                                                           |
| `ubuntu/squid`                          | `…@sha256:6a097f68bae708cedbabd6188d68c7e2e7a38cedd05a176e1cc0ba29e3bbe029` | **digest-pinned**                         | R-P2-43 closure — the old `6-24.04_beta` tag never existed anywhere. Override `MOSOO_SQUID_IMAGE` for a mirror.                                                                                                                                         |
| `quay.io/minio/minio`                   | `:latest`                                                                   | **mutable by design** (R-P3-MINIODIG)     | Docker Hub delivery for MinIO is dead, and quay's anonymous verification path currently returns 401 — pinning a digest we cannot verify provenance for would break every fresh install. Pin it yourself post-install (below) or override `MINIO_IMAGE`. |
| `mosoo-server:local`, `mosoo-web:local` | local `docker build` outputs                                                | `:local` tags — the documented exception  | You built these on this host; no registry digest exists. Retag per release (below).                                                                                                                                                                     |
| `mosoo-driver:compose`                  | built by `driver-bootstrap` on this host                                    | `:compose` tag — the documented exception | Same argument as `:local`. Retag per release, or set `MOSOO_DRIVER_IMAGE`.                                                                                                                                                                              |

To pin MinIO after your first successful pull (the image now carries its
quay digest locally):

```bash
docker image inspect mosoo-minio --format '{{index .RepoDigests 0}}'
# -> quay.io/minio/minio@sha256:...   put that string in .env as MINIO_IMAGE=
```

Release hygiene we recommend (and that mosoo releases should support by
publishing digests for every shipped image): before rebuilding a `:local` /
`:compose` tag, save the old one — `docker tag mosoo-server:local
mosoo-server:2026-10-27` — so rollback is a retag, not a guess (see Upgrade
& rollback).

## Firewall: DOCKER-USER example

The bind model above protects host-published ports; it does not stop a
sandboxed container from routing to other containers or to host loopback
services (R-P2-46 — Docker Desktop's forwarder even voids the loopback bind
for containers, and on native Linux the sandbox nets are routed by design,
Internal:false with ICC off per R-P2-39). Production hardening therefore
belongs in the `DOCKER-USER` iptables chain, which the Docker daemon applies
to all container traffic. Default-deny is **not shipped** — apply a policy
like this, tuned to your topology:

```sh
#!/bin/sh
# Example policy — tune to your topology (R-P2-46 leg, Linux-enforced; verify with ss -p).
set -eu
iptables -N MOSOO-DOCK-USER 2>/dev/null || iptables -F MOSOO-DOCK-USER
iptables -A MOSOO-DOCK-USER -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT
iptables -A MOSOO-DOCK-USER -d 127.0.0.0/8 -j DROP        # sandbox -> host loopback
iptables -A MOSOO-DOCK-USER -d 169.254.0.0/16 -j DROP     # cloud metadata
# allow the two control-plane targets on purpose, from your gateway IP only:
# iptables -A MOSOO-DOCK-USER -d <GW_IP> -p tcp --dport 9000 -j ACCEPT
# iptables -A MOSOO-DOCK-USER -d <GW_IP> -p tcp --dport 3128 -j ACCEPT
iptables -A MOSOO-DOCK-USER -j RETURN
iptables -C DOCKER-USER -j MOSOO-DOCK-USER 2>/dev/null || iptables -A DOCKER-USER -j MOSOO-DOCK-USER
```

Notes for real use: the `DOCKER-USER` chain only exists once the daemon has
started; the script is idempotent (recreate-and-relink on re-run). The two
commented `ACCEPT` lines are what you must keep explicit if you tighten the
tail from `RETURN` to `DROP` — MinIO (`:9000`) and squid (`:3128`) are the
control-plane targets sandboxes legitimately dial, and `<GW_IP>` is your
bridge gateway address (verify it with the `docker network inspect` command
under Troubleshooting, "MinIO unreachable from sandbox containers"). Persist
the ruleset with your distro's
mechanism (`iptables-persist`, a systemd unit, nftables if you run it
instead). Verify placement with `iptables -L DOCKER-USER -n --line-numbers`
and the live sockets with `ss -p`. For mosoo's own session-pool enforcement
prefer the shipped script below instead of hand-writing rules — it carries the
exact whitelist the design specifies, and `verify` makes it checkable.

## Egress enforcement: `docker/egress-rules.sh`

Session-pool and egress `.env` knobs (all optional; compose pass-through, unset
means default):

| Key | Default | What it does |
|---|---|---|
| `MOSOO_SESSION_NETWORK_POOL` | `172.16.0.0/12` | Pool the launcher allocates one explicit /24 per session bridge from. Malformed/unaligned values fail at startup, never silently fall back. Keep `egress-rules.sh`'s `POOL` equal to it (or point the script at `ENV_FILE=.env`). |
| `MOSOO_HOST_GUARD_CIDRS` | empty (no check) | Comma/space-separated host CIDRs the pool must never overlap (your VPC's main range, pre-existing Docker networks). The launcher fails startup on any overlap. The platform runs in a container and cannot read the host routing table — this declaration IS the check. **Set it on cloud hosts**; leaving it empty defers collision discovery to the day traffic misbehaves. |
| `MOSOO_EGRESS_ENFORCE` | `false` | Declaration only — nothing on the host changes because of it. Requires `MOSOO_EGRESS=proxy` (bootstrap refuses otherwise) and logs a WARN naming this script as the enforcing party. Enforcement holds only after `install` + `verify` below. |
| `MOSOO_EGRESS_ALLOW_DESTS` | unset — `install` REFUSES | Comma/space-separated IPv4 addresses (or CIDRs) sessions dial for the proxy/API lanes — usually the Docker host gateway address (`MOSOO_GATEWAY_IP`), plus the host LAN address if `controlOrigin` uses one. The whitelist RETURN rows then match destination address AND port; without this key `install` refuses rather than silently shipping the old port-only rows (any external listener on :3128/:8787 was reachable from a session — closed 2026-11-05). `verify` FAILs while port-only rows are installed: existing installs set this key and re-run `install`. |
| `MOSOO_PRODUCTION` | `false` | Production profile. Bootstrap refuses `MOSOO_EGRESS=none` and `MOSOO_DEV_BACKDOOR=true` under it (FATAL lines, container never boots); otherwise logs `production profile: ...` and starts. |

Why the table calls enforce a declaration: enforcement itself is a static,
source-matched iptables rule
set that this operator-run script installs (design
`docs/selfhost/sandbox-network-design.md` §6 — the platform never holds the
ability to rewrite the host firewall, by design). A deployment that declares
enforce **MUST run `install` + `verify` as root on the Docker host before
serving tenants: without the rules installed, enforcement does not hold.**

`install` is idempotent (chains rebuilt every run, jumps replaced in place) and
installs, in order:

- a position-1 jump in `DOCKER-USER` — `-s $POOL -j MOSOO_EGRESS`. Stock
  `DOCKER-USER` ends with `-j RETURN`, so an appended rule would never be
  reached; position 1 is required.
- a position-1 jump in `INPUT` — `-s $POOL -j MOSOO_EGRESS_IN`. Pool-source
  packets reach INPUT on two paths: a session dialing a host-local listener
  directly (that path never traverses FORWARD), and a container dialing a
  published port whose target sits on the SAME bridge — Docker skips kernel
  DNAT same-subnet and the userland proxy answers in INPUT, so this chain
  carries the same non-session excludes as `MOSOO_EGRESS` or the platform's
  own storage/API lane dies here.
- `MOSOO_EGRESS` allow-list: every **non-session** docker network's IPv4 subnet
  RETURNs first (the control net and the compose default net can land inside
  the pool, and the platform's own egress must not be policed), then
  established/related replies, DNS (udp/tcp 53), then one RETURN row per
  declared `ALLOW_DESTS` address × port pair (proxy and API). Both conditions
  are on the **original** destination (`--ctorigdst --ctorigdstport`, not
  `-d`/`--dport`): published ports are DNAT'ed before FORWARD, so by then the
  packet's destination is already the container-side address and port — the
  original is the host address and port the session dialed. A port-only row
  (the pre-2026-11-05 shape) let a session borrow any external host listening
  on the same ports as an unpoliced relay; `install` now refuses to produce it
  and `verify` FAILs when one is present. Everything else is logged
  (rate-limited 5/min, prefix
  `mosoo-egress-drop: ` — the logged source address falls inside one session's
  /24, which is the audit granularity) and dropped. `MOSOO_EGRESS_IN`: the same
  non-session subnet excludes, established + DNS, then log
  (`mosoo-egress-in-drop: `) + drop. DNS matches `--ctorigdstport 53` — the
  embedded resolver arrives after Docker's redirect, on a random host port, so
  `--dport 53` would never match it. MinIO
  `:9000/:9001` staying unreachable from sessions is intentional (design §7).

```bash
cd docker
sudo ./egress-rules.sh install ENV_FILE=.env   # or plain install, defaults below
sudo ./egress-rules.sh verify                  # FAIL lines + nonzero exit if absent/stale
sudo ./egress-rules.sh remove                  # drops exactly the two jumps + chains
```

Keys (defaults): `POOL` (`172.16.0.0/12` — keep it equal to
`MOSOO_SESSION_NETWORK_POOL`), `PROXY_PORT` (`3128`), `API_PORT` (`8787`, the
host port compose publishes), `SESSION_PREFIX` (`mosoo-sbx-`, the session
network prefix), `ALLOW_DESTS` (unset — `install` requires it; see the table),
`ENV_FILE` (optional; reads `MOSOO_SESSION_NETWORK_POOL`, `API_PORT` and
`MOSOO_EGRESS_ALLOW_DESTS` from `docker/.env` with grep+cut only — the file is
never sourced).
`PROXY_PORT` has no `.env` key: the squid host port lives in the rendered
config (`egress.hostPort`, fixed 3128 at HEAD), so override it explicitly only
if you changed that. Explicit `KEY=VALUE` args beat `ENV_FILE` values. A
changed `POOL` converges — the old jump is replaced, not stacked — and
`verify` fails when a jump's source does not match the configured pool, so a
stale install cannot pass as current. `remove` flushes each chain before
deleting it: `iptables -X` refuses a non-empty chain ("Directory not empty"),
so a chain that a foreign rule still references is left in place with a
warning rather than aborting the remove.

**Linux only.** On macOS (Docker Desktop) `install` refuses with a reason —
Docker runs in a VM whose netfilter is not this host's, and every enforcement
claim in this bundle is a Linux claim.

Persistence — the rules live in the running kernel, not in the repo:

- Debian/Ubuntu with `iptables-persistent`: `netfilter-persistent save`.
- RHEL/CentOS: `service iptables save`.
- dockerd re-creates its own chains when it restarts — re-run `install` after
  any daemon restart or reboot, and put `install` + `verify` in the upgrade
  checklist. Hosts on the firewalld backend: confirm the iptables backend
  stays consistent with what dockerd manages (`iptables -S DOCKER-USER` still
  shows Docker's rules); firewalld-backend surgery is out of this runbook's
  scope.
- Re-run `install` when the pool changes, a non-session network with an
  in-pool subnet appears, or the proxy/API host ports move.

## Upgrade & rollback

**Registry images (proxy, squid, MinIO).** `docker compose pull` then
`docker compose up -d` — compose recreates the services whose image ID
changed. With digests pinned this is a no-op by design; advancing a pinned
image is an explicit digest change in `.env`.

**The `:local` / `:compose` tags — the tag-drift trap.** Rebuilding
`mosoo-server:local` does NOT change the compose config, and plain `docker
compose up -d` does not notice that the tag now points at a different image
ID — the running container keeps the old image and nothing appears to
happen. This bit us in the field (PoC, Plan-3 acceptance): after any `docker
build` of a tag the stack already runs, recreate explicitly:

```bash
docker build -f docker/Dockerfile -t mosoo-server:local .   # from repo root
cd docker
docker compose up -d --force-recreate mosoo                  # service name is `mosoo`
# same pattern for the console:
docker compose --profile web up -d --force-recreate web
```

(Use `--force-recreate` rather than relying on `restart` — `restart` reuses
the container and its already-resolved image ID.) Confirm which image ID is
live before and after with `docker inspect mosoo-server --format '{{.Image}}'`.

**Driver image.** Rebuild `mosoo-server:local` first (the build context
ships inside it), then re-run the bootstrap service (First boot: driver
bootstrap). New sessions get the new image; existing sandbox containers keep
the old one until they are recreated.

**Database discipline.** The launcher applies pending D1 migrations at boot.
Migrations are forward-only: production D1 is append-only — never reset an
applied migration, never downgrade the state directory to pair with old
code. Follow `CONTRIBUTING.md#database-and-migrations` and
`docs/production-deploy-verification.md`.

**Rollback.** Keep old image IDs tagged (`mosoo-server:2026-10-27` etc. —
see Image pinning). Rollback = `docker tag <old-image-id>
mosoo-server:local && docker compose up -d --force-recreate mosoo`. This is
only safe while the migration chain stays compatible with the old code (it
is, as long as no feature you enabled depends on new schema — plan upgrades
accordingly). Back up the state directory before any upgrade: stop the
container, copy the directory (bind mounts make this trivial — see Where
secrets live).

## Admin token rotation

`admin.ts` is an operations CLI, not a secrets CLI: its subcommands are
`db-migrate`, `config-doctor`, `dead-letter`, `queue-status`, `queue-replay`,
`sandbox-list`, and `sandbox-reclaim`. **There is no rotation (or
re-encryption) command at HEAD.** Rotation is a file edit plus a restart —
the procedure below is the only way:

```bash
cd docker
docker compose stop mosoo
# edit the four values — keep >=16 chars each; the entrypoint generates 48-hex:
$EDITOR state/deploy/secrets.env          # host path with default MOSOO_STATE_DIR=./state
docker compose up -d mosoo                # entrypoint re-renders selfhost.config.json from the file
docker compose exec mosoo bun /opt/mosoo/apps/selfhost/bin/admin.ts \
  config-doctor --config /var/lib/mosoo/deploy/selfhost.config.json
```

Deleting `secrets.env` instead of editing it works too: the entrypoint
regenerates all four secrets on next boot (identical blast radius to
rotating all four at once). Back the file up before and after — it lives
under the state directory and the state backup covers it.

What each rotation costs — read before rotating:

| Secret                              | Gates                                                                                                                                      | Blast radius of rotation                                                                                                                                                                      |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MOSOO_INTERNAL_TOKEN`              | D1 sidecar (:8790), lifecycle bridge (:8792), admin's sidecar db access                                                                    | Internal only — every consumer restarts with the launcher; atomic switch. No external effect beyond the restart itself.                                                                       |
| `MOSOO_BETTER_AUTH_SECRET`          | better-auth session signing (`BETTER_AUTH_SECRET` binding)                                                                                 | Every issued login session becomes invalid — all users must sign in again.                                                                                                                    |
| `MOSOO_RUNTIME_ACTION_TOKEN_SECRET` | runtime action / boot tokens (`RUNTIME_ACTION_TOKEN_SECRET`)                                                                               | Tokens issued before the restart stop verifying — in-flight driver turns fail once (explicit error); the user's retry gets fresh tokens.                                                      |
| `MOSOO_VAULT_ROOT_SECRET`           | vault envelope encryption root (SHA-256-derived key wraps per-secret DEKs, `apps/api/src/modules/vault/application/vault-secret-store.ts`) | **Every stored vault secret becomes undecryptable** — stored vendor credentials are effectively destroyed. There is no re-wrap tool; rotate only when you accept re-entering the credentials. |

MinIO root credentials are NOT in `secrets.env` — they come from
`MINIO_ACCESS_KEY` / `MINIO_SECRET_KEY` in `.env` (compose feeds both the
`mosoo` and `minio` services). Change both values and `docker compose up -d`
(the env change recreates them); stored objects are unaffected — the
credentials gate access, not the data.

Recommended rotation timing: a quiet window (the restart itself interrupts
in-flight turns), and prefer editing values over deleting the file when you
need to keep an audit trail of the old ones — the old file is your backup.

## Admin CLI operations

`bun /opt/mosoo/apps/selfhost/bin/admin.ts` (run via `docker compose exec
mosoo` against the live container) exposes queue and sandbox operations.
Recovery runbook (checkpoint & archive restore paths): [`../docs/selfhost/recovery-manual.md`](../docs/selfhost/recovery-manual.md).
The `dead-letter` listing joins the `api_command` ledger for
`api-command` queue rows whose payload carries a `commandId`, surfacing
the root-cause error code and message alongside the queue-level
`last_error`. A typical line (test-pinned shape from
`apps/selfhost/tests/admin-sandbox.test.ts`; actual ids and counts will
differ on a live box):

```
id=d1 queue=api-command attempts=5 payload={"commandId":"cmd-1"} last_error=attempts exhausted cmd_status=queued cmd_error=daemon.http_502: DaemonRequestError: POST /api/execute 502
```

Fields, in order: `id`, `queue`, `attempts`, `payload` (truncated to
200 chars), `last_error` (queue-level retry exhaustion reason), then —
only for rows whose payload identifies a ledger command — `cmd_status`
and `cmd_error=<code>: <message>` from the `api_command` row. Payloads
without a `commandId`, non-`api-command` queues, and rows whose command
is missing from the ledger omit `cmd_status`/`cmd_error` entirely.

```bash
# list dead-letter rows (default --limit 20):
docker compose exec mosoo bun /opt/mosoo/apps/selfhost/bin/admin.ts \
  dead-letter --config /var/lib/mosoo/deploy/selfhost.config.json

# replay one row back to state='retry' with attempts=0:
docker compose exec mosoo bun /opt/mosoo/apps/selfhost/bin/admin.ts \
  dead-letter --config /var/lib/mosoo/deploy/selfhost.config.json --replay <rowId>

# bulk replay by queue+state (oldest first, --limit clamped 1..500):
docker compose exec mosoo bun /opt/mosoo/apps/selfhost/bin/admin.ts \
  queue-replay --queue api-command --state retry \
  --config /var/lib/mosoo/deploy/selfhost.config.json
```

The other queue subcommands — `queue-status` (group counts + oldest
visible_at) and `queue-replay` — follow the same `--config` pattern.
Sandbox operations (`sandbox-list`, `sandbox-reclaim`) go through the
lifecycle bridge and require `--yes` for the destructive reclaim.

## Known limits

- **Socket-proxy residual permissions.** The allow-list is per API group:
  with `CONTAINERS=1`/`EXEC=1` mosoo can see and exec into ALL containers on
  the host, not just its own (and delete images / create networks host-wide
  via `IMAGES=1`/`NETWORKS=1`). Full text under Docker control plane:
  socket-proxy.
- **Launcher restarts do not resume in-flight turns (D-T6-RESUME).** A
  SIGTERM/restart mid-turn ends the turn as `run.failed`
  (`errorCode=runtime.inactive`); the user's retry attaches-or-adopts onto
  the surviving container/checkpoint. Driver-socket reconnect is a Plan-3
  item. See `docs/selfhost-notes.md` — Honest limitations item 7,
  "D-T6-RESUME".
- **Engines.** Bun 1.3.9 is field-tested and works (live runs need an
  external watchdog — 1.3.9 enforces neither hooks nor per-test timeouts);
  the declared `engines` floor in the root `package.json`
  (`>=1.4.0-canary.1`) has NOT been relaxed. 1.3.9 is a tested exception,
  not a spec change — see `docs/selfhost-notes.md` Honest limitations item 11.
- **Cold-host boot race with the proxy (R-P3-DEPSTART) — latent, never
  observed.** `mosoo` depends on `mosoo-docker-proxy` with
  `condition: service_started`, not `service_healthy` — the proxy image
  ships a static binary with no shell, so a healthcheck is impossible inside
  it. On a cold host the entrypoint's first `docker` CLI calls can race
  haproxy coming up to listen: step 2's `docker network inspect` then falls
  back to `172.17.0.1` silently (harmless on a default bridge, wrong on a
  custom subnet), and step 4's `docker image inspect` can fail with the
  misleading "driver image not present" fatal. `restart: unless-stopped`
  usually self-heals by the next attempt. This has NEVER triggered on the PoC
  host (Plan-3 task-35 boot observation) — it is documented as an accepted
  latent race, unverified. Manual remedy: retry `docker compose up -d mosoo`
  once the proxy is up, and set `MOSOO_GATEWAY_IP` explicitly if your bridge
  subnet is not the default.
- **Also:** transport/`runsc`/web-build/MinIO-image caveats live in the
  Honest caveats table below; operator recovery notes (queues, sandbox
  reclaim) in `docs/selfhost-notes.md`.

## Where secrets live

Data is on the **host disk via bind mounts** by default (an optional
overlay moves the state dir onto a named volume — see State-dir mount
shapes). Defaults:
`docker/state` (container `/var/lib/mosoo`) and `docker/minio-data`
(container `/data`); redirect with `MOSOO_STATE_DIR` / `MINIO_DATA_DIR`. The
daemon creates missing directories (root-owned); the containers run as root —
rootless setups should `chown` the paths first.

- Generated: `<state>/deploy/secrets.env` (chmod 600). Survives restarts;
  lost only if you delete the directory.
- MinIO: env-driven (`MINIO_ACCESS_KEY` / `MINIO_SECRET_KEY`); defaults are
  `mosoo` / `mosoosecret` (public demo values — **must change before exposing**).
- Config JSON (which embeds the secrets): `<state>/deploy/selfhost.config.json`
  (regenerated on every boot from the current env + secrets file).

**Deleting `state/` = full reset.** It holds the D1 sqlite database, the
generated secrets, the squid config, and the email outbox. Production D1
append-only discipline applies to the db files under the state dir — see
`docs/production-deploy-verification.md`. Never reset a production state
dir; migrations are append-only. Bind mounts also make backups trivial: stop
the container, copy the directory.

## State-dir mount shapes

The default is a bind mount: `MOSOO_STATE_DIR` (or `./state`)
bind-mounted to `/var/lib/mosoo`. On native Linux the bind sits on
ext4 directly — no copy-up, no filesystem translation — and WAL
checkpoints survive an unclean stop as long as the process gets its
`stop_grace_period: 30s` to flush. On Docker Desktop hosts (macOS,
Windows) the bind goes through virtiofs; the 2026-10-30 corruption
incident (virtiofs + WAL + hard stop rendered the D1 database
unreadable; recovered via `.recover` + event rebuild) showed this
path is not safe for the D1 workload. For Docker Desktop hosts, use
the optional overlay `docker/compose.state-volume.yaml` to move
`/var/lib/mosoo` onto a named volume instead.

(Note: `MOSOO_HOST_STATE_DIR` is a different knob — the host-absolute
path used for launcher-created container bind sources (currently just
squid.conf); see "State-dir path domains (compose lane)" above.)

**Migrating from bind to named volume.** Five steps; the state
directory is small (tens of MB for a single-user box), so the copy
is quick:

```bash
cd docker
# 1. stop the mosoo service
docker compose stop mosoo
# 2. copy the bind-mounted state into the named volume
#    (replace "$PWD/state" with your actual MOSOO_STATE_DIR path if non-default)
docker run --rm -v mosoo_mosoo-state:/to -v "$PWD/state":/from \
  alpine sh -c 'cp -a /from/. /to/'
# 3. bring the stack up with the overlay
docker compose -f docker-compose.yaml -f compose.state-volume.yaml up -d --force-recreate
# 4. verify the D1 sidecar reads through the new mount
docker compose exec mosoo bun /opt/mosoo/apps/selfhost/bin/admin.ts \
  config-doctor --config /var/lib/mosoo/deploy/selfhost.config.json
# 5. confirm docker compose ps shows mosoo healthy
docker compose ps
```

Rollback: bring the stack down with the overlay, then `docker compose
up -d` without it — the base file's bind mount takes over again. The
named volume is left intact (no data loss either way).

**Stop discipline.** Use `docker compose stop` and `docker compose
restart` for routine stops. `docker kill` is a last resort — it
skips the signal chain the entrypoint relies on to truncate the WAL
before exit. The compose `stop_grace_period: 30s` gives the launcher
time to drain in-flight work and close the D1 connection cleanly;
`docker kill` bypasses that window and is the pattern that corrupted
the 2026-10-30 D1 database.

**Healthcheck semantics.** The mosoo service's compose healthcheck
runs `bun /opt/mosoo/apps/selfhost/bin/healthcheck.ts` against the
rendered config every 30 s (start_period 120 s, retries 6). The
script produces one line on stdout and exits 0, 1, or 2:

```
health=ok api=up sidecar=up pending=0 retry=0 dead=0 oldest_age_s=0
```

The compose `test:` line treats exit codes 0 and 1 as healthy — a
`warn` verdict (dead-letter rows present, but API + sidecar are up
and no stale backlog) does NOT flip the container to unhealthy. Only
`exit 2` (fail: API or sidecar down, or a pending/retry row older
than 15 min) marks the container unhealthy. Dead-letter rows are an
operator concern, not a liveness concern — restarting the container
does not fix them, and flipping the whole stack red would trigger
restart loops that make recovery harder.

**Host-side healthcheck.** `docker/ops/healthcheck.sh` is a POSIX
shell script that runs five inspection legs from the host (no bun
needed on the host): container status, container health output,
queue depth (via `docker compose exec`), state-dir disk usage, and
an aggregated exit code (0=healthy, 1=degraded, 2=failed). Two env
knobs control where it looks:

| Variable | Default | Notes |
|---|---|---|
| `MOSOO_COMPOSE_DIR` | `$(dirname $0)/..` (the `docker/` directory) | Where the script runs `docker compose` from. |
| `MOSOO_STATE_DIR` | `./state` (relative to compose dir) | Host path for the disk-usage `df` check. |

Cron example:

```bash
*/5 * * * * MOSOO_STATE_DIR=/opt/mosoo/docker/state /opt/mosoo/docker/ops/healthcheck.sh >> /var/log/mosoo-health.log 2>&1
```

## Email (login OTPs)

Provider is selected with `MOSOO_EMAIL_PROVIDER` (default `file`):

- **`file`** — OTP messages are NOT sent anywhere; each one is written as a
  small JSON file (`from`/`to`/`subject`/`text`) into `<state>/email`
  (container path `/var/lib/mosoo/email`).
  To log in: trigger "send code" in the console, then read the code out of the
  newest file — `cat $(ls -t docker/state/email | head -1)`.
  Handy for PoC/LAN boxes; a production deployment wants real delivery.
- **`smtp`** — real delivery through the in-repo SMTP client
  (`apps/selfhost/src/email/smtp.ts`). Set `SMTP_HOST`, `SMTP_PORT` (default
  587), `SMTP_USERNAME` / `SMTP_PASSWORD`, and `SMTP_USE_TLS=true` for the
  STARTTLS upgrade after EHLO (the 587 pattern; implicit-TLS port 465 is NOT
  supported by this client). After editing `.env`:
  `docker compose up -d --force-recreate mosoo` — the entrypoint re-renders
  the config every boot. Caveat: the sender address is pinned to
  `mosoo@selfhost.local` (`apps/selfhost/src/config.ts:153` `AUTH_EMAIL_FROM`)
  until a knob ships — strict providers may reject it; plan to add the knob.

PoC shortcut instead of real delivery: set `MOSOO_DEV_BACKDOOR=true` and sign
in with any `@mosoo.ai` address — no OTP involved (see Security posture —
closed networks only).

## Web console routing (mounted, not baked)

The `mosoo-web` image ships the built SPA to `/usr/share/nginx/html` and
**no server config** — compose bind-mounts `docker/web/conf.d/` over
`/etc/nginx/conf.d/`, so the host file is the single source of truth
(`docker/web/conf.d/nginx.conf`: listen 80 → SPA static + `/api/` proxied to
`mosoo:8787` with 300s timeouts). Changing routing — TLS, gzip, cache
policy, extra locations — is an edit + `docker compose restart web`, no
image rebuild. `docker/web/ssl/` mounts at `/etc/nginx/ssl/` for operator
certificates; it stays empty until a TLS server block references it
(`web/ssl/*` is gitignored — keys never get committed). Run the image
without the bundle's mount and you get nginx's stock `default.conf`, which
cannot reach the API — always start the console through
`docker compose --profile web up -d`.

## Model provider endpoint validation

By default vendor-credential base URLs are SSRF-validated
(`apps/api/src/modules/vendor-credentials/application/vendor-credential-probe.ts`
`validateVendorProbeBaseUrl`): HTTPS only, local/private/metadata hosts
rejected. Right for SaaS; wrong for the common self-host pattern of pointing
an OpenAI-Compatible credential at a LAN model server
(`http://10.0.2.50:11434/v1` — Ollama, vLLM, an one-api gateway).

Set `MOSOO_VENDOR_PROBE_RELAXED=true` in `.env`, then
`docker compose up -d --force-recreate mosoo`. Relaxed mode accepts `http://`
and private/loopback bases both when saving a credential and when testing it
(workerd's self-host fetch policy already allows public+private+local, so
validation was the only blocker). Credential-bearing URLs
(`http://user:pass@host`) and non-HTTP protocols stay rejected. Trade-off:
the API process will fetch whatever endpoint any stored credential points
at — trusted networks with trusted tenants only (see Security posture).

## Verification

```bash
# All services up and healthy
docker compose ps

# API health
curl -fsS http://<host>:8787/api/health

# Full config-doctor (13 legs — migrations, buckets, squid, sandbox net, workerd, ...)
# NOTE: `docker compose exec` starts with a fresh env — no MOSOO_SELFHOST_CONFIG —
# so point admin at the rendered config file the entrypoint wrote.
docker compose exec mosoo bun /opt/mosoo/apps/selfhost/bin/admin.ts \
  config-doctor --config /var/lib/mosoo/deploy/selfhost.config.json

# First account — emailOTP flow:
#   POST /api/auth/sign-up/email { email }   (or use the console sign-up)
#   → OTP lands in <state>/email (default docker/state/email)
#   → verify + sign-in via the email-otp endpoints
# Inspect the outbox from the host (bind mount, no volume lookup needed):
ls -t docker/state/email            # newest JSON file carries the OTP
```

## Security posture

- **Loopback publicOrigin enables the dev auth backdoor.** If
  `MOSOO_PUBLIC_ORIGIN` resolves to `127.0.0.1` / `localhost` / `::1`,
  `isDevelopmentBackdoorLoopbackOrigin` (imported from `@mosoo/development-auth`,
  gated at `apps/api/src/modules/auth/infrastructure/better-auth.ts:149-152`)
  enables the `@mosoo.ai` development login backdoor. The entrypoint prints
  a loud warning; for any non-local deployment set `MOSOO_PUBLIC_ORIGIN` to
  the host's real LAN/public IP.
- **`MOSOO_DEV_BACKDOOR=true` forces that backdoor on ANY origin.** It is an
  explicit `.env` knob (rendered through the entrypoint into the
  `auth.devBackdoor` config field and the `MOSOO_DEV_BACKDOOR` workerd
  binding). When enabled, any `@mosoo.ai` address signs in with **no OTP at
  all** — anyone who can reach the API can become any such account. Intended
  for PoC/dev on a closed network (e.g. log into the console with
  `dev@mosoo.ai` without configuring SMTP); **never** enable it on a reachable
  deployment. The console treats `@mosoo.ai` as "try the backdoor, fall back
  to OTP" — the server always holds the authority.
- **`MOSOO_VENDOR_PROBE_RELAXED=true` disables vendor endpoint SSRF
  validation.** Model-provider base URLs may then be plain `http://` and
  point at loopback/private/metadata addresses, so LAN model servers can be
  registered and probed (see "Model provider endpoint validation"). The API
  will fetch whatever URL a stored credential names — leave this `false`
  whenever anyone you don't trust can create or edit credentials.
- **`MOSOO_PUBLIC_ORIGIN` doubles as the auth trusted origin.** better-auth
  pins `trustedOrigins`/`baseURL` to it
  (`apps/api/src/modules/auth/infrastructure/better-auth.ts:99,143-150`).
  If browsers sign in through the **web console on :8080** (nginx proxies
  `/api/` to the server), set it to `http://<host>:8080` — leaving it on the
  bare API origin (`:8787`) makes the console's auth calls fail the
  origin check ("page opens, login doesn't"). Direct API clients on the
  API port are unaffected (no browser Origin header).
- **`MOSOO_EGRESS_EXTRA_PORTS` extends the sandbox egress port allow-list.**
  The rendered squid ACLs admit 80/443/8080/3128 only — a model gateway on any
  other port (e.g. `http://<model-gateway-ip>:9201`, the first Linux bring-up
  2026-10-30) gets a proxy 403 and the run dies on the model call. List extra
  ports comma-separated in `.env`; the launcher re-renders `squid.conf` at
  boot and pushes `squid -k reconfigure` when the file drifted. Empty
  (default) keeps the ACLs byte-identical to the built-in set. The knob moves
  the PORT rules only — `deny mosoo_rfc1918` / `mosoo_ula` / `mosoo_linklocal`
  and `mosoo_reserved_ports` still block private destinations and 22/25/135/
  137/138/139/445/3389 whatever the port list says.
- **MinIO default creds are public.** `mosoo`/`mosoosecret` is in this repo
  and the justfile — change before exposing the host to any network beyond
  loopback.
- **Lifecycle bridge stays on 127.0.0.1** (R-P2-46) — sandboxed containers
  cannot reach it directly; only the launcher on the host can.
- **Published ports default to loopback** (`API_BIND=127.0.0.1`,
  `WEB_BIND=127.0.0.1`) — compose binds the API (`:8787`) and web (`:8080`)
  ports to 127.0.0.1 unless `.env` overrides the bind address. A bare
  `docker compose up -d` therefore serves only the host itself; LAN/public
  exposure requires an explicit `API_BIND=0.0.0.0` / `WEB_BIND=0.0.0.0` in
  `.env`. MinIO's API port (`:9000`) is deliberately exempt: sandbox
  containers reach MinIO and the squid sidecar via the bridge gateway DNAT, and
  a loopback bind on `:9000` would break that leg. The MinIO console (`:9001`)
  is loopback by default via `MINIO_CONSOLE_BIND` — only the operator's
  browser needs it. Control LAN/public access
  at the firewall rather than the bind address — see Bind model & published
  ports and Firewall: DOCKER-USER example above.
- **DOCKER-USER firewall default-deny is NOT shipped.** Sandbox containers
  on `mosoo-sbx-*` nets are routed (Internal:false, ICC-off per R-P2-39)
  and the only cap grant is the four squid caps (SETUID/SETGID/CHOWN/NET_RAW,
  R-P2-45). Production hardening requires a DOCKER-USER iptables rule — for
  the session pool that rule is `docker/egress-rules.sh` (Egress enforcement
  above; mandatory whenever `MOSOO_EGRESS_ENFORCE=true` is declared), the
  generic hand-written runbook example is in Firewall: DOCKER-USER example
  above.
- **SIGTERM graceful-stop acceptance.** Run
  `sh docker/tests/entrypoint-signals.sh` on the deployment host after
  `docker compose up -d mosoo` — it issues `docker stop -t 35`, asserts the
  launcher exits 0 (no SIGKILL) and not OOM-killed, proving the entrypoint
  `exec` → PID-1 launcher → `shutdown()` signal chain drains within the
  stop grace window.

## Honest caveats

| Item                                    | Status                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `transport=direct` Linux first bring-up | **settled against Linux (2026-10-30, Docker 29.7.0): do not use `direct` on a plain Linux engine.** The readiness ping to the session IP crosses bridge nets (worker on `mosoo_default`, sandbox on `mosoo-sbx-<id>`) and the engine's `FORWARD` chain drops it by design (workerd `connect(): Connection timed out` in the server log; startup dies at the 60 s startup-RPC cap while the sandbox container itself is healthy and listens on `0.0.0.0:3000`). **Set `MOSOO_TRANSPORT=exec-proxy`** — the transport all Mac evidence (Plan-2) used, confirmed working end-to-end on this Linux bring-up (provision → daemon ping → session → process start). The bug is against `direct`'s assumption that cross-bridge container routing is open.                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Web console build                       | **unverified** on a fresh Linux box; may require Cloudflare-only bindings. The service sits behind the opt-in `web` profile by design — plain `docker compose up -d` never starts it and the API path is the contract. Start it explicitly with `docker compose --profile web up -d` once `mosoo-web:local` is built. The containerized console is static + proxy only; worker-side niceties served by `apps/web/src/worker.ts` on Cloudflare (notably `/.well-known/oauth-*` agent-discovery endpoints) are not part of this bundle — agents and integrations should use the API origin directly.                                        |
| Mac evidence                            | §7.3-preliminary in the spec — Mac uses a different transport + different driver image build path. This bundle is Linux-native. Validation run on the Intel Mac (2026-10-21) passed end-to-end with the documented overrides (`exec-proxy`, `egress=none`, local MinIO image). One known bug, since fixed: `config-doctor`'s `sandbox-image` leg used `HEAD /images/{name}/json`, which the engines in the field answer **404 even when the image exists** (GET on the same path returns 200) — seen on Mac (2026-10-21) and confirmed on the Linux VM directly against the Docker 29.7.0 daemon socket, no proxy in between (2026-10-30). `inspectImage` now probes with GET; expect `12/12` on every engine. |
| `runsc` / gvisor                        | Default `isolation=hardened` (runc). `MOSOO_SANDBOX_ISOLATION=gvisor` routes session containers to `HostConfig.Runtime=runsc` — but ONLY after the host installs runsc and registers it in `/etc/docker/daemon.json`; otherwise every provisioning fails with "Unknown runtime specified runsc". **The P3 re-verification ran on the Linux VM 2026-11-02 and gVisor FAILED** (`docs/selfhost/linux-verification.md` §5): under runsc the Docker archive API silently loses host→container writes, so the exec-proxy body spool and every body-carrying daemon call 500, and checkpoint/backup restore cannot work. This is a platform-contract fact, not host flakiness — keep `hardened`; do not enable `gvisor` on this bundle as designed. |
| `cloudflare/sandbox` image              | **Not needed at runtime.** Sessions run the driver image (`MOSOO_DRIVER_IMAGE`), which implements the sandbox-daemon HTTP contract itself; the `0.12.9` in config is the `expectedDaemonVersion` protocol pin, checked against each session container's `/api/version` (`apps/api/src/platform/selfhost/sandbox/handle.ts:539-577`). The CF image appears only in the Plan-1 probes (`apps/selfhost/probes/`) that validated driver fidelity, and a shipped-code test forbids any `@cloudflare/sandbox` reference.                                                                                                                        |
| MinIO image source                      | Docker Hub delivery for MinIO is **dead** (verified 2026-10-21: `hub.docker.com/v2/repositories/minio/minio` returns "object not found"). Default `quay.io/minio/minio:latest` is MinIO's post-2025 primary distribution; quay API requires auth so it's not anonymously verifiable from every network. Override `MINIO_IMAGE` for your mirror. Any S3-API-v4-compatible MinIO build works.                                                                                                                                                                                                                                               |

## Troubleshooting

**`docker compose up -d` cannot find `mosoo-server:local` (pull error).**
Images are a prerequisite — this compose file does not build them. Run
`docker build -f docker/Dockerfile -t mosoo-server:local .` from the repo
root (see Quickstart), then retry.

**Docker socket permission denied.**
The user must be in the `docker` group: `sudo usermod -aG docker $USER`, then
log out and back in. Verify with `id | grep docker`.

**`[bootstrap] FATAL: driver image … not present`.**
The entrypoint no longer builds the driver image (the container has no
daemon socket since R-P3-SOCK). Run the one-shot bootstrap once:
`docker compose --profile bootstrap run --rm driver-bootstrap` (see First
boot: driver bootstrap), then `docker compose up -d`.

**Boot fails with `Cannot connect to the Docker daemon` / unexpected
`gateway IP (fallback): 172.17.0.1` on a cold host.**
Likely the latent proxy boot race (R-P3-DEPSTART — see Known limits): the
entrypoint's docker CLI calls reached the proxy before haproxy was listening.
Retry `docker compose up -d mosoo` once `docker compose ps` shows the proxy
running, and set `MOSOO_GATEWAY_IP` explicitly if your bridge subnet is not
the default.

**Driver bootstrap build fails: missing driver sources.**
The server image bakes the driver build context from `apps/driver` (a git
submodule) at image-build time, including the generated `dist/driver.mjs` —
so an empty context means the submodule was uninitialized when
`mosoo-server:local` was built. Fix: `git submodule update --init --checkout
apps/driver`, rebuild the server image
(`docker build -f docker/Dockerfile -t mosoo-server:local .`), then re-run
the bootstrap service. No host-side bun is needed on this path.

**Rebuilt `mosoo-server:local` but the running stack is unchanged.**
Tag drift — plain `up -d` does not recreate on a same-name tag swap. Run
`docker compose up -d --force-recreate mosoo` (see Upgrade & rollback).

**Squid pull fails (`MOSOO_EGRESS=proxy` default).**
If the digest-pinned image is unreachable from your network, disable egress
temporarily: `MOSOO_EGRESS=none docker compose up -d`. Sandbox sessions will
have NO outbound network. For a custom squid image:
`MOSOO_SQUID_IMAGE=your-mirror/squid:tag`.

**MinIO unreachable from sandbox containers.**
The entrypoint auto-detects the bridge gateway; override if your docker
daemon uses a non-default bridge: `MOSOO_GATEWAY_IP=10.0.0.1 docker compose up -d`.
Verify with `docker network inspect bridge --format '{{range .IPAM.Config}}{{.Gateway}}{{end}}'`.

**Stale config after env change.**
The entrypoint regenerates `/var/lib/mosoo/deploy/selfhost.config.json` on
every boot, so env changes take effect on `docker compose restart`. Secrets
persist in `/var/lib/mosoo/deploy/secrets.env` — delete that file (and
restart) to regenerate secrets (full reset of auth tokens + vault).

**justfile `selfhost:minio` recipe fails.**
The recipe's `minio/minio:latest` tag has the same dead-Docker-Hub-delivery
problem. Use this bundle's compose (which defaults to quay.io) or override
`MINIO_IMAGE` locally. Do NOT edit the justfile — it's used by other paths.

**Web console fails to build.**
Expected — the console is opt-in (`--profile web`) and the API stack comes up
without it. If you need the console, investigate `apps/web` build deps; file a
bug if it's a Cloudflare-only binding issue. The API path (`http://<host>:8787`)
is the contract and works without the console.

**MinIO healthcheck fails (`mosoo` never becomes healthy, compose up hangs).**
The MinIO healthcheck uses `curl -f http://127.0.0.1:9000/minio/health/live`,
which assumes `curl` ships in the MinIO image. The default
`quay.io/minio/minio:latest` is not anonymously verifiable from every
network, and a future MinIO build could drop curl. If this probe fails,
either override `MINIO_IMAGE` to a build that ships curl, or swap the probe
in `docker-compose.yaml` to `mc ready local` (MinIO's own readiness command)
or `wget -qO- ...` (some MinIO builds ship wget instead). This is an
unverified dependency of the chosen default image — if you hit it, please
file a bug with your MinIO image digest so the default can be tightened.
