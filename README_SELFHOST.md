# mosoo Self-Host — Deployment Guide

This repository can run the whole mosoo product on your own hardware, with every
Cloudflare platform service replaced by a self-hosted component:

| Cloudflare service | Self-host replacement | Lives in |
|---|---|---|
| D1 (SQLite) | SQLite sidecar process + append-only migration ledger | `apps/selfhost/src/d1`, `src/db` |
| R2 (objects) | MinIO, S3-compatible | `apps/selfhost/src/r2` |
| Queues | outbox table + at-least-once delivery engine | `apps/selfhost/src/queue` |
| Email | SMTP client or file outbox | `apps/selfhost/src/email` |
| Containers | in-house Docker sandbox provider (per-session /24 bridges, squid egress) | `apps/selfhost/src/sandbox` |
| Workers runtime | workerd standalone — the application code is unchanged | `apps/selfhost/src/launcher` |

The deployable bundle is [`docker/`](docker/). Its deep-dive runbook is
[`docker/README.md`](docker/README.md); this page tells you which door to walk
through first. Pick a tier:

1. **Quickstart** — you want mosoo running on one Linux host with the default,
   safe posture. ~15 minutes, no reading required beyond this section.
2. **Adapt it to your environment** — same bundle, chosen through `docker/.env`
   and documented knobs: LAN exposure, HTTPS, egress policy, email, storage
   layout. No code changes.
3. **Deep customization** — you want to replace a component, change the network
   shape, or fold the self-host branch upstream. Read the architecture notes
   first; every swap point has a named file.

---

## Before you start

- A **native Linux** Docker host. The bundle is verified on Docker 29.7.0
  (2 CPU / 2 GB is enough for small multi-tenant use). Docker Desktop works
  too, but requires the state-dir overlay — see Tier 2.
- Your user must have access to the Docker socket.
- Ports the stack uses on the host: `8787` (API), `8080` (web console,
  optional), `9000`/`9001` (MinIO API/console), `3128` (sandbox egress proxy).

---

## Tier 1 — Quickstart

Commands run from the repository root unless noted. Full details for every
step: [`docker/README.md`](docker/README.md).

```bash
# 1. Build the images (compose never builds for you)
docker build -f docker/Dockerfile -t mosoo-server:local .
docker build -f docker/Dockerfile.web -t mosoo-web:local .   # optional console

# 2. Create the environment file
cp docker/.env.example docker/.env
```

In `docker/.env`, at minimum:

- `MINIO_ACCESS_KEY` / `MINIO_SECRET_KEY` — replace the factory defaults
  (config-doctor keeps warning while they are still defaults).
- `MOSOO_TRANSPORT=exec-proxy` — on native Linux, `direct` cannot work
  (the readiness ping crosses bridge networks and the engine drops it).
- `MOSOO_PUBLIC_ORIGIN` — the exact URL users will open, including the port.
  Two traps: a wrong port gives "page opens, login doesn't"; a loopback
  origin quietly enables the development backdoor.
- `MOSOO_HOST_STATE_DIR` — host-absolute path of the state directory
  (the compose lane needs it; see "State-dir path domains" in the runbook).

```bash
# 3. First boot only — build the driver image once
cd docker
docker compose --profile bootstrap run --rm driver-bootstrap

# 4. Start
docker compose up -d                      # API stack: mosoo + MinIO + docker proxy
docker compose --profile web up -d        # optional console on :8080

# 5. Verify — mosoo must show "healthy", doctor must pass all 13 legs
docker compose ps
docker compose exec mosoo bun /opt/mosoo/apps/selfhost/bin/admin.ts \
  config-doctor --config /var/lib/mosoo/deploy/selfhost.config.json
```

Open the `MOSOO_PUBLIC_ORIGIN` URL and sign in. You now have a working
multi-tenant mosoo.

**What the defaults already do for you:** every published port binds to
loopback except the MinIO API (`:9000`, required by the sandbox data path);
the web console is not started at all unless you ask; queue delivery is on;
sandbox egress goes through squid; graceful shutdown checkpoints the database
(30 s stop window). The `MOSOO_PRODUCTION` posture switch stays off — before
serving real users, walk [`docs/selfhost/launch-checklist.md`](docs/selfhost/launch-checklist.md).

---

## Tier 2 — Adapt it to your environment

Everything here is a `.env` knob or a documented mount; no code changes.

### How users reach the product

| Goal | Do |
|---|---|
| LAN-only service | `API_BIND` / `WEB_BIND` to the host's LAN address; then the login origin must be `http://<host-ip>:8080` when the console proxy fronts the API on `:8080` |
| Domain + HTTPS | put certificates in `docker/web/ssl/`, add a TLS server block in `docker/web/conf.d/nginx.conf`, `docker compose restart web` (no rebuild), set `MOSOO_PUBLIC_ORIGIN` to the `https://` URL |
| Reach the MinIO console remotely | it is loopback-bound by default; prefer an SSH tunnel, or set `MINIO_CONSOLE_BIND` deliberately — see the console notes in the runbook |
| Lock everything down for real traffic | set `MOSOO_PRODUCTION=true` — refuses unsafe postures at boot, warns on relaxed vendor probing |

Both network shapes are itemized in
[`docs/selfhost/launch-checklist.md`](docs/selfhost/launch-checklist.md).

### What sandboxes may talk to

- `MOSOO_EGRESS=proxy|none` — default `proxy` (squid allow-list).
- Model gateway on a non-standard port (e.g. `:9201`)? Add
  `MOSOO_EGRESS_EXTRA_PORTS`; without it squid's built-in port list blocks it.
- Session-level egress enforcement: install the deploy-time static rules with
  `sudo ./egress-rules.sh install ENV_FILE=.env` (run as root from `docker/`),
  check with `verify`;
  declare allowed destinations via `MOSOO_EGRESS_ALLOW_DESTS` and enable
  `MOSOO_EGRESS_ENFORCE=true`. Design:
  [`docs/selfhost/sandbox-network-design.md`](docs/selfhost/sandbox-network-design.md).
- Private-IP/LAN model endpoints need `MOSOO_VENDOR_PROBE_RELAXED=true` —
  production keeps a boot warning for exactly this: relaxed probing means
  credentials can point the server at any http/https host. Firewall it.

### Mail

`MOSOO_EMAIL_PROVIDER=file` (writes verification messages to the state dir —
fine for evaluation) or `smtp` with the `SMTP_*` keys.

### Where the data lives, and on what filesystem

- Database, config, secrets, mail outbox: `MOSOO_STATE_DIR` (default
  `./state`); object data: `MINIO_DATA_DIR` (default `./minio-data`).
- On **Docker Desktop / any virtiofs share**, add the named-volume overlay
  `docker/compose.state-volume.yaml` — the 2026-10-30 corruption incident was
  exactly virtiofs + WAL + hard stop. Five-step migration in the runbook's
  "State-dir mount shapes".
- Never `docker compose down -v`, never hard-kill containers. Snapshot before
  every upgrade: [`docs/selfhost/disaster-recovery.md`](docs/selfhost/disaster-recovery.md).

### Day-2 operations

Health check script (`docker/ops/healthcheck.sh`), admin CLI (`config-doctor`,
`queue-status`, `queue-replay`, `dead-letter`, `db-migrate`, token rotation),
image digest pinning, upgrade by retag, rollback policy — all in
[`docker/README.md`](docker/README.md). Session workspace restore paths
(checkpoints and archives): [`docs/selfhost/recovery-manual.md`](docs/selfhost/recovery-manual.md).

---

## Tier 3 — Deep customization

Read the architecture notes first:
[`docs/selfhost/deployment-topology.md`](docs/selfhost/deployment-topology.md)
and [`docs/selfhost/business-flows.md`](docs/selfhost/business-flows.md).

### Configuration pipeline (who generates what)

`.env` → container `entrypoint.sh` renders `selfhost.config.json`, squid.conf
and the workerd config → the launcher boots sidecar + workerd →
`config-doctor` (13 legs) verifies the running shape. A host-side preview of
the rendered config exists (`docker/render-config.mjs`). Contract: an unset
knob renders byte-identical output to the default bundle — your patches stay
reviewable.

### Swap points per component

| Component | Entry file(s) | Notes |
|---|---|---|
| Object storage | `apps/selfhost/src/r2/s3.ts` | any S3-compatible endpoint via `MINIO_IMAGE`/keys; presigning is endpoint-pinned |
| Database | `apps/selfhost/src/d1/`, `src/db/ledger.ts` | production D1 file is **append-only**: never reset, never rewrite an applied migration |
| Queues | `apps/selfhost/src/queue/engine.ts` | outbox + lease sweep; delivery toggle warns loudly when off |
| Sandbox provider | `apps/selfhost/src/sandbox/` | engine-API client, lifecycle bridge (exec-proxy transport), create-spec, network-pool |
| Platform glue | `apps/api/src/platform/selfhost/` | the only application-side seam: adapters, tick bridge, bridge clients — the Cloudflare platform path stays intact for upstream mergeability |

Business-code adaptations are deliberately minimal and listed by file in the
commit `fix(api): business-code adaptations for self-host runtimes`.

### Field-verified limits (don't relearn these the hard way)

`docs/selfhost/linux-verification.md` — notably: `direct` transport does not
work on plain Linux engines, and **gVisor failed re-verification** (archive
writes are silently lost under runsc) — keep `MOSOO_SANDBOX_ISOLATION=hardened`.

### Contributing / keeping upstream

Development setup, generated-file rules, migration and deployment gates:
[`CONTRIBUTING.md`](CONTRIBUTING.md); project guardrails:
[`AGENTS.md`](AGENTS.md).

---

## Document map

| File | What it answers |
|---|---|
| [`docker/README.md`](docker/README.md) | the operations runbook: every command, every knob, every known limit |
| [`docker/.env.example`](docker/.env.example) | the full environment surface, annotated |
| [`docs/selfhost/launch-checklist.md`](docs/selfhost/launch-checklist.md) | item-by-item sign-off before real users (both network shapes) |
| [`docs/selfhost/disaster-recovery.md`](docs/selfhost/disaster-recovery.md) | database/state/MinIO backup, corruption and whole-host recovery |
| [`docs/selfhost/recovery-manual.md`](docs/selfhost/recovery-manual.md) | session workspace checkpoint/archive recovery |
| [`docs/selfhost/deployment-topology.md`](docs/selfhost/deployment-topology.md) | component and network topology, image inventory |
| [`docs/selfhost/sandbox-network-design.md`](docs/selfhost/sandbox-network-design.md) | session bridge pool and egress enforcement design |
| [`docs/selfhost/linux-verification.md`](docs/selfhost/linux-verification.md) | production-shape verification evidence and field limits |
