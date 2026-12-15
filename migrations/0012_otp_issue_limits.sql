-- ============================================================================
-- الغرض: حدودُ إصدارِ OTP متعدّدةُ المستويات (F-16، اتّجاهُ المالكِ في DEC-06). حتّى `0011` كانَ حدُّ الوجهةِ
--   (خمسةٌ في الساعة) يُحسَبُ عبرَ كلِّ الحسابات، فيستطيعُ حسابٌ واحدٌ استنفادَه وحجبَ توثيقِ رقمِ غيرِه.
--
-- ## ما تضيفُه
--
-- 1. فهارسُ للعدِّ تحتَ القفل: (الحساب، الزمن) و(الحساب، الوجهة، الزمن). الحدودُ نفسُها في الخدمة
--    (`OtpIssueLimits`)، وقيمُها الجديدةُ معطّلةٌ افتراضيّاً حتّى يعتمدَها المالك.
-- 2. `trust_otp_issue_source`: عدّادُ مصدرِ الطلب. **لا عنوانَ ولا حسابَ ولا وجهة**: `HMAC-SHA256(TRUST_OTP_SECRET,
--    client)` والزمنُ فقط، ولا يُكتَبُ صفٌّ إلّا إن فُعِّلَ حدُّ المصدر. الاستبقاءُ ضمنَ DI-1 (لا محوَ دوريّاً بعد).
-- 3. `trust_otp_limit_event`: سجلُّ تدقيقِ الرفض — الحسابُ واسمُ الحدِّ والزمن. لا رمزَ ولا وجهةَ ولا مصدر.
--    يُمحى مع الحسابِ في محوِ صاحبِ البيانات (F-13)، فلا حارسَ حذفٍ عليه؛ و`truncate` مرفوض.
--
-- لا تراجعَ آليّ.
-- ============================================================================

create index if not exists trust_contact_otp_account_created_idx on trust_contact_otp (account_id, created_at);
create index if not exists trust_contact_otp_account_destination_created_idx
  on trust_contact_otp (account_id, destination_hash, created_at) where destination_hash is not null;

create table if not exists trust_otp_issue_source (
  source_hash  text not null check (source_hash ~ '^[0-9a-f]{64}$'),
  created_at   timestamptz not null
);
create index if not exists trust_otp_issue_source_idx on trust_otp_issue_source (source_hash, created_at);

create table if not exists trust_otp_limit_event (
  event_id    bigint generated always as identity primary key,
  account_id  uuid not null references trust_account(account_id),
  tier        text not null check (tier in ('account_channel', 'account', 'account_destination', 'destination', 'source', 'cooldown')),
  created_at  timestamptz not null
);
create index if not exists trust_otp_limit_event_account_idx on trust_otp_limit_event (account_id, created_at);

drop trigger if exists trust_otp_limit_event_no_truncate on trust_otp_limit_event;
create trigger trust_otp_limit_event_no_truncate
  before truncate on trust_otp_limit_event
  for each statement execute function trust_no_truncate();
