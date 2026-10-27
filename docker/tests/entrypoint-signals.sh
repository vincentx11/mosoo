#!/bin/sh
# Plan-3 runbook leg: SIGTERM must reach the launcher (PID 1 via `exec`) and
# drain within stop_grace_period (30s) without a force-kill.
# Run on the deployment host: docker compose up -d mosoo && sh docker/tests/entrypoint-signals.sh
set -eu
t0=$(date +%s)
docker stop -t 35 mosoo-server
t1=$(date +%s)
code=$(docker inspect mosoo-server --format '{{.State.ExitCode}}')
oom=$(docker inspect mosoo-server --format '{{.State.OOMKilled}}')
echo "exit=$code stopped_in=$((t1 - t0))s oom=$oom"
[ "$code" = "0" ] || { echo "FAIL: expected graceful exit 0, got $code"; exit 1; }
[ "$oom" = "false" ] || { echo "FAIL: OOMKilled"; exit 1; }
echo "entrypoint-signals: PASS"
