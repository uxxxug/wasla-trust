-- ============================================================================
-- الغرض: TR-10 — قنواتُ اتّصالٍ موثَّقةٌ برمزٍ لمرّةٍ واحدة (OTP)، وسجلُّ ربطِ الحسابِ في Core كما
--   أجابَ Core، وصندوقُ صادرِ Trust لحدثِ `trust.verification.changed` v1.
--
-- ## ما تُنفِذُه القاعدةُ بنفسِها
--
-- 1. `trust_contact_otp`: الرمزُ لا يُحفَظ — تجزئةُ HMAC-SHA256 وحدَها (`code_hash`)؛ المحاولاتُ تزيدُ واحداً
--    في كلِّ كتابةٍ ولا تتجاوزُ `max_attempts`؛ `consumed_at` و`voided_at` يُكتبانِ مرّةً ولا يجتمعان؛ لا يُعادُ
--    رمزٌ مستهلَكٌ أو ملغًى إلى الحياة؛ الحقولُ الأخرى ثابتة؛ ولا حذف. رمزٌ حيٌّ واحدٌ لكلِّ (حساب، قناة):
--    فهرسٌ جزئيٌّ فريد.
-- 2. `trust_contact_channel`: القناةُ الموثَّقةُ الأخيرةُ لكلِّ (حساب، قناة) ومرجعُ الرمزِ الذي وثّقها.
-- 3. `trust_core_link`: ما أجابَ به Core عن ربطِ الحساب — `linked` بمعرّفِ الربطِ أو `conflict` بمعرّفِ قضيّةِ
--    المراجعة. **لا `identity_id` من Core** (قرارُ المالك: هويّةُ Trust مستقلّة)، ولا قرارَ مراجعةٍ يُكتَبُ هنا:
--    القضيّةُ وقرارُها ملكُ Core (ADR 0031)، و`last_case` نسخةٌ للعرضِ وحدَه.
-- 4. `trust_outbox`: إلحاقيٌّ — لا حذفَ ولا `truncate`، والتحديثُ الوحيدُ ختمُ `published_at` مرّةً واحدة.
--
-- لا تراجعَ آليّ: حذفُ الجداولِ يُسقطُ القنواتِ الموثَّقةَ والصادر.
-- ============================================================================

create table if not exists trust_contact_otp (
  otp_id            uuid primary key,
  account_id        uuid not null references trust_account(account_id),
  channel           text not null check (channel in ('email', 'phone')),
  destination       text not null check (length(destination) between 3 and 254),
  destination_hash  text not null check (destination_hash ~ '^[0-9a-f]{64}$'),
  destination_hint  text not null check (length(destination_hint) between 1 and 64),
  code_hash         text not null check (code_hash ~ '^[0-9a-f]{64}$'),
  attempts          integer not null default 0,
  max_attempts      integer not null check (max_attempts between 1 and 10),
  created_at        timestamptz not null,
  expires_at        timestamptz not null,
  consumed_at       timestamptz,
  voided_at         timestamptz,
  check (attempts between 0 and max_attempts),
  check (expires_at > created_at and expires_at <= created_at + interval '1 hour'),
  check (consumed_at is null or voided_at is null)
);

create unique index if not exists trust_contact_otp_one_live
  on trust_contact_otp (account_id, channel) where consumed_at is null and voided_at is null;
create index if not exists trust_contact_otp_account_recent on trust_contact_otp (account_id, created_at);
create index if not exists trust_contact_otp_destination_recent on trust_contact_otp (destination_hash, created_at);

create or replace function trust_contact_otp_guard() returns trigger
language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'trust_contact_otp rows are never deleted';
  end if;
  if new.otp_id is distinct from old.otp_id or new.account_id is distinct from old.account_id
     or new.channel is distinct from old.channel or new.destination is distinct from old.destination
     or new.destination_hash is distinct from old.destination_hash or new.destination_hint is distinct from old.destination_hint
     or new.code_hash is distinct from old.code_hash or new.max_attempts is distinct from old.max_attempts
     or new.created_at is distinct from old.created_at or new.expires_at is distinct from old.expires_at then
    raise exception 'trust_contact_otp fields are immutable';
  end if;
  if old.consumed_at is not null or old.voided_at is not null then
    raise exception 'trust_contact_otp: a consumed or voided code is final';
  end if;
  if new.attempts <> old.attempts and new.attempts <> old.attempts + 1 then
    raise exception 'trust_contact_otp attempts increase by exactly one (% -> %)', old.attempts, new.attempts;
  end if;
  if new.attempts < old.attempts then
    raise exception 'trust_contact_otp attempts never decrease';
  end if;
  if new.consumed_at is not null and new.attempts <> old.attempts + 1 then
    raise exception 'trust_contact_otp: consumption is an attempt';
  end if;
  return new;
end;
$$;

drop trigger if exists trust_contact_otp_guard on trust_contact_otp;
create trigger trust_contact_otp_guard
  before update or delete on trust_contact_otp
  for each row execute function trust_contact_otp_guard();

create table if not exists trust_contact_channel (
  account_id        uuid not null references trust_account(account_id),
  channel           text not null check (channel in ('email', 'phone')),
  destination       text not null check (length(destination) between 3 and 254),
  destination_hash  text not null check (destination_hash ~ '^[0-9a-f]{64}$'),
  destination_hint  text not null check (length(destination_hint) between 1 and 64),
  verified_at       timestamptz not null,
  otp_id            uuid not null references trust_contact_otp(otp_id),
  primary key (account_id, channel)
);

create table if not exists trust_core_link (
  account_id        uuid primary key references trust_account(account_id),
  status            text not null check (status in ('linked', 'conflict')),
  channel           text not null check (channel in ('email', 'phone')),
  account_link_id   uuid,
  review_case_id    uuid,
  last_case         jsonb check (last_case is null or jsonb_typeof(last_case) = 'object'),
  case_read_at      timestamptz,
  updated_at        timestamptz not null,
  check ((status = 'linked' and account_link_id is not null and review_case_id is null and last_case is null)
      or (status = 'conflict' and account_link_id is null)),
  check (last_case is null or not (last_case ? 'identity_id' or last_case ? 'existing_identity_id' or last_case ? 'claimed_identity_id'))
);

create table if not exists trust_outbox (
  event_id      uuid primary key,
  event_type    text not null check (event_type ~ '^trust\.[a-z_]+\.[a-z_]+$'),
  version       integer not null check (version >= 1),
  entity_id     text not null,
  occurred_at   timestamptz not null,
  envelope      jsonb not null check (jsonb_typeof(envelope) = 'object'),
  created_at    timestamptz not null default now(),
  published_at  timestamptz
);

create index if not exists trust_outbox_unpublished on trust_outbox (created_at) where published_at is null;

create or replace function trust_outbox_guard() returns trigger
language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'trust_outbox is append-only';
  end if;
  if new.event_id is distinct from old.event_id or new.event_type is distinct from old.event_type
     or new.version is distinct from old.version or new.entity_id is distinct from old.entity_id
     or new.occurred_at is distinct from old.occurred_at or new.envelope is distinct from old.envelope
     or new.created_at is distinct from old.created_at then
    raise exception 'trust_outbox events are immutable';
  end if;
  if old.published_at is not null then
    raise exception 'trust_outbox published_at is written once';
  end if;
  return new;
end;
$$;

drop trigger if exists trust_outbox_guard on trust_outbox;
create trigger trust_outbox_guard
  before update or delete on trust_outbox
  for each row execute function trust_outbox_guard();

create or replace function trust_outbox_no_truncate() returns trigger
language plpgsql as $$
begin
  raise exception 'trust_outbox is append-only';
end;
$$;

drop trigger if exists trust_outbox_no_truncate on trust_outbox;
create trigger trust_outbox_no_truncate
  before truncate on trust_outbox
  for each statement execute function trust_outbox_no_truncate();
