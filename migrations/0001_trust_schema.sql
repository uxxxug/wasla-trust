-- ============================================================================
-- الغرض: مخططُ الثقةِ المستقلّ — نسخةٌ أولى مبنيّةٌ على هجراتِ MOVE
--   (`20261129120000_wr_60` · `20261201120000_wr_64` · `20261202120000_wr_65`).
-- الحالة: مسوّدةٌ قابلةٌ للتشغيل — تُطابِقُ مواصفةَ `src/trust/store/memory.ts`.
--
-- ## الفرقُ عن MOVE — وهذه هيَ النقطة
--
-- MOVE يربطُ كلَّ صفٍّ بجداولِهِ الداخليّة (`users` و`cities` و`orders`). هنا لا وجودَ لتلك
-- الجداول: الشخصُ يُعرَّفُ بـ`identity_id` القادمِ من CORE (UUID)، والمدينةُ باسمها، والرحلةُ
-- بصَفِّ `trust_engagement` يُغذّيهِ حدثٌ من MOVE. لا قراءةَ عبرَ قواعدَ ولا مفتاحَ أجنبيَّ إلى
-- قاعدةٍ أخرى — الربطُ بالأحداثِ وحدَها.
--
-- ## ما لا تحكمُه هذه الهجرة
--
-- الحكمُ في `network_*` (المستوياتُ والحدودُ وNo Block Oracle) يُنقَلُ إلى TypeScript في
-- `10x_trust_functions.sql`؛ هذه الهجرةُ تحملُ الشكلَ والقيودَ وحدَها.
-- ============================================================================

create extension if not exists pgcrypto;

-- ── الأشخاص: مرآةٌ محلّيةٌ لما يعرفُه CORE عن الشخصِ، بحقولِ العرضِ وحدَها ──────────
create table if not exists trust_person (
  identity_id       uuid primary key,
  wasla_code        text not null unique
                    check (wasla_code ~ '^WSL-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]$'),
  full_name         text,
  role              text not null check (role in ('rider', 'driver')),
  city_id           text not null,
  city_name_ar      text not null,
  city_name_en      text not null,
  qr_token_version  integer not null default 1 check (qr_token_version >= 1),
  driver_verified   boolean not null default false,
  vehicle_type      text,
  rating_average    numeric(3, 2),
  rating_count      integer not null default 0 check (rating_count >= 0),
  erased_at         timestamptz,
  is_blocked        boolean not null default false,
  is_staff          boolean not null default false,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);
comment on table trust_person is
  'شخصٌ كما تعرفُه الثقة: معرّفُ CORE ومعرّفُه العامُّ وشارةُ دوره. لا هاتفَ ولا معرّفَ داخليٌّ آخر.';

-- ── العلاقات: ما يقرّرُه صاحبُه وحدَه ────────────────────────────────────────
create table if not exists network_relationships (
  owner_identity_id        uuid not null references trust_person(identity_id) on delete cascade,
  counterpart_identity_id  uuid not null references trust_person(identity_id) on delete cascade,
  state                    text not null check (state in ('saved', 'restricted', 'blocked')),
  created_at               timestamptz not null default now(),
  updated_at               timestamptz not null default now(),
  primary key (owner_identity_id, counterpart_identity_id),
  constraint network_relationships_distinct check (owner_identity_id <> counterpart_identity_id)
);

create table if not exists circles (
  id                uuid primary key default gen_random_uuid(),
  owner_identity_id uuid not null references trust_person(identity_id) on delete cascade,
  circle_type       text not null default 'personal_group' check (circle_type = 'personal_group'),
  name              text not null check (length(btrim(name)) between 1 and 40),
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);
create index if not exists idx_circles_owner on circles (owner_identity_id);

create table if not exists circle_members (
  circle_id             uuid not null references circles(id) on delete cascade,
  member_identity_id    uuid not null references trust_person(identity_id) on delete cascade,
  status                text not null check (status in ('invited', 'active')),
  invited_by_identity_id uuid references trust_person(identity_id) on delete set null,
  note                  text check (note is null or length(note) <= 140),
  hidden_from_member    boolean not null default false,
  invited_at            timestamptz not null default now(),
  expires_at            timestamptz,
  joined_at             timestamptz,
  notification_policy   text not null default 'all' check (notification_policy in ('all', 'important', 'none')),
  primary key (circle_id, member_identity_id),
  constraint circle_members_invite_shape check (
    (status = 'invited' and expires_at is not null and joined_at is null)
    or (status = 'active' and joined_at is not null)
  )
);
create index if not exists idx_circle_members_member on circle_members (member_identity_id);

-- ── سجلُّ الموافقة: إلحاقيٌّ فقط، ولا صفَّ يُحدَّثُ أو يُحذَف ────────────────────
create table if not exists circle_consent_log (
  id                 bigserial primary key,
  circle_id          uuid references circles(id) on delete set null,
  actor_identity_id  uuid references trust_person(identity_id) on delete set null,
  subject_identity_id uuid references trust_person(identity_id) on delete set null,
  action             text not null,
  created_at         timestamptz not null default now()
);
create index if not exists idx_consent_actor_created on circle_consent_log (actor_identity_id, created_at);

-- ── التزكيات: موافقتانِ منفصلتانِ، كلٌّ منهما قابلةٌ للسحبِ وحدَها ──────────────
create table if not exists network_endorsements (
  endorser_identity_id   uuid not null references trust_person(identity_id) on delete cascade,
  subject_identity_id    uuid not null references trust_person(identity_id) on delete cascade,
  endorser_consented_at  timestamptz not null default now(),
  subject_consented_at   timestamptz,
  endorser_revoked_at    timestamptz,
  subject_revoked_at     timestamptz,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now(),
  primary key (endorser_identity_id, subject_identity_id),
  constraint network_endorsements_distinct check (endorser_identity_id <> subject_identity_id)
);
create index if not exists idx_endorsements_subject on network_endorsements (subject_identity_id);

-- ── الرحلات: صفٌّ لكلِّ علاقةِ تنفيذٍ يُغذّيهِ حدثٌ من MOVE (لا قراءةً من قاعدته) ────
create table if not exists trust_engagement (
  a_identity_id uuid not null references trust_person(identity_id) on delete cascade,
  b_identity_id uuid not null references trust_person(identity_id) on delete cascade,
  completed     integer not null default 0 check (completed >= 0),
  active        integer not null default 0 check (active >= 0),
  updated_at    timestamptz not null default now(),
  primary key (a_identity_id, b_identity_id),
  constraint trust_engagement_distinct check (a_identity_id <> b_identity_id)
);

-- ── الشواهد: رمزٌ ممحوٌّ لا يُعادُ إصدارُه ولا يدلُّ على أحد ─────────────────────
create table if not exists wasla_code_tombstones (
  wasla_code  text primary key,
  erased_at   timestamptz not null default now()
);

-- ── التراجع ─────────────────────────────────────────────────────────────────
-- drop table if exists wasla_code_tombstones, trust_engagement, network_endorsements,
--   circle_consent_log, circle_members, circles, network_relationships, trust_person;
