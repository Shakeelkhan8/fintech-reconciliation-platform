#!/usr/bin/env bash
# Runs the production stack locally (DOMAIN=localhost, Caddy's local CA) in a throwaway Compose
# project and checks what a deploy depends on: only 80/443 published, HTTPS through Caddy, an
# upload parsed, a backup written, and that backup restored into a fresh database. Removes
# everything afterwards (KEEP=1 to keep it).
set -euo pipefail
cd "$(dirname "$0")/.."
export MSYS_NO_PATHCONV=1 # Git Bash on Windows: leave container paths alone

env_file=deploy/.env.smoke # relative: Docker on Windows can't open Git Bash's /tmp
cat >"$env_file" <<EOF
DOMAIN=localhost
POSTGRES_PASSWORD=$(openssl rand -hex 24)
RECON_API_PASSWORD=$(openssl rand -hex 24)
WEBHOOK_SECRET_KEY=$(openssl rand -base64 32)
EOF
compose() { docker compose -p recon-prodtest -f docker-compose.yml -f deploy/compose.prod.yml --env-file "$env_file" "$@"; }
cleanup() {
  local status=$?
  if [ "$status" != 0 ]; then
    echo "--- logs (failed with $status)" >&2
    compose logs --no-color --tail 40 migrate postgres >&2 || true
  fi
  [ "${KEEP:-0}" = 1 ] || compose down -v >/dev/null 2>&1
  rm -f "$env_file"
}
trap cleanup EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }

compose up -d --build --wait
echo "== stack up"

published=$(compose ps --format '{{.Service}} {{.Ports}}' | { grep -E -- '->' || true; } | awk '{print $1}' | sort -u | tr '\n' ' ')
[ "$published" = "caddy " ] || fail "published services: '$published' (only caddy expected)"
for port in 3000 5432 6379; do
  if (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; then fail "port $port is reachable from the host"; fi
done
echo "ok: only caddy is published (80/443); 3000, 5432, 6379 closed"

for _ in $(seq 1 30); do curl -ksf https://localhost/health/ready >/dev/null && break; sleep 1; done
curl -ksf https://localhost/health/ready >/dev/null || fail "https://localhost/health/ready"
[ "$(curl -s -o /dev/null -w '%{http_code}' http://localhost/health/ready)" = 308 ] || fail "http is not redirected to https"
echo "ok: HTTPS through Caddy, HTTP redirects"

key=$(compose exec -T worker node dist/cli/create-tenant.js "Smoke" PKR | sed -E 's/.*"apiKey":"([^"]+)".*/\1/')
csv=deploy/.smoke.csv
printf 'Courier A\nMerchant: Smoke\nCPR No,Tracking No,Order Ref,COD Amount,Delivery Charges,GST,Net Payable,Delivered On,Remitted On\nC1,T1,ORD-1,100,10,0,90,01/11/2026,02/11/2026\nC1,T2,ORD-2,"1,200.00",100,0,"1,100.00",01/11/2026,02/11/2026\n' >"$csv"
id=$(curl -ksf -H "Authorization: Bearer $key" -F source=courier_a -F "file=@$csv;filename=s.csv" https://localhost/v1/ingestions | sed -E 's/.*"id":"([^"]+)".*/\1/')
rm -f "$csv"
for _ in $(seq 1 30); do
  status=$(curl -ksf -H "Authorization: Bearer $key" "https://localhost/v1/ingestions/$id" | sed -E 's/.*"status":"([^"]+)".*/\1/')
  [ "$status" = parsed ] && break
  sleep 1
done
[ "$status" = parsed ] || fail "upload status $status"
echo "ok: upload parsed over HTTPS"

# The backup container dumps at start; take a fresh one now that there is data.
compose exec -T backup sh -c 'pg_dump --format=custom --file=/backups/smoke.dump'
compose exec -T backup sh -c 'test -s /backups/smoke.dump && ls /backups/recon-*.dump >/dev/null' || fail "no backup files"
echo "ok: backups written"

count() { compose exec -T postgres psql -U recon -d "$1" -tAc "select (select count(*) from tenants), (select count(*) from external_transactions), (select count(*) from ledger_entries)"; }
compose exec -T postgres createdb -U recon restore_check
compose exec -T backup sh -c 'pg_restore --no-owner -d restore_check /backups/smoke.dump'
[ "$(count recon)" = "$(count restore_check)" ] || fail "restored counts $(count restore_check) != $(count recon)"
echo "ok: backup restores with the same counts ($(count recon | tr '|' ' '))"
echo "SMOKE TEST PASSED"
