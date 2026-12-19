#!/usr/bin/env bash
# Local proof for deploy/compose.yaml: build, roles, migrate as owner, API as the
# runtime role, health, restart, database restart, and the runtime role's limits.
# Throwaway secrets, throwaway volume; nothing leaves this machine.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ENVF="$(mktemp)"; trap 'docker compose -f "$HERE/compose.yaml" ${TRUST_SMOKE_OVERRIDE:+-f "$TRUST_SMOKE_OVERRIDE"} --env-file "$ENVF" -p trust-smoke down -v >/dev/null 2>&1 || true; rm -f "$ENVF"' EXIT
for k in TRUST_DB_PASSWORD TRUST_DB_OWNER_PASSWORD TRUST_DB_APP_PASSWORD CORE_EVENT_SIGNING_SECRET WASLA_QR_SECRET; do
  printf '%s=%s\n' "$k" "$(openssl rand -hex 32)" >>"$ENVF"
done
printf 'TRUST_LOOPBACK_PORT=%s\n' "${TRUST_LOOPBACK_PORT:-18090}" >>"$ENVF"
# TRUST_SMOKE_OVERRIDE: an extra compose file for hosts whose container network
# cannot be used as is (for example a sandbox without container DNS). CI runs
# without one, i.e. exactly deploy/compose.yaml.
dc() { docker compose -f "$HERE/compose.yaml" ${TRUST_SMOKE_OVERRIDE:+-f "$TRUST_SMOKE_OVERRIDE"} --env-file "$ENVF" -p trust-smoke "$@"; }
psql_su() { dc exec -T postgres psql -v ON_ERROR_STOP=1 -U wasla_trust -d wasla_trust -tAc "$1"; }
fail() { echo "FAIL: $*" >&2; dc logs --no-color --tail 50 >&2 || true; exit 1; }
PORT="${TRUST_LOOPBACK_PORT:-18090}"
wait_health() { for _ in $(seq 1 60); do curl -fsS "http://127.0.0.1:$PORT/health" >/dev/null 2>&1 && return 0; sleep 1; done; fail "health on :$PORT"; }

# Built outside compose so a host without a default bridge can still build
# (BUILD_NETWORK=host); the stack itself runs on its own compose network.
[ -n "${TRUST_SMOKE_PREBUILT:-}" ] || docker build -q --network "${BUILD_NETWORK:-default}" -t "${TRUST_IMAGE:-wasla-trust:local}" "$HERE/.." >/dev/null || fail "image build"
dc up -d --no-build --wait api || fail "stack did not become healthy"
wait_health; echo "ok   API healthy on 127.0.0.1:$PORT"

[ "$(dc ps -a --format '{{.Service}} {{.ExitCode}}' | awk '$1=="migrate"{print $2}')" = 0 ] || fail "migrate did not exit 0"
applied="$(psql_su 'select count(*) from trust_schema_migrations')"
expected="$(ls "$HERE/../migrations"/*.sql | wc -l | tr -d ' ')"
[ "$applied" = "$expected" ] || fail "migrations applied: $applied, files in migrations/: $expected"
echo "ok   migrations applied: $applied of $expected"

# Native mode serves the account page (web/account); a 404 here means the image
# lacks web/. The dev page must not be in the image.
page="$(curl -fsS "http://127.0.0.1:$PORT/")" || fail "account page GET / not served"
case "$page" in *account.js*) ;; *) fail "GET / is not the account page" ;; esac
curl -fsS -o /dev/null "http://127.0.0.1:$PORT/account.js" || fail "account.js not served"
curl -fsS -o /dev/null "http://127.0.0.1:$PORT/app.css" || fail "app.css not served"
if dc exec -T api test -e web/index.html; then fail "dev page web/index.html is in the image"; fi
echo "ok   native account page served; dev page absent from the image"

[ "$(psql_su "select count(*) from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind in ('r','p') and pg_get_userbyid(c.relowner)<>'wasla_trust_owner'")" = 0 ] || fail "a table not owned by wasla_trust_owner"
echo "ok   every table owned by wasla_trust_owner"

roles="$(psql_su "select string_agg(rolname||':'||rolsuper::text||':'||rolbypassrls::text,',' order by rolname) from pg_roles where rolname like 'wasla_trust_%'")"
[ "$roles" = "wasla_trust_app:false:false,wasla_trust_owner:false:false" ] || fail "role attributes: $roles"
echo "ok   neither role is superuser or BYPASSRLS"

# /health does not touch the database, so a live session may not exist yet:
# assert the user the API process is configured with, from inside it.
app="$(dc exec -T api node -e 'process.stdout.write(new URL(process.env.DATABASE_URL).username)')"
[ "$app" = wasla_trust_app ] || fail "API is configured as '$app'"
echo "ok   API process is configured as wasla_trust_app"

app_psql() { dc exec -T -e PGPASSWORD="$(awk -F= '$1=="TRUST_DB_APP_PASSWORD"{print $2}' "$ENVF")" postgres \
  psql -h 127.0.0.1 -U wasla_trust_app -d wasla_trust -v ON_ERROR_STOP=1 -tAc "$1"; }
# Positive control first: a refusal below must be a privilege refusal, not a
# failed login.
[ "$(app_psql 'select current_user')" = wasla_trust_app ] || fail "runtime role cannot log in"
app_psql "select count(*) from trust_schema_migrations" >/dev/null || fail "runtime role cannot read"
for q in "create table smoke_t(x int)" "truncate trust_schema_migrations" "insert into trust_schema_migrations values ('9999','x','x')"; do
  if out="$(app_psql "$q" 2>&1)"; then fail "runtime role was allowed: $q"; fi
  case "$out" in *"permission denied"*|*"must be owner"*) ;; *) fail "unexpected error for '$q': $out" ;; esac
done
echo "ok   runtime role refused: CREATE, TRUNCATE, writing the migration ledger"

dc restart api >/dev/null; wait_health; echo "ok   API restart"
# restart: unless-stopped would hide a crash, so "survived" means the API
# container was not restarted while the database was.
restarts() { docker inspect -f '{{.RestartCount}}' "$(dc ps -q api)"; }
before="$(restarts)"
dc restart postgres >/dev/null; sleep 3; wait_health
curl -fsS "http://127.0.0.1:$PORT/health" >/dev/null || fail "API not healthy after database restart"
[ "$(restarts)" = "$before" ] || fail "API process crashed on database restart (restart count $before -> $(restarts))"
echo "ok   database restart survived without an API restart"

set +e; dc --profile relay run --rm --no-deps relay >/dev/null 2>&1; rc=$?; set -e
[ "$rc" = 2 ] || fail "relay without CORE URL/token: exit $rc, expected 2 (configuration refused)"
echo "ok   relay refuses to start without its owner inputs"
echo "PASS trust compose smoke"
