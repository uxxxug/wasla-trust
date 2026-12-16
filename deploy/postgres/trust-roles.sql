-- Trust database roles: the migration owner and the runtime role are not the
-- cluster superuser, and the runtime role owns nothing (owner directive §10–§11;
-- docs/adr/0002-runtime-role-separation.md).
--
-- Why: whoever owns a table can TRUNCATE it, DROP it and run
-- `ALTER TABLE … DISABLE TRIGGER`, and a superuser can also
-- `SET session_replication_role = replica`. Either switches off the
-- append-only triggers on trust_verification_decision, trust_verification_access,
-- trust_outbox, trust_outbox_delivery and trust_outbox_requeue. So the role the
-- HTTP server and the ops tools use must be neither owner nor superuser.
--
--   wasla_trust_owner  NOSUPERUSER, owns the database, the public schema and every
--                      Trust object. Used by `scripts/db-migrate.mjs` only. It can
--                      still disable its own triggers: that is the owner boundary
--                      PostgreSQL draws, and tests/pg/runtime-roles.test.ts asserts
--                      it so nobody reads this file as containing the owner.
--   wasla_trust_app    NOSUPERUSER, NOINHERIT, NOBYPASSRLS, owns nothing.
--                      SELECT/INSERT/UPDATE/DELETE on tables, USAGE/SELECT on
--                      sequences, CONNECT. No TRUNCATE, TRIGGER, REFERENCES, no
--                      sequence UPDATE (setval), no CREATE on the schema or the
--                      database, no TEMPORARY. Read-only on the migration ledger.
--                      Used by the HTTP server and every `dist/ops/*` tool.
--
-- Run once as a superuser, connected to the Trust database:
--   psql -v ON_ERROR_STOP=1 -d <trust database> -f deploy/postgres/trust-roles.sql
-- It is idempotent, it hands objects a superuser already owns to
-- wasla_trust_owner (a host migrated before this file), and it contains no
-- password: LOGIN and passwords are set afterwards (deploy/postgres/README.md).
-- Only the `public` schema is Trust's; nothing outside it is touched.

DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'wasla_trust_owner') THEN
    CREATE ROLE wasla_trust_owner NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'wasla_trust_app') THEN
    CREATE ROLE wasla_trust_app NOLOGIN;
  END IF;
END
$roles$;

ALTER ROLE wasla_trust_owner NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE wasla_trust_app NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;

DO $ownership$
DECLARE
  target_schema text := 'public';
  obj record;
BEGIN
  EXECUTE format('ALTER DATABASE %I OWNER TO wasla_trust_owner', current_database());
  EXECUTE format('ALTER SCHEMA %I OWNER TO wasla_trust_owner', target_schema);
  EXECUTE format('REVOKE CREATE ON SCHEMA %I FROM PUBLIC', target_schema);
  -- PUBLIC has TEMPORARY on every database by default; the runtime needs no
  -- temporary tables (rg "create temp" src is empty).
  EXECUTE format('REVOKE CREATE, TEMPORARY ON DATABASE %I FROM PUBLIC', current_database());
  EXECUTE format('REVOKE ALL ON DATABASE %I FROM wasla_trust_app', current_database());
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO wasla_trust_app', current_database());

  -- The migration ledger that scripts/db-migrate.mjs creates on first run. Made
  -- here, with the same definition, so that it is owned by wasla_trust_owner and
  -- the runtime can read but never rewrite which migrations were applied.
  EXECUTE format($ledger$create table if not exists %I.trust_schema_migrations (
    version    text primary key,
    name       text not null,
    checksum   text not null,
    applied_at timestamptz not null default now()
  )$ledger$, target_schema);

  -- A host migrated as the superuser: hand its objects to the owner.
  -- Extension members (pgcrypto) are left to the extension.
  FOR obj IN
    SELECT c.relname, c.relkind
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = target_schema
       AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
       AND pg_get_userbyid(c.relowner) <> 'wasla_trust_owner'
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e')
       -- A sequence owned by a column moves with its table.
       AND NOT (c.relkind = 'S' AND EXISTS (
             SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype IN ('a', 'i') AND d.refobjsubid > 0))
  LOOP
    EXECUTE format('ALTER %s %I.%I OWNER TO wasla_trust_owner',
      CASE obj.relkind WHEN 'S' THEN 'SEQUENCE' WHEN 'v' THEN 'VIEW'
        WHEN 'm' THEN 'MATERIALIZED VIEW' WHEN 'f' THEN 'FOREIGN TABLE' ELSE 'TABLE' END,
      target_schema, obj.relname);
  END LOOP;
  FOR obj IN
    SELECT p.oid::regprocedure AS signature, p.prokind
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = target_schema
       AND pg_get_userbyid(p.proowner) <> 'wasla_trust_owner'
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
  LOOP
    EXECUTE format('ALTER %s %s OWNER TO wasla_trust_owner',
      CASE obj.prokind WHEN 'p' THEN 'PROCEDURE' WHEN 'a' THEN 'AGGREGATE' ELSE 'FUNCTION' END,
      obj.signature);
  END LOOP;
  FOR obj IN
    SELECT t.typname
      FROM pg_type t
      JOIN pg_namespace n ON n.oid = t.typnamespace
     WHERE n.nspname = target_schema
       AND t.typtype IN ('e', 'd', 'c', 'r', 'm')
       AND (t.typrelid = 0 OR (SELECT relkind FROM pg_class WHERE oid = t.typrelid) = 'c')
       AND pg_get_userbyid(t.typowner) <> 'wasla_trust_owner'
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = t.oid AND d.deptype = 'e')
  LOOP
    EXECUTE format('ALTER TYPE %I.%I OWNER TO wasla_trust_owner', target_schema, obj.typname);
  END LOOP;

  -- Runtime privileges on what exists now, and on everything the owner creates
  -- later (a new migration needs no GRANT of its own).
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO wasla_trust_app', target_schema);
  EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA %I FROM wasla_trust_app, PUBLIC', target_schema);
  EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA %I TO wasla_trust_app', target_schema);
  EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA %I FROM wasla_trust_app, PUBLIC', target_schema);
  EXECUTE format('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA %I TO wasla_trust_app', target_schema);
  EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE wasla_trust_owner IN SCHEMA %I GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO wasla_trust_app', target_schema);
  EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE wasla_trust_owner IN SCHEMA %I GRANT USAGE, SELECT ON SEQUENCES TO wasla_trust_app', target_schema);
  EXECUTE format('REVOKE INSERT, UPDATE, DELETE ON %I.trust_schema_migrations FROM wasla_trust_app', target_schema);
END
$ownership$;
