-- ============================================================================
-- الغرض: استهلاكُ `core.identity.verified` v1 الحقيقيّ (TR-7).
--
-- جدولان:
--   * `trust_inbound_event` — صندوقُ الوارد: كلُّ حدثٍ قَبِلَه Trust مرّةً واحدة، مفتاحُه `event_id`
--     (Core يسلّمُ at-least-once ويبقى المعرّفُ ثابتاً عبرَ المحاولاتِ والإحياء). يُحفَظُ sha256 للبايتاتِ
--     الموقَّعة لا الجسمُ نفسُه: يكفي لتمييزِ التكرارِ من تبديلِ حدثٍ مسجَّل، ولا يُخزَّنُ ما لا يلزم.
--   * `trust_identity_verification` — حالةُ التوثيقِ الدائمةُ كما أعلنَها Core، **بلا مفتاحٍ أجنبيٍّ** إلى
--     `trust_person`: الحدثُ يصلُ عندَ إنشاءِ الهويّةِ في Core، وقد يسبقُ وجودَ الشخصِ في Trust؛ فإن وصلَ
--     الشخصُ لاحقاً أخذَ حالتَه من هنا (المشغّلُ أدناه).
--
-- `trust_person.identity_verified` يبقى الإسقاطَ الذي تقرؤه البطاقة؛ يُحدَّثُ في معاملةِ الحدثِ نفسِها.
-- لا تراجعَ آليّ: حذفُ الجدولينِ يُسقطُ سجلَّ ما سلّمَه Core.
-- ============================================================================

create table if not exists trust_inbound_event (
  event_id      uuid primary key,
  event_type    text not null check (event_type ~ '^core\.[a-z_]+\.[a-z_]+$'),
  version       integer not null check (version >= 1),
  entity_id     uuid not null,
  occurred_at   timestamptz not null,
  body_sha256   text not null check (body_sha256 ~ '^[0-9a-f]{64}$'),
  outcome       text not null check (outcome in ('applied', 'stale')),
  received_at   timestamptz not null default now()
);
comment on table trust_inbound_event is
  'صندوقُ واردِ أحداثِ Core: حدثٌ واحدٌ لكلِّ event_id. sha256 للبايتاتِ الموقَّعة لا الجسم.';

create table if not exists trust_identity_verification (
  identity_id         uuid primary key,
  principal_id        uuid not null,
  status              text not null check (status in ('verified')),
  channel_type        text not null check (channel_type in ('telegram', 'phone', 'email', 'web', 'partner_api')),
  verified_at         timestamptz not null,
  source_event_id     uuid not null references trust_inbound_event(event_id),
  source_occurred_at  timestamptz not null,
  updated_at          timestamptz not null default now()
);
comment on table trust_identity_verification is
  'حالةُ توثيقِ الهويّةِ كما أعلنَها Core (core.identity.verified v1). Trust لا يوثّقُ أحداً؛ يحفظُ ما قالَه Core.';

-- شخصٌ يُنشأُ بعدَ وصولِ حدثِه يأخذُ الحالةَ الدائمة؛ لا يعتمدُ ذلك على تذكّرِ كاتبِ الإدخال.
create or replace function trust_person_verification_from_core() returns trigger
language plpgsql as $$
begin
  if exists (
    select 1 from trust_identity_verification v
     where v.identity_id = new.identity_id and v.status = 'verified'
  ) then
    new.identity_verified := true;
  end if;
  return new;
end;
$$;

drop trigger if exists trust_person_verification_from_core on trust_person;
create trigger trust_person_verification_from_core
  before insert on trust_person
  for each row execute function trust_person_verification_from_core();
