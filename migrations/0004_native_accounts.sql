-- ============================================================================
-- الغرض: حساباتُ Trust الأصيلةُ (TR-8، ADR 0001) — تسجيلٌ ودخولٌ بكلمةِ مرور، وجلساتٌ معتمة،
--   وأدوارٌ داخليّة، واستعادةُ وصولٍ برمزٍ لمرّةٍ واحدة، وحدُّ محاولاتٍ ضدَّ التخمين، وسجلُّ تدقيقٍ إلحاقيّ.
--
-- ## الاستقلالُ عن Core
--
-- لا عمودَ `identity_id` في أيِّ جدولٍ هنا ولا مفتاحَ أجنبيَّ إلى `trust_person`: الحسابُ الأصيلُ
-- هويّةٌ يملكُها Trust وحدَه (ADR 0001). وضعُ Core (TR-6) يبقى اختيارياً ومستقلّاً؛ لا ربطَ ضمنيّاً
-- ولا صريحاً بينَ الحسابِ وهويّةِ Core في هذه الهجرة.
--
-- ## ما لا يُحفَظُ
--
-- لا كلمةَ مرورٍ صريحةً في أيِّ عمود: `password_hash` صيغةُ `scrypt$N$r$p$salt$hash` (S-12).
-- ولا رمزَ جلسةٍ أو استعادةٍ صريحاً: يُحفَظُ sha256 للرمزِ وحدَه (`token_hash`)، فسرقةُ القاعدةِ
-- لا تمنحُ جلسةً عاملة. السجلُّ `trust_account_audit` لا يحملُ كلمةَ مرورٍ ولا رمزاً.
--
-- ## الإلحاقيّة
--
-- `trust_account_audit` سجلُّ تدقيقٍ إلحاقيٌّ فقط: مشغّلٌ يرفضُ `update` و`delete` صراحةً، فالتاريخُ
-- لا يُعادُ كتابتُه (كـ`circle_consent_log` ولكن بإنفاذٍ في القاعدةِ لا بتعليقٍ وحدَه).
--
-- لا تراجعَ آليّ: حذفُ الجداولِ يُسقطُ الحساباتِ وجلساتِها وسجلَّ تدقيقِها.
-- ============================================================================

-- ── الحساب: بريدٌ موحَّدٌ فريدٌ، كلمةُ مرورٍ مجزّأة، دورٌ داخليٌّ، وحالةُ حياة ─────────────
create table if not exists trust_account (
  account_id      uuid primary key,
  email           text not null unique
                  check (length(email) between 3 and 254 and email = lower(btrim(email))),
  password_hash   text not null check (password_hash ~ '^scrypt\$[0-9]+\$[0-9]+\$[0-9]+\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$'),
  role            text not null default 'member' check (role in ('member', 'reviewer', 'admin')),
  status          text not null default 'active' check (status in ('active', 'suspended')),
  created_at      timestamptz not null,
  updated_at      timestamptz not null
);
comment on table trust_account is
  'حسابُ Trust أصيلٌ (ADR 0001): بريدٌ موحَّدٌ فريد، كلمةُ مرورٍ مجزّأةٌ بـscrypt، دورٌ داخليٌّ (member/reviewer/admin)، وحالةٌ (active/suspended). لا صلةَ لهويّةِ Core.';

-- ── الجلسة: رمزٌ معتمٌ لا يُحفَظُ إلّا تجزئتُه، وسقفُ عمرٍ صريح ─────────────────────────
create table if not exists trust_account_session (
  session_id   uuid primary key,
  account_id   uuid not null references trust_account(account_id) on delete cascade,
  token_hash   text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  created_at   timestamptz not null,
  expires_at   timestamptz not null,
  revoked_at   timestamptz,
  constraint trust_account_session_ttl check (expires_at > created_at)
);
create index if not exists idx_account_session_account on trust_account_session (account_id);
comment on table trust_account_session is
  'جلسةُ حسابٍ أصيل: sha256 للرمزِ المعتمِ وحدَه، وسقفُ عمرٍ، وإبطالٌ صريح. لا رمزَ صريحٌ في القاعدة.';

-- ── رمزُ استعادةِ الوصول: لمرّةٍ واحدةٍ وبسقفِ عمر ─────────────────────────────────────
create table if not exists trust_account_recovery_token (
  token_id    uuid primary key,
  account_id  uuid not null references trust_account(account_id) on delete cascade,
  token_hash  text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  created_at  timestamptz not null,
  expires_at  timestamptz not null,
  used_at     timestamptz,
  constraint trust_account_recovery_ttl check (expires_at > created_at)
);
create index if not exists idx_account_recovery_account on trust_account_recovery_token (account_id);
comment on table trust_account_recovery_token is
  'رمزُ استعادةِ وصولٍ لمرّةٍ واحدة: تجزئةُ الرمزِ وحدَها، وسقفُ عمر، و`used_at` يمنعُ إعادةَ الاستعمال.';

-- ── المحاولات: أساسُ حدِّ التخمين (تسجيلُ الدخولِ والاستعادة) ───────────────────────────
create table if not exists trust_auth_attempt (
  attempt_id  bigserial primary key,
  scope       text not null check (scope in ('login', 'recovery')),
  key_hash    text not null check (key_hash ~ '^[0-9a-f]{64}$'),
  account_id  uuid references trust_account(account_id) on delete set null,
  result      text not null check (result in ('failed', 'succeeded', 'blocked')),
  created_at  timestamptz not null
);
create index if not exists idx_auth_attempt_count on trust_auth_attempt (scope, key_hash, created_at);
comment on table trust_auth_attempt is
  'محاولاتُ دخولٍ واستعادةٍ: مفتاحُها تجزئةُ البريدِ لا البريدُ نفسُه، وأساسُ حدِّ المحاولاتِ في نافذةٍ زمنيّة.';

-- ── سجلُّ التدقيق: إلحاقيٌّ فقط، وإنفاذُ ذلك في القاعدة ─────────────────────────────────
create table if not exists trust_account_audit (
  id                 bigserial primary key,
  account_id         uuid references trust_account(account_id) on delete set null,
  actor_account_id   uuid references trust_account(account_id) on delete set null,
  event              text not null check (event ~ '^account\.[a-z_]+$|^session\.[a-z_]+$|^login\.[a-z_]+$|^recovery\.[a-z_]+$'),
  detail             text check (detail is null or length(detail) <= 200),
  created_at         timestamptz not null
);
create index if not exists idx_account_audit_account on trust_account_audit (account_id, created_at);
comment on table trust_account_audit is
  'سجلُّ تدقيقِ الحسابات: إلحاقيٌّ فقط (مشغّلٌ يرفضُ التعديلَ والحذف). لا كلمةَ مرورٍ ولا رمزَ جلسةٍ فيه.';

create or replace function trust_account_audit_immutable() returns trigger
language plpgsql as $$
begin
  raise exception 'trust_account_audit is append-only';
end;
$$;

drop trigger if exists trust_account_audit_immutable on trust_account_audit;
create trigger trust_account_audit_immutable
  before update or delete on trust_account_audit
  for each row execute function trust_account_audit_immutable();
