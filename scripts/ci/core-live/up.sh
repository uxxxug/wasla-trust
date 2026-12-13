#!/usr/bin/env bash
# scripts/ci/core-live/up.sh — a real WASLA CORE API on loopback for Trust's
# bearer-verification suite (tests/core-live/real-core.test.ts).
#
# Brings up, with throw-away credentials minted here and nowhere else:
#   1. CORE's own PostgreSQL database (`trust_core_live`, or $CORE_LIVE_DB_PREFIX) migrated by CORE's runner;
#   2. an organization, one operator credential (`platform_admin`, holds
#      `session.issue`) and one `service` credential, minted by CORE's own
#      bootstrap commands — no token exists before this script runs;
#   3. CORE's API (`node dist/server.js`, NODE_ENV=production so CORE refuses
#      its in-memory backend);
#   4. (TR-7) Trust's own database (`trust_core_live_trust`, Trust's migrations),
#      a throw-away self-signed TLS certificate for 127.0.0.1, a random
#      subscription signing secret, CORE's subscription of
#      `https://127.0.0.1:$TRUST_RECEIVER_PORT/v1/events/core` to
#      `core.identity.verified` (registered through CORE's own API), and CORE's
#      relay (`node dist/relay.js`) trusting that certificate through
#      NODE_EXTRA_CA_CERTS — CORE's https-only rule is kept, not bypassed.
#      tests/core-live/identity-events.test.ts listens on that port.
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
# Database names. Overridable so a shared PostgreSQL (a developer box running
# several suites) never has one run drop another's databases; CI keeps the default.
DB_PREFIX="${CORE_LIVE_DB_PREFIX:-trust_core_live}"
case "$DB_PREFIX" in
  *[!a-z0-9_]*|"") echo "core-live: CORE_LIVE_DB_PREFIX must match [a-z0-9_]+" >&2; exit 2 ;;
esac
CORE_DB_NAME="$DB_PREFIX"
TRUST_DB_NAME="${DB_PREFIX}_trust"
mkdir -p "$WORK/logs"

host="$(printf '%s' "$PG_ADMIN_URL" | sed -E 's#^[a-z]+://([^@]*@)?([^:/]+).*#\2#')"
case "$host" in
  127.0.0.1|localhost) ;;
  *) echo "core-live: refusing non-loopback database host '$host'" >&2; exit 2 ;;
esac

log() { printf 'core-live: %s\n' "$*"; }
psql_admin() { PGOPTIONS="-c client_min_messages=warning" psql "$PG_ADMIN_URL/postgres" -v ON_ERROR_STOP=1 -qAtc "$1"; }

psql_admin "DROP DATABASE IF EXISTS $CORE_DB_NAME WITH (FORCE)"
psql_admin "CREATE DATABASE $CORE_DB_NAME"
CORE_DB="$PG_ADMIN_URL/$CORE_DB_NAME"

log "CORE migrations ($(git -C "$CORE_DIR" rev-parse HEAD))"
( cd "$CORE_DIR" && DATABASE_URL="$CORE_DB" node scripts/db-migrate.mjs up ) >"$WORK/logs/core-migrate.log"
tail -n 1 "$WORK/logs/core-migrate.log"

json_field() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const v=JSON.parse(s)[process.argv[1]];if(v===undefined){process.exit(3)}process.stdout.write(String(v))})' "$1"; }

ORG="$(cd "$CORE_DIR" && DATABASE_URL="$CORE_DB" node dist/platform/bootstrap/organization-main.js --key trust-core-live --name "Trust Core Live" --country SA | json_field organization_id)"
credential() {
  ( cd "$CORE_DIR" && DATABASE_URL="$CORE_DB" node dist/platform/bootstrap/main.js --service-name "$1" --organization "$ORG" --roles "$2" ) | json_field access_token
}
OPERATOR_TOKEN="$(credential trust-core-live-operator platform_admin)"
SERVICE_TOKEN="$(credential wasla-trust service)"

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

# ── TR-7: CORE delivers core.identity.verified to Trust over https ─────────────
RECEIVER_PORT="${TRUST_RECEIVER_PORT:-18443}"
psql_admin "DROP DATABASE IF EXISTS $TRUST_DB_NAME WITH (FORCE)"
psql_admin "CREATE DATABASE $TRUST_DB_NAME"
TRUST_DB="$PG_ADMIN_URL/$TRUST_DB_NAME"
( cd "$ROOT" && DATABASE_URL="$TRUST_DB" node scripts/db-migrate.mjs up ) >"$WORK/logs/trust-migrate.log"
tail -n 1 "$WORK/logs/trust-migrate.log"

TLS_DIR="$WORK/tls"
mkdir -p "$TLS_DIR"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj "/CN=127.0.0.1" \
  -addext "subjectAltName=IP:127.0.0.1" -addext "basicConstraints=critical,CA:TRUE" \
  -keyout "$TLS_DIR/key.pem" -out "$TLS_DIR/cert.pem" 2>/dev/null
chmod 600 "$TLS_DIR/key.pem"
EVENT_SECRET="$(openssl rand -hex 32)"

sub_body="$(node -e 'process.stdout.write(JSON.stringify({subscriber:"wasla-trust",event_type:"core.identity.verified",endpoint_url:process.argv[1],signing_secret:process.argv[2]}))' \
  "https://127.0.0.1:$RECEIVER_PORT/v1/events/core" "$EVENT_SECRET")"
sub_status="$(curl -sS -o "$WORK/logs/subscription.json" -w '%{http_code}' -X POST "http://127.0.0.1:$CORE_PORT/v1/event-subscriptions" \
  -H "authorization: Bearer $OPERATOR_TOKEN" -H "content-type: application/json" -H "x-correlation-id: trust-core-live-subscribe" \
  --data-binary @- <<<"$sub_body")"
unset sub_body
if [ "$sub_status" != "201" ]; then
  echo "core-live: CORE refused the event subscription (HTTP $sub_status)" >&2
  exit 1
fi
SUBSCRIPTION_ID="$(json_field subscription_id <"$WORK/logs/subscription.json")"

( env -C "$CORE_DIR" NODE_ENV=production DATABASE_URL="$CORE_DB" NODE_EXTRA_CA_CERTS="$TLS_DIR/cert.pem" \
    OUTBOX_RELAY_INTERVAL_MS=200 EVENT_DELIVERY_INTERVAL_MS=200 INBOUND_DISPATCH_INTERVAL_MS=1000 NOTIFICATION_DISPATCH_INTERVAL_MS=1000 \
    node dist/relay.js >"$WORK/logs/core-relay.log" 2>&1 & echo $! >"$WORK/core-relay.pid" )
for _ in $(seq 1 40); do
  if grep -q '"relay started"' "$WORK/logs/core-relay.log" 2>/dev/null; then relay=1; break; fi
  sleep 0.25
done
if [ -z "${relay:-}" ]; then
  echo "core-live: CORE relay did not start" >&2
  tail -n 50 "$WORK/logs/core-relay.log" >&2 || true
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
  echo "CORE_LIVE_DIR=$CORE_DIR"
  echo "CORE_LIVE_ORGANIZATION_ID=$ORG"
  echo "CORE_LIVE_TRUST_DATABASE_URL=$TRUST_DB"
  echo "CORE_LIVE_EVENT_SECRET=$EVENT_SECRET"
  echo "CORE_LIVE_SUBSCRIPTION_ID=$SUBSCRIPTION_ID"
  echo "CORE_LIVE_RECEIVER_PORT=$RECEIVER_PORT"
  echo "CORE_LIVE_TLS_KEY=$TLS_DIR/key.pem"
  echo "CORE_LIVE_TLS_CERT=$TLS_DIR/cert.pem"
} >"$ENV_FILE"
chmod 600 "$ENV_FILE"

if [ -n "${GITHUB_ENV:-}" ]; then
  for v in "$OPERATOR_TOKEN" "$SERVICE_TOKEN" "$EVENT_SECRET"; do echo "::add-mask::$v"; done
  cat "$ENV_FILE" >>"$GITHUB_ENV"
fi
log "ready · CORE $(git -C "$CORE_DIR" rev-parse --short HEAD) on :$CORE_PORT · relay delivering core.identity.verified to https://127.0.0.1:$RECEIVER_PORT · env in $ENV_FILE"
