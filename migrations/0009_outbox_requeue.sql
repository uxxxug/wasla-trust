-- ============================================================================
-- الغرض: الخروجُ الموثَّقُ من حدثِ صادرٍ ميّت (`docs/EVENTS.md` §3.3). حتّى `0008` كانَ `dead_at` نهائيّاً بلا مخرج،
--   فحدثٌ ميّتٌ واحدٌ يحجبُ أحداثَ حسابِه اللاحقةَ إلى الأبد. هنا يُضافُ مخرجٌ واحدٌ لا غير: **إعادةُ الجدولة** بطلبِ
--   مشغّلٍ مسمّى وسببٍ مكتوب، في سجلٍّ إلحاقيّ. لا تخطّيَ ولا «قبولَ ثقب»: ذلك قرارُ مالكٍ لم يُتَّخذ.
--
-- ## ما تُنفِذُه القاعدةُ بنفسِها
--
-- 1. `trust_outbox_requeue`: إلحاقيٌّ (لا تعديلَ ولا حذفَ ولا تفريغ). الإدراجُ يُقبَلُ فقط حينَ يكونُ صفُّ التسليمِ
--    **ميّتاً الآن**، و`requested_at` بعدَ `dead_at`، و`attempts_at_requeue` يساوي محاولاتِه، ولا طلبَ سابقٌ معلَّقٌ
--    (أحدثُ من موتِه). السببُ 8 أحرفٍ على الأقلّ والمشغّلُ غيرُ فارغ.
-- 2. مشغّلُ `trust_outbox_delivery` (من `0008`) يُعدَّلُ في موضعٍ واحد: صفٌّ ميّتٌ يقبلُ تحديثاً واحداً **إن وُجِدَ طلبُ
--    إعادةٍ أحدثُ من موتِه وأقدمُ من المحاولة** — أي المحاولةَ التالية. بعدَها إمّا يعيشُ (إعادةٌ أو تسليم) وإمّا يموتُ ثانيةً بـ`dead_at`
--    أحدث، فيعودُ نهائيّاً حتّى طلبٍ جديد. المسلَّمُ يبقى نهائيّاً بلا استثناء، وبقيّةُ القواعدِ (المحاولاتُ +1، الزمنُ إلى
--    الأمام، لا حذف) كما هي.
--
-- ميزانيّةُ المحاولاتِ بعدَ الإعادةِ تُحسَبُ من `attempts_at_requeue` (في الشيفرة)؛ `attempts` نفسُه لا يُصفَّرُ أبداً.
-- لا تراجعَ آليّ: حذفُ الجدولِ يُسقِطُ سجلَّ القرارات؛ يُعادُ تعريفُ مشغّلِ `0008` يدويّاً.
-- ============================================================================

create table if not exists trust_outbox_requeue (
  id                  bigint generated always as identity primary key,
  event_id            uuid not null references trust_outbox_delivery(event_id),
  requested_at        timestamptz not null default now(),
  actor               text not null check (length(btrim(actor)) between 1 and 200),
  reason              text not null check (length(btrim(reason)) between 8 and 2000),
  attempts_at_requeue integer not null check (attempts_at_requeue >= 1),
  dead_at_requeue     timestamptz not null
);

create index if not exists trust_outbox_requeue_event on trust_outbox_requeue (event_id, requested_at desc);

create or replace function trust_outbox_requeue_admit() returns trigger
language plpgsql as $$
declare
  d trust_outbox_delivery%rowtype;
begin
  select * into d from trust_outbox_delivery where event_id = new.event_id for update;
  if not found then
    raise exception 'trust_outbox_requeue: no delivery record for %', new.event_id;
  end if;
  if d.dead_at is null then
    raise exception 'trust_outbox_requeue: only a dead event can be requeued (%)', new.event_id;
  end if;
  if new.requested_at <= d.dead_at then
    raise exception 'trust_outbox_requeue: requested_at must follow dead_at';
  end if;
  if new.attempts_at_requeue <> d.attempts or new.dead_at_requeue <> d.dead_at then
    raise exception 'trust_outbox_requeue: attempts_at_requeue/dead_at_requeue must match the delivery record';
  end if;
  if exists (select 1 from trust_outbox_requeue r where r.event_id = new.event_id and r.requested_at > d.dead_at) then
    raise exception 'trust_outbox_requeue: a requeue is already pending for %', new.event_id;
  end if;
  return new;
end;
$$;

drop trigger if exists trust_outbox_requeue_admit on trust_outbox_requeue;
create trigger trust_outbox_requeue_admit
  before insert on trust_outbox_requeue
  for each row execute function trust_outbox_requeue_admit();

create or replace function trust_outbox_requeue_append_only() returns trigger
language plpgsql as $$
begin
  raise exception 'trust_outbox_requeue is append-only';
end;
$$;

drop trigger if exists trust_outbox_requeue_append_only on trust_outbox_requeue;
create trigger trust_outbox_requeue_append_only
  before update or delete on trust_outbox_requeue
  for each row execute function trust_outbox_requeue_append_only();

drop trigger if exists trust_outbox_requeue_no_truncate on trust_outbox_requeue;
create trigger trust_outbox_requeue_no_truncate
  before truncate on trust_outbox_requeue
  for each statement execute function trust_outbox_requeue_append_only();

-- مشغّلُ `0008` نفسُه، مع استثناءٍ واحدٍ للميّتِ المُعادِ جدولتُه.
create or replace function trust_outbox_delivery_guard() returns trigger
language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'trust_outbox_delivery rows are never deleted';
  end if;
  if new.event_id is distinct from old.event_id then
    raise exception 'trust_outbox_delivery event_id is immutable';
  end if;
  if old.dead_at is not null and not exists (
       select 1 from trust_outbox_requeue r
        where r.event_id = old.event_id and r.requested_at > old.dead_at and r.requested_at < new.last_attempt_at) then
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
