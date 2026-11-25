#!/usr/bin/env bash
# Runs the noisy-neighbour load test against the local Compose stack: tenant B alone (baseline),
# then tenant B while tenant A uploads a burst of large files (contention).
# Needs Docker and a .env with WEBHOOK_SECRET_KEY. Results: load/reports/noisy-neighbour-*.json
set -euo pipefail
cd "$(dirname "$0")/.."

K6_IMAGE=grafana/k6:1.4.0
# Its own Compose project and volumes: the load data never lands in the dev database.
compose() { docker compose -p recon-load "$@"; }
trap '[ "${KEEP:-0}" = 1 ] || compose down -v >/dev/null 2>&1' EXIT
compose up -d --build --wait api worker
network=$(docker inspect "$(compose ps -q api)" -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}{{end}}')

tenant() { compose exec -T worker node dist/cli/create-tenant.js "$1" PKR | sed -E 's/.*"apiKey":"([^"]+)".*/\1/'; }
KEY_A=$(tenant "Load A (noisy)")
KEY_B=$(tenant "Load B (quiet)")

mkdir -p load/reports
# Git Bash on Windows rewrites /container/paths; stop it, and mount by the Windows path there.
export MSYS_NO_PATHCONV=1
here=$(pwd -W 2>/dev/null || pwd)
for mode in baseline contention; do
  echo "== $mode"
  docker run --rm --network "$network" -v "$here/load:/load" \
    -e MODE="$mode" -e KEY_A="$KEY_A" -e KEY_B="$KEY_B" -e RUN_ID="$(date +%s)" \
    -e A_FILES="${A_FILES:-12}" -e A_ROWS="${A_ROWS:-10000}" -e DURATION="${DURATION:-90s}" \
    "$K6_IMAGE" run --quiet /load/noisy-neighbour.js
  # Let the queue drain before the next mode.
  sleep "${SETTLE_SECONDS:-30}"
done
