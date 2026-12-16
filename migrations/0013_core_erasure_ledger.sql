-- ============================================================================
-- Purpose: Trust's ledger for its part in Core's account-link erasure (Core #153,
--   `POST /v1/account-links/erase`; src/verification/core-erasure.ts). Numbered 0013 so it
--   does not collide with 0011/0012 in Trust #92; db-migrate applies pending files in name order.
--
-- What the database enforces by itself:
--   - No raw contact data can be stored: `retained` holds only {identity_link_id, channel_type,
--     reason} objects with enum values, checked by trust_core_erasure_retained_ok().
--   - `complete` <=> completed_at set, nothing retained, nothing scheduled.
--   - `complete` is terminal: no update may leave it, and no row is ever deleted.
--   - Every transition is appended to trust_core_erasure_event (no update, delete or truncate).
--
-- Not protected against the table owner or a superuser (they can disable triggers): that boundary
-- is the runtime/owner role separation (Trust #98). No automatic rollback.
-- ============================================================================

create or replace function trust_core_erasure_retained_ok(v jsonb) returns boolean
language sql immutable as $$
  select case when jsonb_typeof(v) <> 'array' then false else not exists (
       select 1 from jsonb_array_elements(v) e
        where case when jsonb_typeof(e) <> 'object' then true else
              (select array_agg(k order by k) from jsonb_object_keys(e) k) is distinct from array['channel_type', 'identity_link_id', 'reason']
           or coalesce(e->>'identity_link_id', '') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           or coalesce(e->>'channel_type', '') not in ('telegram', 'phone', 'email')
           or coalesce(e->>'reason', '') not in ('active_link:wasla-market', 'active_link:wasla-move', 'active_link:wasla-trust', 'legacy_id')
              end) end
$$;

create table if not exists trust_core_erasure (
  account_id             uuid primary key,
  state                  text not null check (state in ('pending', 'retained', 'failed', 'complete')),
  attempts               integer not null default 0 check (attempts >= 0),
  requested_at           timestamptz not null,
  updated_at             timestamptz not null,
  next_attempt_at        timestamptz,
  completed_at           timestamptz,
  last_error             text check (last_error is null or last_error in
                           ('CORE_UNAVAILABLE', 'CORE_RATE_LIMITED', 'CORE_REFUSED', 'CORE_INVALID_REQUEST',
                            'CORE_CONTRACT_VIOLATION', 'CORE_ERASURE_DISABLED')),
  link_ended             boolean not null default false,
  erased_account_links   integer not null default 0 check (erased_account_links >= 0),
  erased_review_cases    integer not null default 0 check (erased_review_cases >= 0),
  erased_identity_links  integer not null default 0 check (erased_identity_links >= 0),
  retained               jsonb not null default '[]'::jsonb check (trust_core_erasure_retained_ok(retained)),
  check ((state = 'complete') = (completed_at is not null)),
  check (state <> 'complete' or (retained = '[]'::jsonb and next_attempt_at is null and last_error is null)),
  check (state <> 'retained' or jsonb_array_length(retained) > 0),
  check (state = 'complete' or next_attempt_at is not null)
);
create index if not exists trust_core_erasure_due_idx on trust_core_erasure (next_attempt_at) where state <> 'complete';
comment on table trust_core_erasure is
  'Trust''s state in Core''s account-link erasure: counts, ids and reason codes only. Only state = complete is erasure complete.';

create or replace function trust_core_erasure_guard() returns trigger
language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'trust_core_erasure rows are never deleted';
  end if;
  if old.state = 'complete' then
    raise exception 'trust_core_erasure: complete is terminal';
  end if;
  if new.account_id <> old.account_id or new.requested_at <> old.requested_at or new.attempts < old.attempts then
    raise exception 'trust_core_erasure: identity, request time and attempt count only move forward';
  end if;
  return new;
end;
$$;

drop trigger if exists trust_core_erasure_guard on trust_core_erasure;
create trigger trust_core_erasure_guard
  before update or delete on trust_core_erasure
  for each row execute function trust_core_erasure_guard();

create table if not exists trust_core_erasure_event (
  id          bigserial primary key,
  account_id  uuid not null references trust_core_erasure(account_id),
  from_state  text check (from_state is null or from_state in ('pending', 'retained', 'failed', 'complete')),
  to_state    text not null check (to_state in ('pending', 'retained', 'failed', 'complete')),
  attempt     integer not null check (attempt >= 0),
  error       text check (error is null or error ~ '^CORE_[A-Z_]+$'),
  retained    integer not null check (retained >= 0),
  at          timestamptz not null
);
create index if not exists trust_core_erasure_event_account_idx on trust_core_erasure_event (account_id, id);

create or replace function trust_core_erasure_append_only() returns trigger
language plpgsql as $$
begin
  raise exception '% is append-only', tg_table_name;
end;
$$;

drop trigger if exists trust_core_erasure_event_append_only on trust_core_erasure_event;
create trigger trust_core_erasure_event_append_only
  before update or delete on trust_core_erasure_event
  for each row execute function trust_core_erasure_append_only();

drop trigger if exists trust_core_erasure_no_truncate on trust_core_erasure;
create trigger trust_core_erasure_no_truncate
  before truncate on trust_core_erasure
  for each statement execute function trust_core_erasure_append_only();

drop trigger if exists trust_core_erasure_event_no_truncate on trust_core_erasure_event;
create trigger trust_core_erasure_event_no_truncate
  before truncate on trust_core_erasure_event
  for each statement execute function trust_core_erasure_append_only();
