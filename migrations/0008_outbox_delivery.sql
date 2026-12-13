-- ============================================================================
-- الغرض: ناقلُ صادرِ Trust إلى Core (`POST /v1/events`). حالةُ التسليمِ في جدولٍ مستقلّ، فيبقى `trust_outbox`
--   إلحاقيّاً كما هو (التحديثُ الوحيدُ فيه ختمُ `published_at` مرّةً)، ويُضافُ إليه تسلسلٌ يرتّبُ أحداثَ الكيانِ الواحد.
--
-- ## ما تُنفِذُه القاعدةُ بنفسِها
--
-- 1. `trust_outbox.seq`: ترتيبٌ كلّيٌّ للإدراج. أحداثُ الحسابِ الواحدِ سلسلة (`previous_level` كلِّ حدثٍ هو `level`
--    سابقِه)، فالناقلُ يسلّمُها بالترتيبِ ولا يتخطّى حدثاً لم يُسلَّم.
-- 2. `trust_outbox_delivery`: صفٌّ لكلِّ حدثٍ جرّبَ الناقلُ تسليمَه. المحاولاتُ تزيدُ واحداً في كلِّ كتابة؛
--    `dead_at` نهائيٌّ (لا يُعادُ حيّاً بالتحديث)، ولا حذف. حدثٌ ميّتٌ يُوقِفُ أحداثَ كيانِه اللاحقةَ حتّى قرارٍ
--    تشغيليٍّ موثَّق (`docs/EVENTS.md` §3.2) — لا تخطّيَ صامتاً لحلقةٍ من السلسلة.
-- 3. لا يُخزَّنُ جسمُ ردِّ Core: رمزُ النتيجةِ وحالةُ HTTP فقط.
--
-- لا تراجعَ آليّ: حذفُ الجدولِ يُسقطُ سجلَّ المحاولات، والعمودُ `seq` يُحذَفُ بـ`alter table … drop column`.
-- ============================================================================

alter table trust_outbox add column if not exists seq bigint generated always as identity;
create unique index if not exists trust_outbox_seq on trust_outbox (seq);
create index if not exists trust_outbox_entity_seq on trust_outbox (entity_id, seq);

create table if not exists trust_outbox_delivery (
  event_id         uuid primary key references trust_outbox(event_id),
  attempts         integer not null check (attempts >= 1),
  last_attempt_at  timestamptz not null,
  next_attempt_at  timestamptz,
  last_outcome     text not null check (last_outcome in ('retry', 'refused', 'rejected', 'delivered')),
  last_status      integer check (last_status is null or last_status between 100 and 599),
  dead_at          timestamptz,
  check (dead_at is null or next_attempt_at is null),
  check (dead_at is not null or last_outcome = 'delivered' or next_attempt_at is not null),
  check (last_outcome <> 'delivered' or (next_attempt_at is null and dead_at is null))
);

create index if not exists trust_outbox_delivery_due on trust_outbox_delivery (next_attempt_at) where dead_at is null and next_attempt_at is not null;

create or replace function trust_outbox_delivery_guard() returns trigger
language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'trust_outbox_delivery rows are never deleted';
  end if;
  if new.event_id is distinct from old.event_id then
    raise exception 'trust_outbox_delivery event_id is immutable';
  end if;
  if old.dead_at is not null then
    raise exception 'trust_outbox_delivery: a dead event is final';
  end if;
  if old.last_outcome = 'delivered' then
    raise exception 'trust_outbox_delivery: a delivered event is final';
  end if;
  if new.attempts <> old.attempts + 1 then
    raise exception 'trust_outbox_delivery attempts increase by exactly one (% -> %)', old.attempts, new.attempts;
  end if;
  if new.last_attempt_at < old.last_attempt_at then
    raise exception 'trust_outbox_delivery attempts move forward in time';
  end if;
  return new;
end;
$$;

drop trigger if exists trust_outbox_delivery_guard on trust_outbox_delivery;
create trigger trust_outbox_delivery_guard
  before update or delete on trust_outbox_delivery
  for each row execute function trust_outbox_delivery_guard();

create or replace function trust_outbox_delivery_no_truncate() returns trigger
language plpgsql as $$
begin
  raise exception 'trust_outbox_delivery is append-only';
end;
$$;

drop trigger if exists trust_outbox_delivery_no_truncate on trust_outbox_delivery;
create trigger trust_outbox_delivery_no_truncate
  before truncate on trust_outbox_delivery
  for each statement execute function trust_outbox_delivery_no_truncate();
