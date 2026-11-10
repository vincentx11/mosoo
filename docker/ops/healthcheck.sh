#!/bin/sh
# Host-side operator healthcheck for mosoo self-host deployment.
# Runs 5 inspection legs: container status, container health details, queue depth,
# disk usage, and aggregates exit code (0=healthy, 1=degraded, 2=failed).
# Cron example: */5 * * * * /path/to/docker/ops/healthcheck.sh >> /var/log/mosoo-health.log 2>&1
# For cron use, set MOSOO_STATE_DIR (absolute host state dir) in the crontab environment.

exit_code=0
MOSOO_COMPOSE_DIR="${MOSOO_COMPOSE_DIR:-$(cd "$(dirname "$0")/.." && pwd)}"

# Leg 1: Container status
leg1_output=$(docker inspect mosoo-server --format '{{.State.Status}} {{.State.Health.Status}}' 2>&1)
leg1_rc=$?
if [ $leg1_rc -ne 0 ]; then
  echo "FAIL leg1-container-status: docker inspect failed ($leg1_output)"
  [ $exit_code -lt 2 ] && exit_code=2
else
  status=$(echo "$leg1_output" | awk '{print $1}')
  health=$(echo "$leg1_output" | awk '{print $2}')
  if [ "$status" != "running" ]; then
    echo "FAIL leg1-container-status: status=$status (expected running)"
    [ $exit_code -lt 2 ] && exit_code=2
  elif [ "$health" = "unhealthy" ]; then
    echo "FAIL leg1-container-status: health=$health"
    [ $exit_code -lt 2 ] && exit_code=2
  elif [ "$health" = "starting" ]; then
    echo "WARN leg1-container-status: health=$health"
    [ $exit_code -lt 1 ] && exit_code=1
  else
    echo "OK leg1-container-status: status=$status health=$health"
  fi
fi

# Leg 2: Container health details (last output from Health)
leg2_output=$(docker inspect mosoo-server --format '{{json .State.Health}}' 2>&1)
leg2_rc=$?
if [ $leg2_rc -ne 0 ]; then
  echo "FAIL leg2-container-health: docker inspect failed ($leg2_output)"
  [ $exit_code -lt 2 ] && exit_code=2
else
  # Health values with escaped quotes would truncate; our health lines never contain quotes.
  last_output=$(echo "$leg2_output" | grep -o '"Output":"[^"]*"' | tail -n 1 | sed 's/^"Output":"//; s/"$//')
  if [ -z "$last_output" ]; then
    echo "WARN leg2-container-health: no recent health output"
    [ $exit_code -lt 1 ] && exit_code=1
  else
    echo "OK leg2-container-health: $last_output"
  fi
fi

# Leg 3: Queue depth
leg3_output=$(cd "$MOSOO_COMPOSE_DIR" && docker compose exec -T mosoo bun /opt/mosoo/apps/selfhost/bin/admin.ts queue-status --config /var/lib/mosoo/deploy/selfhost.config.json 2>&1)
leg3_rc=$?
if [ $leg3_rc -ne 0 ]; then
  echo "FAIL leg3-queue-depth: admin.ts queue-status failed (rc=$leg3_rc, $leg3_output)"
  [ $exit_code -lt 2 ] && exit_code=2
else
  echo "OK leg3-queue-depth: $leg3_output"
fi

# Leg 4: Disk usage
state_dir="${MOSOO_STATE_DIR:-./state}"
leg4_output=$(df -h "$state_dir" 2>&1)
leg4_rc=$?
if [ $leg4_rc -ne 0 ]; then
  echo "FAIL leg4-disk: df failed ($leg4_output)"
  [ $exit_code -lt 2 ] && exit_code=2
else
  # Extract Use% column (5th column in df -h output), skip header
  use_pct=$(echo "$leg4_output" | awk 'NR==2 {print $5}' | tr -d '%')
  if [ -z "$use_pct" ] || ! echo "$use_pct" | grep -qE '^[0-9]+$'; then
    echo "WARN leg4-disk: could not parse disk usage"
    [ $exit_code -lt 1 ] && exit_code=1
  else
    use_pct=$(echo "$use_pct" | sed 's/^0*//')
    [ -z "$use_pct" ] && use_pct=0
    free_pct=$((100 - use_pct))
    if [ "$free_pct" -lt 10 ]; then
      echo "WARN leg4-disk: $free_pct% free on $state_dir (used $use_pct%)"
      [ $exit_code -lt 1 ] && exit_code=1
    else
      echo "OK leg4-disk: $free_pct% free on $state_dir (used $use_pct%)"
    fi
  fi
fi

# Leg 5: Exit code aggregation (already tracked in exit_code)
exit $exit_code
