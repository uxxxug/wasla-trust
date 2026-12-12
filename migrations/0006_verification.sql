-- ============================================================================
-- الغرض: نظامُ التحقّقِ في Trust (TR-9) — قضايا تحقّقٍ (حساب/هويّة/مزوّد) بآلةِ حالاتٍ مغلقة،
--   وسجلُّ قراراتٍ إلحاقيٌّ بسلسلةِ تجزئة، وسجلُّ وصولٍ حسّاس، وكلاهما مُنفَذٌ في القاعدة.
--
-- ## ما تُنفِذُه القاعدةُ بنفسِها (لا يكفي تجاوزُ الخدمة)
--
-- 1. الانتقالاتُ: `trust_verification_case_guard` يرفضُ كلَّ تغييرِ حالةٍ ليس في الجدولِ المغلقِ
--    (`trust_verification_transition_allowed`، نسخةُ `TRANSITIONS` في `src/verification/model.ts`)،
--    ويشترطُ زيادةَ `version` بواحدٍ في كلِّ كتابة، ويمنعُ تغييرَ الحقولِ الثابتة (المعرّف، الصاحب،
--    النوع، الفتح) ويمنعُ إعادةَ كتابةِ القرارِ بعدَ كتابتِه، والدليلُ لا يتغيّرُ إلّا إلى `null` (محو).
-- 2. قضيّةٌ حيّةٌ واحدة (أو معتمَدةٌ واحدة) لكلِّ (حساب، نوع): فهرسٌ جزئيٌّ فريد.
-- 3. الإلحاقيّة: `trust_verification_decision` و`trust_verification_access` يرفضانِ `update` و`delete`
--    و`truncate` بمشغّلات. وسلسلةُ التجزئةِ (`prev_hash`، `entry_hash`) تكشفُ أيَّ تلاعبٍ يتجاوزُ المشغّلَ
--    بصلاحيّةِ مالكِ الجدول (تعطيلُ المشغّل): `verifyChain` يحدّدُ أوّلَ مدخلٍ مكسور.
--
-- ## ما لا يُحفَظ
--
-- لا رقمَ وثيقةٍ كاملاً (آخرُ أربعِ خاناتٍ فقط)، ولا صورةَ وثيقة، ولا نصَّ حرّاً في سجلِّ القرارات:
-- رموزُ أسبابٍ قياسيّةٌ فقط، فمحوُ صاحبِ البيانات لا يحتاجُ تعديلَ السجلّ.
--
-- السجلّانِ بلا مفاتيحَ أجنبيّة عمداً: لا يصلُهما `truncate … cascade` ولا حذفٌ متتابعٌ من جدولٍ آخر،
-- فيبقيانِ أطولَ عمراً من أيِّ صفٍّ يذكرانِه. السلامةُ المرجعيّةُ تكتبُها الخدمةُ في المعاملةِ نفسِها.
--
-- لا تراجعَ آليّ: حذفُ الجداولِ يُسقطُ القضايا وتاريخَها.
-- ============================================================================

create table if not exists trust_verification_case (
  case_id               uuid primary key,
  subject_account_id    uuid not null references trust_account(account_id),
  kind                  text not null check (kind in ('account', 'identity', 'provider')),
  status                text not null check (status in ('open', 'awaiting_provider', 'pending_review', 'in_review',
                          'awaiting_information', 'approved', 'rejected', 'withdrawn', 'expired', 'revoked')),
  version               integer not null check (version >= 1),
  evidence              jsonb check (evidence is null or (jsonb_typeof(evidence) = 'object'
                          and evidence ? 'document_type' and evidence ? 'issuing_country' and evidence ? 'document_last4'
                          and (evidence->>'document_last4') ~ '^[A-Za-z0-9]{1,4}$')),
  provider              text check (provider is null or length(provider) between 1 and 64),
  provider_ref          text check (provider_ref is null or length(provider_ref) between 1 and 200),
  provider_result       text check (provider_result in ('clear', 'consider', 'failed')),
  assigned_reviewer_id  uuid references trust_account(account_id),
  information_reason    text check (information_reason ~ '^[a-z_]{1,64}$'),
  information_due_at    timestamptz,
  decision_reason       text check (decision_reason ~ '^[a-z_]{1,64}$'),
  decided_by            uuid references trust_account(account_id),
  decided_at            timestamptz,
  approval_expires_at   timestamptz,
  revoked_reason        text check (revoked_reason ~ '^[a-z_]{1,64}$'),
  revoked_by            uuid references trust_account(account_id),
  revoked_at            timestamptz,
  evidence_purged_at    timestamptz,
  erased_at             timestamptz,
  opened_at             timestamptz not null,
  updated_at            timestamptz not null,
  constraint trust_verification_self_review check (decided_by is null or decided_by <> subject_account_id),
  constraint trust_verification_assignee_not_subject check (assigned_reviewer_id is null or assigned_reviewer_id <> subject_account_id),
  constraint trust_verification_decision_shape check (
    -- القرارُ البشريُّ يحملُ صاحبَه؛ الاستثناءُ الوحيد: موافقةُ «account» الآليّةُ بقناةٍ موثَّقة (TR-10، OTP).
    (status in ('approved', 'rejected') and decided_at is not null and decision_reason is not null
       and (decided_by is not null or (status = 'approved' and kind = 'account' and decision_reason = 'channel_verified')))
    or status not in ('approved', 'rejected')),
  constraint trust_verification_approval_expiry check (status <> 'approved' or approval_expires_at is not null),
  constraint trust_verification_revocation_shape check (
    status <> 'revoked' or (revoked_by is not null and revoked_at is not null and revoked_reason is not null))
);
create unique index if not exists uq_verification_live_case on trust_verification_case (subject_account_id, kind)
  where status in ('open', 'awaiting_provider', 'pending_review', 'in_review', 'awaiting_information', 'approved');
create unique index if not exists uq_verification_provider_ref on trust_verification_case (provider, provider_ref)
  where provider_ref is not null;
create index if not exists idx_verification_queue on trust_verification_case (status, updated_at, case_id);
create index if not exists idx_verification_subject on trust_verification_case (subject_account_id, opened_at);
comment on table trust_verification_case is
  'قضيّةُ تحقّق (TR-9): حساب/هويّة/مزوّد بآلةِ حالاتٍ مغلقةٍ منفَذةٍ بالمشغّل. الدليلُ الأدنى بلا رقمِ وثيقةٍ كامل. لا يمنحُ صلاحيّات.';

create or replace function trust_verification_transition_allowed(old_status text, new_status text) returns boolean
language sql immutable as $$
  select (old_status || '>' || new_status) in (
    'open>awaiting_provider', 'open>pending_review', 'awaiting_provider>pending_review',
    'pending_review>in_review', 'in_review>in_review', 'in_review>awaiting_information',
    'awaiting_information>in_review', 'in_review>approved', 'in_review>rejected',
    'open>withdrawn', 'awaiting_provider>withdrawn', 'pending_review>withdrawn', 'in_review>withdrawn',
    'awaiting_information>withdrawn', 'awaiting_information>expired', 'approved>expired', 'approved>revoked')
$$;

create or replace function trust_verification_case_guard() returns trigger
language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'trust_verification_case rows are never deleted (erasure redacts in place)';
  end if;
  if new.case_id <> old.case_id or new.subject_account_id <> old.subject_account_id
     or new.kind <> old.kind or new.opened_at <> old.opened_at then
    raise exception 'trust_verification_case identity fields are immutable';
  end if;
  if new.version <> old.version + 1 then
    raise exception 'trust_verification_case version must increase by exactly one (% -> %)', old.version, new.version;
  end if;
  if new.status <> old.status or (new.status = 'in_review' and old.status = 'in_review'
       and new.assigned_reviewer_id is distinct from old.assigned_reviewer_id) then
    if not trust_verification_transition_allowed(old.status, new.status) then
      raise exception 'trust_verification_case transition % -> % is not allowed', old.status, new.status;
    end if;
  elsif (new.assigned_reviewer_id, new.information_reason, new.information_due_at, new.decision_reason, new.decided_by,
         new.decided_at, new.approval_expires_at, new.revoked_reason, new.revoked_by, new.revoked_at, new.provider,
         new.provider_ref, new.provider_result)
        is distinct from
        (old.assigned_reviewer_id, old.information_reason, old.information_due_at, old.decision_reason, old.decided_by,
         old.decided_at, old.approval_expires_at, old.revoked_reason, old.revoked_by, old.revoked_at, old.provider,
         old.provider_ref, old.provider_result) then
    -- بلا انتقال: لا يتغيّرُ إلّا محوُ الدليلِ وتاريخاه (الاستبقاءُ والمحو).
    raise exception 'trust_verification_case: only evidence erasure may change a case without a transition';
  end if;
  -- القرارُ يُكتَبُ مرّةً: لا يتغيّرُ بعدَ كتابتِه.
  if old.decided_at is not null and (new.decided_at is distinct from old.decided_at
       or new.decided_by is distinct from old.decided_by or new.decision_reason is distinct from old.decision_reason) then
    raise exception 'trust_verification_case decision is written once';
  end if;
  if old.revoked_at is not null and (new.revoked_at is distinct from old.revoked_at
       or new.revoked_by is distinct from old.revoked_by or new.revoked_reason is distinct from old.revoked_reason) then
    raise exception 'trust_verification_case revocation is written once';
  end if;
  if old.provider_result is not null and new.provider_result is distinct from old.provider_result then
    raise exception 'trust_verification_case provider result is written once';
  end if;
  -- الدليلُ لا يُستبدَل: إمّا يبقى أو يُمحى.
  if old.evidence is not null and new.evidence is not null and new.evidence <> old.evidence then
    raise exception 'trust_verification_case evidence is never rewritten, only erased';
  end if;
  if old.evidence is null and new.evidence is not null then
    raise exception 'trust_verification_case erased evidence cannot come back';
  end if;
  return new;
end;
$$;

drop trigger if exists trust_verification_case_guard on trust_verification_case;
create trigger trust_verification_case_guard
  before update or delete on trust_verification_case
  for each row execute function trust_verification_case_guard();

-- ── سجلُّ القرارات: إلحاقيٌّ بسلسلةِ تجزئة ─────────────────────────────────────
create table if not exists trust_verification_decision (
  seq                 bigint primary key check (seq >= 1),
  case_id             uuid not null,
  subject_account_id  uuid not null,
  actor_account_id    uuid,
  actor_kind          text not null check (actor_kind in ('account', 'system', 'provider')),
  action              text not null check (action ~ '^[a-z_]{1,40}$'),
  from_status         text,
  to_status           text not null,
  reason_code         text check (reason_code ~ '^[a-z_]{1,64}$'),
  at                  timestamptz not null,
  prev_hash           text not null check (prev_hash ~ '^[0-9a-f]{64}$'),
  entry_hash          text not null unique check (entry_hash ~ '^[0-9a-f]{64}$'),
  constraint trust_verification_decision_actor check ((actor_kind = 'account') = (actor_account_id is not null))
);
create unique index if not exists uq_verification_decision_prev on trust_verification_decision (prev_hash);
create index if not exists idx_verification_decision_case on trust_verification_decision (case_id, seq);
comment on table trust_verification_decision is
  'سجلُّ قراراتِ التحقّق: إلحاقيٌّ (مشغّلاتٌ ترفضُ التعديلَ والحذفَ والتفريغ) بسلسلةِ تجزئة sha256. رموزُ أسبابٍ فقط، بلا بياناتٍ شخصيّة.';

create table if not exists trust_verification_access (
  id                  bigserial primary key,
  case_id             uuid not null,
  subject_account_id  uuid not null,
  actor_account_id    uuid not null,
  purpose             text not null check (purpose in ('review', 'subject_self', 'admin_audit', 'erasure')),
  fields              text[] not null check (cardinality(fields) between 1 and 16),
  at                  timestamptz not null
);
create index if not exists idx_verification_access_case on trust_verification_access (case_id, id);
create index if not exists idx_verification_access_subject on trust_verification_access (subject_account_id, id);
comment on table trust_verification_access is
  'سجلُّ الوصولِ إلى بياناتِ التحقّقِ الحسّاسة: مَن قرأَ دليلَ مَن، ولأيِّ غرض. إلحاقيّ.';

create or replace function trust_verification_append_only() returns trigger
language plpgsql as $$
begin
  raise exception '% is append-only', tg_table_name;
end;
$$;

drop trigger if exists trust_verification_decision_append_only on trust_verification_decision;
create trigger trust_verification_decision_append_only
  before update or delete on trust_verification_decision
  for each row execute function trust_verification_append_only();
drop trigger if exists trust_verification_decision_no_truncate on trust_verification_decision;
create trigger trust_verification_decision_no_truncate
  before truncate on trust_verification_decision
  for each statement execute function trust_verification_append_only();

drop trigger if exists trust_verification_access_append_only on trust_verification_access;
create trigger trust_verification_access_append_only
  before update or delete on trust_verification_access
  for each row execute function trust_verification_append_only();
drop trigger if exists trust_verification_access_no_truncate on trust_verification_access;
create trigger trust_verification_access_no_truncate
  before truncate on trust_verification_access
  for each statement execute function trust_verification_append_only();
