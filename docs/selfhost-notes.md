# Self-host operator notes

Plan 1 foundation — loopback acceptance verified 2026-10-16.

## Configuration walkthrough

Copy `apps/selfhost/selfhost.config.example.json` to a private location; pass it via `MOSOO_SELFHOST_CONFIG` (env var) or `--config <path>` to the admin CLI.

| Field                        | Required                     | Notes                                                                                                                                                                                                                                                   |
| ---------------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `stateDir`                   | yes                          | Directory for D1 sidecar file, durable-object scratch, email outbox. Created on demand.                                                                                                                                                                 |
| `internalToken`              | yes                          | ≥16 chars; used as `x-mosoo-sidecar-token` between worker and D1 sidecar.                                                                                                                                                                               |
| `api.host/port/publicOrigin` | `publicOrigin` yes           | Listener bind + the origin advertised to clients (better-auth redirects, CORS, API key base URL). Use `127.0.0.1` for loopback only.                                                                                                                    |
| `sidecar.host/port`          | no (defaults 127.0.0.1:8790) | D1 wire-protocol sidecar.                                                                                                                                                                                                                               |
| `emailBridge.host/port`      | no (defaults 127.0.0.1:8791) | Bridge HTTP surface: `GET /health` and `POST /email` (SMTP/file dispatch).                                                                                                                                                                              |
| `objectStorage`              | yes                          | S3-compatible endpoint + two buckets (`file`, `backup`). PoC used MinIO on `<POC_HOST>:9000`.                                                                                                                                                           |
| `queue.deliveryEnabled`      | no (default `true`)          | Default on — the queue overlay dispatches work through the consumer sweep. Set explicitly to `false` to disable; the launcher prints a startup WARN when disabled. See [Queue delivery and the lease sweep](#queue-delivery-and-the-lease-sweep-plan-2). |
| `email.provider`             | `file` or `smtp`             | `file` writes JSON files to `email.dir` (lazy-create). `smtp` needs host/port + optional TLS/auth.                                                                                                                                                      |
| `secrets.*`                  | yes                          | Three ≥16-char secrets: better-auth session signing, runtime action tokens, vault root key. Rotate by re-issuing; there is no KMS in Plan 1.                                                                                                            |

## Launcher usage

```bash
# Programmatic (the acceptance test path):
import { runLauncher } from "apps/selfhost/src/launcher/launcher";
const { shutdown } = await runLauncher(cfg);
// ... later ...
await shutdown();

# CLI wrapper (dev):
just selfhost:dev
# Reads apps/selfhost/selfhost.config.example.json, bundles the API worker, runs the launcher.
# MinIO is NOT started by selfhost:dev — bring it up separately with `just selfhost:minio`
# if object storage is needed (idempotent docker start-or-create recipe).
```

`runLauncher` returns `{ shutdown }` and spins up in one process: D1 sidecar HTTP server + email-bridge HTTP server (both in-process) → ping sidecar until healthy → apply migrations → ensure S3 buckets → spawn workerd → poll `/api/health` until 200 → start 60s cron-tick interval. Shutdown tears down the tick, workerd, sidecar and bridge.

## Admin CLI

`bun apps/selfhost/bin/admin.ts <command>`:

| Command                                                            | Purpose                                                                                                                 |
| ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| `db-migrate [--config <path\|env>]`                                | Apply drizzle migration chain to the sidecar SQLite. Stop the launcher first to avoid SQLite lock contention.           |
| `config-doctor [--config <path\|env>]`                             | Six probes: config, sidecar-ping, migrations, buckets, email-bridge, workerd-health. Exit 1 on any failure.             |
| `dead-letter [--config <path\|env>] [--limit <n>] [--replay <id>]` | List `state='dead'` rows; for `api-command` rows whose payload carries a `commandId`, joins `api_command` to surface `cmd_status` and `cmd_error=<code>: <message>`. `--replay <id>` moves one back to `state='retry'` with `attempts=0`. |

`--config env` (default) reads JSON from `MOSOO_SELFHOST_CONFIG`; `--config <path>` reads a file.

## What works in Plan 1

- **workerd as the API host**: the Cloudflare-compiled bundle runs identically on self-host; every adapter swap (D1, queue, S3, email) is transparent to the worker.
- **D1 sidecar**: wire-encoded protocol (base64 blobs via `{$b64: "..."}`), drizzle + better-auth compatibility (methods are bound in the constructor so destructured callers keep `this`).
- **Queue overlay**: `queue.send()` writes `queue_delivery` rows; delivery is disabled so they stay `pending` (see below).
- **S3 file storage**: PUT/GET via the existing `aws4fetch` signer; `SANDBOX_FILE_BUCKET_LOCAL="true"` fail-closed semantics match self-host expectations.
- **Email bridge**: file outbox (dev) and SMTP bridge (prod) behind the same HTTP surface; `/health` reachable on its own port.
- **Public API v2**: thread creation, API-key auth, session run enqueue — all proven by the loopback acceptance test.
- **Admin CLI**: db-migrate, config-doctor, dead-letter inspection.
- **D1 durability across restarts**: shutdown → relaunch preserves all rows (acceptance step 7).

## Queue delivery and the lease sweep (Plan 2)

`queue.deliveryEnabled` is the single switch that decides whether the queue overlay actually dispatches work. The default is `true` (on) — the producer path `queue.send({ queueName, body, message_id, visible_at })` writes a `queue_delivery` row and the consumer sweep polls, leases, delivers and dead-letters. To disable, set `deliveryEnabled: false` explicitly; the launcher prints a WARN at startup (`queue delivery is DISABLED ...`) so the choice is never silent.

When delivery is on:

1. **Lease semantics.** Every `deliverDue` run atomically promotes due `retry` rows to `inflight` with `visible_at = now + leaseTimeoutMs` (default 900 000 ms = 15 min). The lease is the "consumer is alive" promise: if the consumer crashes mid-delivery, the row stays `inflight` but the next sweep (`sweepStaleInflight`, same 15-min default) flips it back to `retry` with `last_error = 'lease expired'`, so no work strands. The lease MUST exceed the longest expected delivery (Plan-2 sandbox provisioning turn is ≤ 30 s; 15 min leaves 30× headroom for slow engines and retry backoff).
2. **Retry / dead-letter.** Each throw persists a `retry` outcome with `visible_at = now + retry delay`; at `maxAttempts` the row flips to `state = 'dead'`. The `admin dead-letter` CLI lists and (`--replay <id>`) resets a row back to `retry` with `attempts = 0`.
3. **Inline fast path.** `session_run_dispatch` commands run inline on the producer when the consumer is idle — no wait for the next tick. This is what makes first-turn latency the queue's contribution ≈ 0.
4. **Concurrency cap.** Up to 5 `ENV_BUILD` (provisioning) consumers run in parallel; additional rows wait. Provider memory footprint is the limit, not the queue — and the cap is inherited from the existing CF worker, not enforced in Plan-2 code.

To enable:

```json
{ "queue": { "deliveryEnabled": true } }
```

That is the only config change. The producer and consumer are already in the bundle; flipping the bit makes the tick loop dispatch instead of accept-and-drop.

When a row gets stuck (consumer crash, buggy listener, etc.), recovery:

```bash
bun apps/selfhost/bin/admin.ts dead-letter --config $MOSOO_SELFHOST_CONFIG
bun apps/selfhost/bin/admin.ts dead-letter --config $MOSOO_SELFHOST_CONFIG --replay <rowId>
bun apps/selfhost/bin/admin.ts queue-replay --queue api-command --state retry --config $MOSOO_SELFHOST_CONFIG
```

`queue-replay` bulk-moves rows between states (with `--limit`); `dead-letter --replay` is the single-row reset.

The `dead-letter` listing joins the `api_command` ledger to surface the root cause. A typical line (test-pinned shape from `apps/selfhost/tests/admin-sandbox.test.ts`; actual ids and counts differ on a live box):

```
id=d1 queue=api-command attempts=5 payload={"commandId":"cmd-1"} last_error=attempts exhausted cmd_status=queued cmd_error=daemon.http_502: DaemonRequestError: POST /api/execute 502
```

Fields: `id`, `queue`, `attempts`, `payload` (truncated to 200 chars), `last_error` (queue retry exhaustion reason), then — for rows whose payload carries a `commandId` — `cmd_status` and `cmd_error=<code>: <message>` from the `api_command` row.

The in-container healthcheck (`apps/selfhost/bin/healthcheck.ts`, pinned from `apps/selfhost/tests/healthcheck.test.ts`) produces one line and exits 0/1/2:

```
health=ok api=up sidecar=up pending=0 retry=0 dead=0 oldest_age_s=0
```

Verdicts: `ok` (exit 0) — everything green; `warn` (exit 1) — dead-letter rows present but API/sidecar healthy and no stale backlog; `fail` (exit 2) — API or sidecar down, or pending/retry rows older than 15 min. Compose maps exit codes 0 and 1 to healthy (warn does not flip the container unhealthy); only exit 2 marks it unhealthy.

## PoC-host caveats

The Plan-1 evidence was gathered on an Intel Mac (`<user>@<POC_HOST>`) with MinIO running in Docker. Spec §7.3 marks this host for P1/P2/P4 only:

- **P1 (daemon reachability), P2 (backup-chain fidelity), P4 (DO-SQL optional verification)**: conclusions are portable — they depend on images/protocols, not the host kernel.
- **P3 (runsc/gvisor sandbox)**: the Mac result is preliminary. Docker Desktop on Mac runs a Linux VM; gvisor needs to be injected as a custom runtime, which Docker Desktop may not support. **The final P3 verdict must be reproduced on a Linux host without KVM** (or the target cloud VM) before it can be treated as definitive.
- All PoC files live under `/Users/vbot/workspace/mosoo-poc/` per user instruction.

## Corporate / loopback-hijacking proxy caveat

On hosts where an HTTP proxy is configured globally (e.g. `HTTP_PROXY`/`HTTPS_PROXY` set to `127.0.0.1:7897` for office use), the proxy may intercept loopback and direct-LAN requests — including the sidecar's `http://127.0.0.1:8790/v1/ping`, the workerd `/api/health` poll, and the PoC Mac's MinIO at `<POC_HOST>:9000`. Before running `just selfhost:dev`, `just selfhost:e2e`, the gated `r2-integration.test.ts`, or any `config-doctor` probe, prefix the invocation with `NO_PROXY='*' HTTP_PROXY= HTTPS_PROXY=` (bash) or clear the variables in the shell that runs the command. Without this, even `localhost` fetches fail with `ECONNREFUSED` / `403` from the proxy and the operator can waste time debugging a non-existent self-host defect.

## Fusion whitelist (spec §1.3)

Plan-1 code lives exclusively in:

- `apps/selfhost/**` (the new self-host app)
- `apps/api/src/platform/selfhost/**` (platform adapter entry)
- Three touch-points in `apps/api/src/platform/cloudflare/create-api-worker.ts` (fetch/scheduled/queue entry wrappers)
- One schema file + index export in `pkgs/db/src/schema/**`
- Root `package.json` script path lists
- `justfile` recipes

No business-module edits. The CF lane behaves identically with `MOSOO_SELFHOST_CONFIG` absent.

## Acceptance test

```bash
# Start MinIO (idempotent):
just selfhost:minio

# Build the bundle:
just selfhost:bundle

# Run the loopback acceptance (gated on MOSOO_SELFHOST_ACCEPTANCE=1):
just selfhost:e2e
# Equivalent to: MOSOO_SELFHOST_ACCEPTANCE=1 bun test apps/selfhost/tests/acceptance.test.ts
```

The 7-step sequence:

1. `GET /api/health` → 200 + `{ ok: true }`
2. Backdoor login (`POST /api/auth/development-backdoor/mosoo-ai-login`) → session cookie for `@mosoo.ai` OTP bypass
3. GraphQL `onboardingBootstrap` + `createProject` + public API key create → project ID + `msp_...` key
4. `POST /api/v2/projects/:id/threads` with vendor credential + user message → HTTP 2xx + `queue_delivery` row with `queue_name='api-command'`, `state='pending'`
5. `SELECT boot_token_hash` blob round-trip through the live sidecar (proves wire-encoded blob path)
6. Email bridge `GET /health` → 200 + file outbox untouched (backdoor path sends no mail)
7. `shutdown()` → `runLauncher()` again → session row persists (D1 durability)

---

# Plan 2 — sandbox delegate and the runtime turn (added 2026-10-20)

Plan 2 closes the loop: a user message now survives the queue, provisions a real container, runs a driver turn inside it, commits a checkpoint to object storage, and resumes on the next message. The section below documents what changed, what the operator flips, and — critically — the honest edges of what Plan 2 actually delivers.

## Topology

```
                       ┌──────────────────────────────────────────────┐
                       │ launcher process (bun, apps/selfhost/bin)    │
                       │                                              │
 user HTTPS ────────▶  │  workerd ──► API + web worker (bundle.js)    │
                       │       │            │                         │
                       │       │            ▼  Durable Object disk    │
                       │       │            │  SQLite (sessions,      │
                       │       │            │  terminals, alarms)     │
                       │       │            │                         │
                       │       └─── fetch ──┴──► D1 sidecar (HTTP,   │
                       │                          :8790, in-proc)     │
                       │                                              │
                       │       email bridge ──► :8791 (in-proc)       │
                       │                                              │
                       │       lifecycle bridge ──► :8792 (in-proc,   │
                       │                           Docker control)    │
                       └──────────────┬───────────────────────────────┘
                                      │
                    docker.sock / tcp │  creates & controls
                                      ▼
                 ┌────────────────────────────────────────┐
                 │ Docker engine                          │
                 │                                        │
                 │  mosoo-sandbox-<id>  (driver container)│
                 │       ▲                                │
                 │       │ on per-session L2 net          │
                 │       │   (mosoo-sbx-<n>, ICC off)     │
                 │       │                                │
                 │  mosoo-control L2 net (ICC off) ◀──────┤
                 │       │                                │
                 │       ├── mosoo-squid (proxy, :3128)   │
                 │       └── mosoo-minio (S3, :9000)      │
                 └────────────────────────────────────────┘
```

The launcher owns one process, one workerd bundle, and three in-proc HTTP surfaces (D1 sidecar, email bridge, lifecycle bridge). Everything outside the launcher is a Docker container the lifecycle bridge creates on demand and reaps when sandboxes are reclaimed. The workerd bundle is byte-identical to the Cloudflare lane's — every adapter swap (D1, queue, S3, email) is transparent to the worker; the self-host platform graph lives in `apps/api/src/platform/selfhost/**` and the bundle never imports it at runtime.

## `sandbox` config block

| Field                                   | Default                             | Notes                                                                                                                                                                                                                                                                                                                                                                                      |
| --------------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `image`                                 | _(required)_                        | Driver image, e.g. `mosoo-driver:plan2`. Built from `apps/driver/Containerfile`.                                                                                                                                                                                                                                                                                                           |
| `docker.endpoint`                       | `/var/run/docker.sock`              | Accepts `tcp://host:port` too; unix paths use Bun's `fetch` `unix:` option, with a `node:net` Agent fallback if the runtime refuses it.                                                                                                                                                                                                                                                    |
| `docker.apiVersion`                     | `v1.43`                             | Negotiated as `min(cfg, server)` — downgrade-safe (R-P2-16).                                                                                                                                                                                                                                                                                                                               |
| `lifecycleBridge.host/port`             | `127.0.0.1:8792`                    | The bridge the workerd bundle talks to for every sandbox operation. `host` MUST equal the address the workerd bundle can reach.                                                                                                                                                                                                                                                            |
| `transport`                             | `direct`                            | `direct` = workerd dials the session container's IP on the session net. `exec-proxy` = every operation routes through the bridge, which `docker exec`s into the container. **Mac Docker Desktop cannot route to session IPs** (Docker-VM networking); on Mac, set `exec-proxy`. Linux native docker: `direct` works.                                                                       |
| `isolation`                             | `hardened`                          | `hardened` = default docker seccomp + the Plan-2 capability set. `gvisor` = `Runtime: "runsc"` on create — requires gVisor installed on the docker host (Plan-3).                                                                                                                                                                                                                          |
| `runtimeName`                           | `runsc`                             | Label recorded in the sandbox row; the actual runtime switch is `isolation: "gvisor"`.                                                                                                                                                                                                                                                                                                     |
| `controlNetwork`                        | `mosoo-control`                     | L2 bridge shared by the workerd host, squid, MinIO, and every sandbox container. **Must be `Internal: false`** (Plan-2 flip from Plan-1; R-P2-39) so sandboxes can reach MinIO/workerd via published ports.                                                                                                                                                                                |
| `sessionNetworkPrefix`                  | `mosoo-sbx-`                        | Per-sandbox L2 bridge name prefix; ICC off; `Internal: false` for the same reason. Cross-sandbox traffic is blocked by L2 separation, not the `internal` flag.                                                                                                                                                                                                                             |
| `expectedDaemonVersion`                 | `0.12.9`                            | Driver daemon version the bundle expects; mismatches fail closed at readiness probe.                                                                                                                                                                                                                                                                                                       |
| `daemonPort`                            | `3000`                              | Driver daemon port inside the container.                                                                                                                                                                                                                                                                                                                                                   |
| `readyTimeoutMs`                        | `30000`                             | Upper bound on the readiness poll after container start.                                                                                                                                                                                                                                                                                                                                   |
| `controlOrigin`                         | _(optional)_                        | URL the driver dials to reach the workerd API. If unset, derived from `api.publicOrigin`. **Mac / Docker Desktop shape:** MUST be `http://host.docker.internal:<port>` — `NO_PROXY` defaults include `host.docker.internal` but not the LAN IP, so a LAN-IP origin gets routed through the proxy and squid denies it (RFC1918 destination). Linux shape: LAN IP or loopback are both fine. |
| `instanceType.cpus/memoryMiB/pidsLimit` | `1 / 2048 / 512`                    | Per-sandbox resource caps. Quotas are `df`-style guard rails (the Task-9 quota guard is an occupancy monitor, not an enforcement wall), not security boundaries.                                                                                                                                                                                                                           |
| `egress.mode`                           | `proxy`                             | `none` (no proxy, no internet) or `proxy` (squid on the control net).                                                                                                                                                                                                                                                                                                                      |
| `egress.proxyOrigin`                    | `http://127.0.0.1:3128`             | **Container-reachable** origin. On Linux: `http://<control-net-squid-ip>:3128` (or `http://host.docker.internal:3128` on Docker Desktop). The container's HTTP(S)\_PROXY env is set to this.                                                                                                                                                                                               |
| `egress.image`                          | `ubuntu/squid@sha256:6a097f68…e029` | Digest-pinned in Plan-3 (R-P2-43 closed). The old mutable `6-24.04_beta` tag never existed in any registry.                                                                                                                                                                                                                                                                                |
| `egress.hostPort`                       | `3128`                              | Host-side publish. Sandbox container → squid is via the control net, not the host port; the host port is only for operator / test probes.                                                                                                                                                                                                                                                  |

### Mac vs Linux shape differences (the two `*Origin` fields)

| Field                        | Intel Mac + Docker Desktop                                                                          | Linux + native docker                                               |
| ---------------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `transport`                  | `exec-proxy` (session IPs unroutable from the Mac host)                                             | `direct` (session IPs routable on the docker bridge)                |
| `sandbox.controlOrigin`      | `http://host.docker.internal:<port>` (NO_PROXY includes this hostname)                              | `http://<host-lan-ip>:<port>` or loopback                           |
| `sandbox.egress.proxyOrigin` | `http://host.docker.internal:3128`                                                                  | `http://<control-net-squid-ip>:3128` or `host.docker.internal:3128` |
| `isolation: "gvisor"`        | Not verified — Docker Desktop does not inject custom runtimes cleanly. Plan-3 Linux-only re-verify. | Primary target.                                                     |

The full Plan-2 Mac proof used `transport=exec-proxy`, `controlOrigin=http://host.docker.internal:8787`, `egress.proxyOrigin=http://host.docker.internal:3128`. Linux re-verification of the direct-transport legs is a Plan-3 item.

## Sandbox operations

### Listing and reclaiming

```bash
# List every managed sandbox the lifecycle bridge currently knows about:
bun apps/selfhost/bin/admin.ts sandbox-list --config $MOSOO_SELFHOST_CONFIG

# Tear one down (containers + session net; best-effort — a 404 from the engine
# means "already gone" and is swallowed by status, never by message text):
bun apps/selfhost/bin/admin.ts sandbox-reclaim <sandboxId> --yes --config $MOSOO_SELFHOST_CONFIG
```

Reclaim is idempotent and safe to re-run. On a crashed engine the bridge logs the failure and moves on; the row in the sidecar is the source of truth for what is _supposed_ to exist.

### Isolation tiers

`sandbox.isolation` has exactly two values in Plan 2:

- `hardened` — default docker seccomp, the Plan-2 capability set (SETUID/SETGID/CHOWN for squid's user drop; NET_RAW added to squid specifically for its ICMP pinger — R-P2-45). Every managed sandbox container (driver and squid alike) runs with `CapDrop: ["ALL"]` (`create-spec.ts:42`); squid's `CapAdd: ["SETUID", "SETGID", "CHOWN", "NET_RAW"]` (`squid.ts:95`) is the **only** capability grant in the self-host stack.
- `gvisor` — `Runtime: "runsc"` on create, requiring gVisor (`runsc`) installed and registered on the docker host. The Linux re-verification (2026-11-02) FAILED under runsc — see `docs/selfhost/linux-verification.md` §5; keep `hardened`.

The Task-3 unit tests pin the `Runtime: "runsc"` passthrough path (`config.isolation=gvisor` → create body contains `HostConfig.Runtime="runsc"`); no live gVisor host is needed to keep that path honest.

### The presign-endpoint dual-reachability rule (R-P2-8)

When the bundle produces a presigned S3 URL for a container to consume (e.g. backup byte legs in the host-mediated archive path), the URL's hostname must resolve and be reachable **from inside the sandbox container**. Plan 2 moved the backup byte legs to host-mediated Docker Archive transfers (R-P2-36) precisely because the sandbox container cannot in general reach the object-storage endpoint directly — on Docker-VM hosts, on hosts where MinIO is behind NAT, on hosts where the container net cannot route to the host LAN. The hard requirement is: _whatever origin the bundle hands to the container must be reachable from that container_. If it is not, the backup byte legs fail loudly with a transport error (no silent fallback to an unreachable URL).

## Honest limitations

What Plan 2 demonstrably does, and the edges an operator should know about. This section distills the honest headlines from the live acceptance runs.

1. **`networkPolicy=limited` fails loudly.** The current stack has one egress enforcement point (squid) with no per-host allowlist. Rather than silently widen egress, any `networkPolicy` other than `"full"` throws at configuration time:

   > `self-host v1 supports networkPolicy=full only`
   >
   > (`apps/api/src/platform/selfhost/sandbox/handle.ts:595`)

   Plan 2's position on egress control is therefore: "full" = squid deny-list (RFC1918, link-local, port 22, etc.) plus the host-mediated archive path; narrower policies are not implemented yet, and the fail-closed guard makes that fact loud.

2. **Self-host `full` is Cloudflare-minus-internal-escape.** The Cloudflare lane runs inside Cloudflare's network; the self-host lane runs on the operator's docker host. The gateway's published ports (API 8787, bridge 8792, squid 3128, MinIO 9000) are reachable from inside a sandbox container because that is the control-plane requirement — the driver dials `controlOrigin` to talk to the workerd API, and the host-mediated backup path dials the bridge to transfer bytes. This is **not** a bypass of egress control; it is the documented shape of the control plane. The lateral-isolation property (sandbox A cannot reach sandbox B) is enforced by per-session L2 bridges with ICC off, independent of the `internal` flag (R-P2-39).
3. **Resource quotas are `df`-style guards, not walls.** The Task-9 quota guard (`df -k` parse of the in-container filesystem, trip-wire at configured threshold) is an occupancy monitor that fails loud and rolls back the offending mount. It is not a hard cgroup limit; docker's `instanceType.memoryMiB` / `cpus` / `pidsLimit` are the enforcement boundary. Quota exceeded = explicit error + rollback, not silent acceptance.
4. **`getSession` is a process-local mirror.** The sandbox handle's session view is an in-memory mirror populated when the handle is constructed. Across a launcher restart, or on a different workerd replica, the mirror is empty; `attachOrAdoptSandboxSession` (R-P2-50) rebuilds it by asking the daemon — `attach` on an existing session id (409 → adopt) or `create` a fresh one. The mirror is never the source of truth for _what exists on the engine_; it is the source of truth for _what this handle has already validated_. Consequence: the very first post-kill continuation can fail fast-explicit (`runtime.provision_failed`, ≈ 654 ms in Task-15 leg A) while the engine's GC runs; the next continuation is green.
5. **Mac / exec-proxy evidence is §7.3-preliminary.** Every live leg in the Plan-2 acceptance run was run on the Intel-macOS PoC host with `transport=exec-proxy`. Spec §7.3 marks this as PRELIMINARY for the P3 runsc decision and for any direct-transport timing claim. Linux re-verification of the direct-transport legs, the squid-pinned CapDrop shape, and the 16 MiB spool variant was carried out in Plan 3 — procedures and conclusions in `docs/selfhost/linux-verification.md`.
6. **Egress 520 vs SDK canonical events — two gaps, same business-visible semantics.** The Cloudflare SDK surfaces an egress error as a canonical `runtime.sandbox.egress.http_error` event in some paths. The self-host delegate does not produce SDK canonical events — it has its own event names. Under squid, an egress failure surfaces as a 403 to the in-container request (or a non-zero exit on exec); the business-visible error semantics are equivalent ("the turn failed with an egress-class error and the user sees a retry"), and the event-name contract is preserved for the events the SDK _does_ emit on this path. The two gaps: (a) no `runtime.sandbox.egress.http_error` from the self-host delegate; (b) no proxy-error event on exec failures. Both are recorded as known spec deviations (plan §1516 item 3) and accepted at "business-visible equivalent + event names do not regress" as the bar.
7. **In-flight driver turns do NOT resume same-runId across a launcher restart (DEVIATION `D-T6-RESUME` — referenced by `docker/README.md` Known limits).** Task 15 chaos leg B tried this twice and both times the in-flight turn ended as `run.failed` with `errorCode=runtime.inactive` (the maintenance lease-sweeper tripped after ≈ 122 s) — the driver never re-claimed `/api/driver/socket` after workerd came back up. Spec §2.4 promises container/checkpoint survival + continuation retry (attach-or-adopt, which leg A proved live), but **not** in-flight turn resumption. The v1 contract is: the turn fails explicitly with an observable error code, the user retries, and the retry attaches-or-adopts onto the surviving container with its checkpoint. Driver-socket reconnect is a Plan-3 item.
8. **Squid image pin: R-P2-43 closed in Plan-3.** `ubuntu/squid:6-24.04_beta` was a known-bad default — the tag never existed in any registry. Plan-3 replaced it with the digest-pinned `ubuntu/squid@sha256:6a097f68bae708cedbabd6188d68c7e2e7a38cedd05a176e1cc0ba29e3bbe029` (same digest the compose/entrypoint lanes use). Fresh installs now get a working egress proxy by default; override with a different digest if your registry mirror requires it.
9. **`DOCKER-USER` iptables rule is a Linux-runbook item, not in Plan-2 code.** The PoC Mac showed that a sandbox container can reach the bridge's `:8792 /health` via `host.docker.internal` even though the bridge binds `127.0.0.1` — Docker Desktop's host.docker.internal forwarder proxies to host loopback services, voiding the bind-address defense (R-P2-46). Real enforcement of "sandbox cannot reach host loopback" is a `DOCKER-USER` default-deny rule on Linux; that is documented in the Plan-3 Linux re-verify procedure, not enforced in Plan-2 code.
10. **`api /health` is the wrong path.** The workerd health route is `/api/health` (answers `{"name":"mosoo","ok":true}`); the bare `/health` answers 404. The launcher's own readiness probe uses the correct path; operators curling the host should too.
11. **Bun 1.3.9 vs `engines: >=1.4.0-canary.1`.** Both the Windows controller and the Mac PoC run 1.3.9, and the full Plan-2 suite is green there. 1.3.9 enforces neither hook nor per-test timeouts, so live runs on that version need an external watchdog (the Plan-2 controller used 900–1200 s `kill` watchdogs). The engines floor tension is recorded, not resolved — the docs should be read with "live runs were exercised on 1.3.9 under external watchdog" in mind.
12. **Single honest T7 column — no CF same-host baseline.** The Plan-2 timing table in the evidence doc has one column (self-host Mac measurements). A `≤1.5×CF` comparison would be fabricated — no same-host Cloudflare baseline exists for this workload in this project. The 1.5× bar is deferred to the Linux production re-verify (Plan 3).
