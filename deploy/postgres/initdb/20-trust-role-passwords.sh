#!/usr/bin/env bash
# Runs once, on an empty data directory, after 10-trust-roles.sql (mounted from
# deploy/postgres/trust-roles.sql by deploy/compose.yaml). Passwords come from the
# container environment and are passed as psql variables: never in a command
# line, never in a log.
set -euo pipefail
: "${TRUST_DB_OWNER_PASSWORD:?set TRUST_DB_OWNER_PASSWORD}"
: "${TRUST_DB_APP_PASSWORD:?set TRUST_DB_APP_PASSWORD}"
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -v owner_password="$TRUST_DB_OWNER_PASSWORD" -v app_password="$TRUST_DB_APP_PASSWORD" <<'EOSQL'
ALTER ROLE wasla_trust_owner LOGIN PASSWORD :'owner_password';
ALTER ROLE wasla_trust_app LOGIN PASSWORD :'app_password';
EOSQL
