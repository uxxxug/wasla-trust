-- ============================================================================
-- الغرض: محوُ بياناتِ قنواتِ الاتّصالِ لصاحبِها (F-13). حتّى `0009` كانَ `trust_contact_otp` يحفظُ الوجهةَ الخامَ
--   (هاتفاً أو بريداً) لكلِّ رمزٍ طُلِب — موثَّقاً أو لا — بلا حذفٍ ولا تعديل، و`erase` لا يمسُّ قنواتِ الاتّصال.
--
-- ## ما تُنفِذُه القاعدةُ بنفسِها
--
-- 1. `trust_contact_otp` يقبلُ انتقالاً واحداً إضافيّاً لا غير: **المحو** — `destination` و`destination_hash` إلى
--    `null`، و`destination_hint` إلى `'[erased]'`، و`destination_erased_at` يُختَمُ مرّةً واحدة، وكلُّ حقلٍ آخرَ ثابت.
--    لا يُمحى إلّا رمزٌ نهائيٌّ (مستهلَكٌ أو ملغى)؛ والممحوُّ لا يُعدَّلُ بعدَها أبداً. والحذفُ ما زالَ مرفوضاً.
-- 2. قيدٌ: `destination_erased_at` يُوجَدُ إن وفقط إن كانت الوجهةُ وتجزئتُها `null`.
-- 3. `trust_contact_channel` بلا مشغّلِ حماية (كما في `0007`)، فمحوُه حذفُ صفوفِ الحساب.
--
-- بقيّةُ القواعدِ من `0007` كما هي حرفيّاً. لا تراجعَ آليّ: الوجهاتُ الممحوّةُ لا تُستعاد.
-- ============================================================================

alter table trust_contact_otp add column if not exists destination_erased_at timestamptz;
alter table trust_contact_otp alter column destination drop not null;
alter table trust_contact_otp alter column destination_hash drop not null;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'trust_contact_otp_erasure_ck') then
    alter table trust_contact_otp add constraint trust_contact_otp_erasure_ck check (
      (destination_erased_at is null and destination is not null and destination_hash is not null)
      or (destination_erased_at is not null and destination is null and destination_hash is null
          and destination_hint = '[erased]' and (consumed_at is not null or voided_at is not null))
    );
  end if;
end;
$$;

create or replace function trust_contact_otp_guard() returns trigger
language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'trust_contact_otp rows are never deleted';
  end if;
  if old.destination_erased_at is not null then
    raise exception 'trust_contact_otp: an erased row is final';
  end if;
  -- المحو: الانتقالُ الوحيدُ الذي يمسُّ الوجهة، على رمزٍ نهائيٍّ فقط، وكلُّ ما عداها ثابت.
  if new.destination_erased_at is not null then
    if old.consumed_at is null and old.voided_at is null then
      raise exception 'trust_contact_otp: only a consumed or voided code is erased';
    end if;
    if new.destination is not null or new.destination_hash is not null or new.destination_hint is distinct from '[erased]'
       or new.otp_id is distinct from old.otp_id or new.account_id is distinct from old.account_id
       or new.channel is distinct from old.channel or new.code_hash is distinct from old.code_hash
       or new.attempts is distinct from old.attempts or new.max_attempts is distinct from old.max_attempts
       or new.created_at is distinct from old.created_at or new.expires_at is distinct from old.expires_at
       or new.consumed_at is distinct from old.consumed_at or new.voided_at is distinct from old.voided_at then
      raise exception 'trust_contact_otp: erasure clears the destination and nothing else';
    end if;
    return new;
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
