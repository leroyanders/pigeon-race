#!/usr/bin/env bash
# End-to-end check on a clean machine with Docker:
#  1. build and start the stack,
#  2. run the simulator in check mode: it sends faulty event streams and compares the app's
#     results with its own ground truth,
#  3. restart the stack (down/up, volume kept) and verify the results survived.
set -euo pipefail
cd "$(dirname "$0")/.."

SEED="${E2E_SEED:-7}"
RACES="${E2E_RACES:-5}"
export APP_PORT="${APP_PORT:-8080}"
APP="http://localhost:${APP_PORT}"

step() { printf '\n== %s\n' "$*"; }

wait_health() {
  for _ in $(seq 1 90); do
    curl -fsS "$APP/health" >/dev/null 2>&1 && return 0
    sleep 1
  done
  echo "app did not become healthy" >&2
  docker compose logs app | tail -50 >&2
  return 1
}

step "build and start"
docker compose up -d --build
wait_health

step "simulator check: seed=$SEED races=$RACES"
docker compose run --rm --no-deps \
  -e SIM_SEED="$SEED" -e SIM_RACES="$RACES" -e SIM_PACE_MS=0 -e SIM_RACE_GAP_MS=0 \
  simulator node dist/simulator/main.js --check

step "replay the same events (retries must be no-ops)"
docker compose run --rm --no-deps \
  -e SIM_SEED="$SEED" -e SIM_RACES="$RACES" -e SIM_PACE_MS=0 -e SIM_RACE_GAP_MS=0 \
  simulator node dist/simulator/main.js --check

before="$(curl -fsS "$APP/races/sim-$SEED-0/results")"

step "restart: docker compose down && up (volume kept)"
docker compose down
docker compose up -d
wait_health

after="$(curl -fsS "$APP/races/sim-$SEED-0/results")"
if [[ "$before" != "$after" || "$before" == "[]" ]]; then
  echo "persistence check FAILED" >&2
  echo "before: $before" >&2
  echo "after:  $after" >&2
  exit 1
fi
echo "results survived restart: $after"

step "E2E OK"
