#!/usr/bin/env bash
# scripts/ci/core-live/up.sh — a real WASLA CORE API on loopback for Trust's
# bearer-verification suite (tests/core-live/real-core.test.ts).
#
# Brings up, with throw-away credentials minted here and nowhere else:
#   1. CORE's own PostgreSQL database (`trust_core_live`) migrated by CORE's runner;
#   2. an organization, one operator credential (`platform_admin`, holds
#      `session.issue`) and one `service` credential, minted by CORE's own
#      bootstrap commands — no token exists before this script runs;
#   3. CORE's API (`node dist/server.js`, NODE_ENV=production so CORE refuses
#      its in-memory backend).
#
# Output: `$CORE_LIVE_WORK/env` (KEY=VALUE, mode 600) and, under GitHub
# Actions, the same lines appended to $GITHUB_ENV with every token masked first.
# Nothing here prints a token.
#
# Refuses any database host that is not loopback: never pointed at a shared or
# production database.
#
# Required: CORE_DIR (a built wasla-core checkout), PG_ADMIN_URL
#   (postgres://user:pass@127.0.0.1:5432 — no database part).
set -euo pipefail

: "${CORE_DIR:?CORE_DIR is required (a built wasla-core checkout)}"
: "${PG_ADMIN_URL:?PG_ADMIN_URL is required (postgres://user:pass@127.0.0.1:5432)}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
WORK="${CORE_LIVE_WORK:-$ROOT/.core-live}"
CORE_PORT="${CORE_LIVE_PORT:-18090}"
mkdir -p "$WORK/logs"

host="$(printf '%s' "$PG_ADMIN_URL" | sed -E 's#^[a-z]+://([^@]*@)?([^:/]+).*#\2#')"
case "$host" in
  127.0.0.1|localhost) ;;
  *) echo "core-live: refusing non-loopback database host '$host'" >&2; exit 2 ;;
esac

log() { printf 'core-live: %s\n' "$*"; }
psql_admin() { PGOPTIONS="-c client_min_messages=warning" psql "$PG_ADMIN_URL/postgres" -v ON_ERROR_STOP=1 -qAtc "$1"; }

psql_admin "DROP DATABASE IF EXISTS trust_core_live WITH (FORCE)"
psql_admin "CREATE DATABASE trust_core_live"
CORE_DB="$PG_ADMIN_URL/trust_core_live"

log "CORE migrations ($(git -C "$CORE_DIR" rev-parse HEAD))"
( cd "$CORE_DIR" && DATABASE_URL="$CORE_DB" node scripts/db-migrate.mjs up ) >"$WORK/logs/core-migrate.log"
tail -n 1 "$WORK/logs/core-migrate.log"

json_field() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const v=JSON.parse(s)[process.argv[1]];if(v===undefined){process.exit(3)}process.stdout.write(String(v))})' "$1"; }

ORG="$(cd "$CORE_DIR" && DATABASE_URL="$CORE_DB" node dist/platform/bootstrap/organization-main.js --key trust-core-live --name "Trust Core Live" --country SA | json_field organization_id)"
credential() {
  ( cd "$CORE_DIR" && DATABASE_URL="$CORE_DB" node dist/platform/bootstrap/main.js --service-name "$1" --organization "$ORG" --roles "$2" ) | json_field access_token
}
OPERATOR_TOKEN="$(credential trust-core-live-operator platform_admin)"
SERVICE_TOKEN="$(credential wasla-market service)"

( env -C "$CORE_DIR" NODE_ENV=production DATABASE_URL="$CORE_DB" PORT="$CORE_PORT" node dist/server.js >"$WORK/logs/core-api.log" 2>&1 & echo $! >"$WORK/core-api.pid" )
for _ in $(seq 1 120); do
  if curl -fsS -o /dev/null "http://127.0.0.1:$CORE_PORT/health" 2>/dev/null; then up=1; break; fi
  sleep 0.5
done
if [ -z "${up:-}" ]; then
  echo "core-live: CORE did not come up on :$CORE_PORT" >&2
  tail -n 50 "$WORK/logs/core-api.log" >&2 || true
  exit 1
fi

ENV_FILE="$WORK/env"
{
  echo "TRUST_REQUIRE_CORE_LIVE=1"
  echo "CORE_LIVE_URL=http://127.0.0.1:$CORE_PORT"
  echo "CORE_LIVE_DATABASE_URL=$CORE_DB"
  echo "CORE_LIVE_OPERATOR_TOKEN=$OPERATOR_TOKEN"
  echo "CORE_LIVE_SERVICE_TOKEN=$SERVICE_TOKEN"
  echo "CORE_LIVE_SHA=$(git -C "$CORE_DIR" rev-parse HEAD)"
} >"$ENV_FILE"
chmod 600 "$ENV_FILE"

if [ -n "${GITHUB_ENV:-}" ]; then
  for v in "$OPERATOR_TOKEN" "$SERVICE_TOKEN"; do echo "::add-mask::$v"; done
  cat "$ENV_FILE" >>"$GITHUB_ENV"
fi
log "ready · CORE $(git -C "$CORE_DIR" rev-parse --short HEAD) on :$CORE_PORT · env in $ENV_FILE"
