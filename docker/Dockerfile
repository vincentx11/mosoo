# syntax=docker/dockerfile:1.9

# mosoo self-host server image
# Build stage: oven/bun:1.3.9 (verified in controller addendum)
# Final stage: debian:12-slim (verified in controller addendum)

# ---- Build stage ----------------------------------------------------------
FROM oven/bun:1.3.9 AS build

# Wrangler emits telemetry + color; both are noise in a build log.
ENV CI=1 \
    WRANGLER_SEND_METRICS=false \
    NODE_ENV=production

WORKDIR /src

# vp (Vite+) hard-fails without system trust roots: its Rust HTTP client
# panics with "No CA certificates were loaded from the system" on the slim
# oven/bun base. Install before the first vp/bun invocation. (Found on the
# first real build, 2026-10-21.)
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# Copy manifests first so dependency layers cache separately from sources.
COPY bun.lock package.json ./
COPY apps/api/package.json              apps/api/package.json
COPY apps/web/package.json              apps/web/package.json
COPY apps/selfhost/package.json         apps/selfhost/package.json
COPY apps/driver/package.json           apps/driver/package.json
COPY pkgs/ag-ui-session/package.json      pkgs/ag-ui-session/package.json
COPY pkgs/agent-package/package.json      pkgs/agent-package/package.json
COPY pkgs/contracts/package.json          pkgs/contracts/package.json
COPY pkgs/db/package.json                 pkgs/db/package.json
COPY pkgs/development-auth/package.json   pkgs/development-auth/package.json
COPY pkgs/effects/package.json            pkgs/effects/package.json
COPY pkgs/id/package.json                 pkgs/id/package.json
COPY pkgs/observability/package.json      pkgs/observability/package.json
COPY pkgs/runtime-catalog/package.json    pkgs/runtime-catalog/package.json
COPY pkgs/runtime-events/package.json     pkgs/runtime-events/package.json
COPY pkgs/session-policy/package.json     pkgs/session-policy/package.json
COPY pkgs/skill-package/package.json      pkgs/skill-package/package.json
COPY e2e/package.json                     e2e/package.json

# Workspace install (frozen). This materialises @cloudflare/workerd-linux-64
# under node_modules — required by workerd-binary.ts at launcher runtime.
RUN bun install --frozen-lockfile

# Build the agent-driver artifact (apps/driver/dist/driver.mjs) — this is a
# COPY prerequisite for the driver Containerfile.
COPY apps/driver        apps/driver
RUN bun run --filter @mosoo/agent-driver build

# Copy the rest of the repo tree needed to build the API bundle.
COPY config             config
COPY scripts            scripts
COPY vite.config.ts     vite.config.ts
COPY apps/api           apps/api
COPY apps/selfhost      apps/selfhost
COPY pkgs               pkgs

# Build the self-host workerd bundle (selfhost:bundle recipe from justfile:179-182).
RUN mkdir -p /src/target/selfhost \
 && cd apps/api \
 && ../../node_modules/.bin/vp exec wrangler deploy --dry-run --outdir ../../target/selfhost --containers-rollout=none \
 && mv ../../target/selfhost/index.js ../../target/selfhost/bundle.js

# ---- Final stage ----------------------------------------------------------
FROM debian:12-slim AS final

# curl: healthcheck. ca-certificates: TLS to registries + MinIO/Let's Encrypt.
# iproute2: `ip route` in entrypoint for LAN IP discovery.
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      curl ca-certificates iproute2 \
 && rm -rf /var/lib/apt/lists/*

# Copy bun runtime from the build stage.
COPY --from=build /usr/local/bin/bun /usr/local/bin/bun

# Docker CLI static client from the verified docker:28.3.3-cli image — the
# entrypoint uses it to pre-pull the squid digest image (splitImageRef in
# docker-client.ts mis-splits `@sha256:` refs) and inspect images. The driver
# image is built host-side by the `driver-bootstrap` compose service (profile
# `bootstrap`), never in-container (R-P3-SOCK removed the daemon socket).
COPY --from=docker:28.3.3-cli /usr/local/bin/docker /usr/local/bin/docker

# Repo tree. We keep only what's needed at runtime to keep the image slim:
#   /opt/mosoo               → launcher + api bundle + node_modules + pkgs
#   /opt/mosoo-driver-build  → apps/driver source + built dist (driver build ctx)
WORKDIR /opt/mosoo

COPY --from=build /src/node_modules            /opt/mosoo/node_modules
COPY --from=build /src/package.json            /opt/mosoo/package.json
COPY --from=build /src/bun.lock                /opt/mosoo/bun.lock
COPY --from=build /src/config                  /opt/mosoo/config
COPY --from=build /src/vite.config.ts          /opt/mosoo/vite.config.ts
COPY --from=build /src/apps/api                /opt/mosoo/apps/api
COPY --from=build /src/apps/selfhost           /opt/mosoo/apps/selfhost
COPY --from=build /src/apps/driver             /opt/mosoo-driver-build
COPY --from=build /src/pkgs                    /opt/mosoo/pkgs
COPY --from=build /src/target/selfhost/bundle.js /opt/mosoo/target/selfhost/bundle.js
COPY --from=build /src/apps/api/wrangler.toml  /opt/mosoo/apps/api/wrangler.toml

# Entrypoint lives alongside the compose bundle.
COPY docker/entrypoint.sh /opt/mosoo/docker/entrypoint.sh
COPY docker/render-config.mjs /opt/mosoo/docker/render-config.mjs
RUN chmod +x /opt/mosoo/docker/entrypoint.sh

# /var/lib/mosoo is the runtime state dir (volume-mounted by compose).
RUN mkdir -p /var/lib/mosoo && chmod 755 /var/lib/mosoo

ENTRYPOINT ["/opt/mosoo/docker/entrypoint.sh"]
