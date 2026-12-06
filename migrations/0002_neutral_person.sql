-- ============================================================================
-- الغرض: نموذجُ شخصٍ محايدٌ (TR-2، HANDOVER_AUDIT H-3).
--
-- `0001` نسخَ من Move أعمدةً لا يملكُها Trust: الدورَ (`rider`/`driver`) وتوثيقَ السائقِ ونوعَ
-- المركبةِ والتقييمَ والمدينة. هذه حقائقُ Move، ونسخُها هنا يجعلُ Trust مالكاً ثانياً لكلماتٍ
-- لا يعرّفُها. تُزالُ، ويُضافُ مكانَها ما يملكُه Core فعلاً ويحتاجُه Trust: حالةُ توثيقِ الهويّة
-- (تُغذّى من `core.identity.verified`؛ الاستهلاكُ نفسُه TR-6، والحدثُ مسجَّلٌ في Core بلا TRUST
-- مستهلِكاً بعد).
--
-- لا تُعدَّلُ `0001`: الهجرةُ المطبَّقةُ ثابتة (`scripts/db-migrate.mjs` يرفضُ تغييرَ بصمتِها).
-- لا بياناتَ تُفقَدُ في أيِّ بيئةٍ مشتركة: لا بيئةَ مشتركةً طُبِّقت عليها `0001`.
-- ============================================================================

alter table trust_person
  drop column if exists role,
  drop column if exists driver_verified,
  drop column if exists vehicle_type,
  drop column if exists rating_average,
  drop column if exists rating_count,
  drop column if exists city_id,
  drop column if exists city_name_ar,
  drop column if exists city_name_en;

alter table trust_person
  add column if not exists identity_verified boolean not null default false;

comment on column trust_person.identity_verified is
  'هل وثّقَ Core هويّةَ هذا الشخص؟ إسقاطٌ لحقيقةٍ يملكُها Core؛ Trust لا يوثّقُ أحداً.';
comment on table trust_person is
  'شخصٌ كما تعرفُه الثقة: معرّفُ Core ومعرّفُه العامُّ واسمُ العرضِ وحالةُ توثيقِ هويّته. لا دورَ ولا مدينةَ ولا تقييم.';

-- ── التراجع ─────────────────────────────────────────────────────────────────
-- لا تراجعَ آليّ: الأعمدةُ المحذوفةُ مفرداتُ Move ولا تعودُ إلى Trust.
