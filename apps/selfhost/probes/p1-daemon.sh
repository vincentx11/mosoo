#!/usr/bin/env bash
# P1: is the in-image CF sandbox daemon reachable over the sandbox network?
# Run on the PoC host (docker context = Docker Desktop VM). Everything lands under
# /Users/vbot/workspace/mosoo-poc — user rule; do not write elsewhere.
set -euo pipefail

POC=/Users/vbot/workspace/mosoo-poc
IMAGE="docker.io/cloudflare/sandbox:0.12.9@sha256:4a56a37a3cfd9b38d65bb4b5d0b341e6490a3a4c0226274ae4c1cca4948e85fe"

mkdir -p "$POC"

docker network create mosoo-p1 2>/dev/null || true

# The image ENTRYPOINT IS the daemon; do not override CMD — it must stay foregrounded.
docker run -d --rm --name mosoo-p1-target --network mosoo-p1 "$IMAGE"

# Give the daemon a moment to bind :3000.
sleep 2

# Local probe (image's own curl, via docker exec): /api/ping then /api/version.
docker exec mosoo-p1-target sh -lc \
  'curl -sf http://127.0.0.1:3000/api/ping && curl -sf http://127.0.0.1:3000/api/version' \
  | tee "$POC/p1-local.json"

# Peer probe over the user network.
# NOTE (R13-a deviation): brief pinned curlimages/curl:8.10.1; that image is not present
# on the PoC host. Substitute the already-pulled sandbox image and run curl via sh -c.
docker run --rm --network mosoo-p1 --entrypoint sh cloudflare/sandbox:0.12.9 \
  -c 'curl -sf http://mosoo-p1-target:3000/api/ping' \
  | tee "$POC/p1-peer.json"

# End-of-run cleanup (idempotent; network is left intact for re-runs).
docker stop mosoo-p1-target
docker rm -f mosoo-p1-target 2>/dev/null || true
