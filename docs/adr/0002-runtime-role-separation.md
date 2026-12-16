# ADR 0002 (Trust) — دورُ هجرةٍ مالكٌ ودورُ تشغيلٍ أدنى، وكلاهما غيرُ خارق

- **الحالة:** مقترَح (ينتظرُ مراجعةَ `xuuux-voox`؛ التفعيلُ على أيِّ مضيفٍ إجراءُ مالك)
- **التاريخ:** 2026-12-16
- **السياق:** توجيهُ المالكِ §10–§11 (فصلُ دورِ الهجرةِ عن دورِ التشغيل)؛ النهجُ نفسُه في Core (طلب `waslah-app/core#149`، F-17d)
- **الملفّات:** `deploy/postgres/trust-roles.sql` · `tests/pg/runtime-roles.test.ts` · `deploy/postgres/README.md` · `docs/SECURITY.md` S-17

## السياق (حقيقةٌ من `main` `128647b`)

- لا دورَ في المستودع: `deploy/systemd/README.md` يكتبُ `DATABASE_URL=postgres://…/wasla_trust` ولا يقولُ أيَّ دور، وCI
  (`.github/workflows/ci.yml`، وظيفةُ «Verify against PostgreSQL») يتّصلُ بـ`postgres` الخارق للهجرةِ والاختبارِ معًا.
- السجلّاتُ الإلحاقيّة (`trust_verification_decision`، `trust_verification_access`، `trust_outbox`، `trust_outbox_delivery`،
  `trust_outbox_requeue`) يحرسُها زنادٌ يرفضُ `update/delete/truncate`. **المالكُ** يُطفئُ الزنادَ (`ALTER TABLE … DISABLE TRIGGER`)
  ويُفرِّغُ ويحذف، و**الخارقُ** يتجاوزُه كلَّه بـ`SET session_replication_role = replica`. فخادمٌ يتّصلُ بالمالكِ أو بالخارقِ
  لا تحميه تلك الحرّاس.
- لا شيفرةَ تشغيلٍ تحتاجُ `DDL`: `rg -n -i "create (temp|table)|alter table|truncate" src` لا يجدُ شيئًا، والهجرةُ
  في `scripts/db-migrate.mjs` وحدَه. ولا `RLS` في أيِّ هجرة، فلا حاجةَ إلى `BYPASSRLS`.

## القرار

| الدور | يستعملُه | يملك | يستطيع |
|---|---|---|---|
| `wasla_trust_owner` (`NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`) | `scripts/db-migrate.mjs` وحدَه | القاعدةَ والمخطّطَ `public` وكلَّ كائنٍ لـTrust | ما يستطيعُه مالك؛ **ولا** `session_replication_role` |
| `wasla_trust_app` (السابقُ نفسُه + `NOINHERIT`) | الخادم (`dist/http/main.js`) وكلُّ أداةٍ في `dist/ops/` | **لا شيء** | `SELECT/INSERT/UPDATE/DELETE` على الجداول، `USAGE/SELECT` على التسلسلات، `CONNECT`؛ و`SELECT` وحدَه على سجلِّ الهجرات |

- السكربتُ `deploy/postgres/trust-roles.sql` يُشغَّلُ مرّةً بدورٍ خارق. **قابلٌ للإعادة**، ولا يحملُ كلمةَ مرور، وينقلُ إلى المالكِ ما يملكُه
  الخارقُ على مضيفٍ هُجِّرَ قبلَه.
- يسحبُ `CREATE` على `public` و`CREATE, TEMPORARY` على القاعدةِ من `PUBLIC`. والفرقُ عن Core#149 مقصود: هناك يُمنَحُ `TEMPORARY`
  لدورِ التشغيل، وهنا لا حاجةَ إليه.
- يُنشئُ سجلَّ الهجرات `trust_schema_migrations` بالتعريفِ نفسِه الذي في `scripts/db-migrate.mjs` كي يملكَه المالكُ ويقرأَه دورُ
  التشغيلِ ولا يكتبَه. لو حذفَ دورُ التشغيلِ صفوفَه لأعادَ المُهجِّرُ التالي تطبيقَ كلِّ شيء.
- المنحُ الافتراضيُّ `FOR ROLE wasla_trust_owner`: كلُّ جدولٍ أو تسلسلٍ تُنشئُه هجرةٌ قادمةٌ يصلُ إلى دورِ التشغيلِ بلا `GRANT`.
- التسلسلُ المملوكُ لعمود (`bigserial`) ينتقلُ مع جدولِه، ولا يُنقَلُ وحدَه. نقلُه وحدَه يرفضُه PostgreSQL حينَ يكونُ مالكُه مختلفًا.

## البدائلُ المرفوضة

1. **هجرةٌ رقمُها `0013` تُنشئُ الأدوار**: الهجرةُ تعملُ بدورِ المالكِ بعدَ الفصل، والمالكُ لا يملكُ `CREATEROLE` عن قصد. والأدوارُ
   على مستوى العنقود لا القاعدة. وفوقَ ذلك `0010`–`0012` محجوزةٌ في #90 و#92.
2. **مالكٌ يُسحَبُ منه `TRUNCATE`**: مستحيل؛ المالكُ يملكُه بالملكيّة.
3. **الزنادُ وحدَه**: لا يصمدُ أمامَ المالكِ ولا أمامَ الخارق (انظر السياق).
4. **كلمةُ المرورِ في السكربت**: سرٌّ في مستودعٍ عامّ.
5. **تشغيلُ الخادمِ بالمالك "مؤقّتًا"**: هو الحالُ الذي يُغلقُه هذا القرار.

## العواقب

- لا أثرَ على أيِّ مضيف: لا خادمَ ولا قاعدةَ إنتاجيّةَ لـTrust بعد (`deploy/systemd/README.md`). التفعيلُ في `deploy/postgres/README.md`.
- **الحدُّ الباقي:** المالكُ ما زالَ يُطفئُ زنادَ جداولِه بنفسِه، والاختبارُ يُثبِتُ ذلك صراحةً لئلّا يُقرأَ دليلًا على احتوائه. فالمالكُ
  يُستعمَلُ للهجرةِ وحدَها، ورابطُه لا يوضعُ في ملفِّ بيئةِ الخادم.
- `LOCK TABLE … IN ACCESS EXCLUSIVE MODE` ممكنٌ لدورِ التشغيلِ لأنّه يملكُ `UPDATE`؛ هذا خطرُ تعطيلٍ لا خطرُ سلامةِ بيانات.
- `tests/pg/runtime-roles.test.ts` يسقطُ إن عادَ لدورِ التشغيلِ `TRUNCATE` أو `TRIGGER` أو `CREATE` أو `TEMPORARY`، أو ملكَ كائنًا،
  أو صارَ أحدُ الدورَينِ خارقًا، أو فقدَ الخادمُ `DML` (الطفراتُ في `ROADMAP.md`).
