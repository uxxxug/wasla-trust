# سجلُّ المعرّفاتِ التقنيّةِ القديمة (Legacy Identifiers)

> **القاعدة (توجيهُ المالك 2026-12-12):** الأسماءُ الحاليّة: WASLA، WASLA Core، WASLA Market، WASLA Move Pro، WASLA Trust، WASLA Tools.
> «Ceezr» لم يعُد اسمَ Move Pro، و«SkyOSV10» لم يعُد اسمَ Market. تُصحَّحُ كلُّ تسميةٍ ظاهرةٍ للمستخدمِ أو في الوثائق؛ أمّا المعرّفاتُ
> التقنيّةُ (حزم، مسارات، مفاتيحُ بيانات، أسماءُ خدمات، متغيّراتُ بيئة، أسماءُ قواعد) فلا تُكسَر — تُسجَّلُ هنا بسببِ بقائها وأثرِ تغييرِها.

**مسحُ 2026-12-12:** `rg -i "ceezr|skyos"` على كلِّ الملفّاتِ المتعقَّبة: إصابةٌ واحدة (`docs/PROVENANCE.md`، صُحِّحَت إلى «اسمٌ سابق»).
لا «SkyOSV10» في المستودع. كلمةُ «Move» في الشيفرةِ والاختبارات تعني **Move القديم** (`waslah-move`) مصدرَ النقل (حارسُ المفردات
`tests/vocabulary.test.ts`)، لا WASLA Move Pro.

| المعرّف | أين | المعنى الحاليّ | لماذا يبقى | أثرُ تغييره |
| --- | --- | --- | --- | --- |
| `@wasla/trust` | `package.json` `name` | حزمةُ WASLA Trust | خاصّةٌ (`private: true`)، غيرُ منشورة؛ الحروفُ الصغيرةُ عُرفُ npm | لا أثرَ خارجيّ؛ لا حاجة |
| `wasla-trust` | اسمُ المستودع، `service_name` في Core، `system` في `account_link`، `subscriber` في اشتراكاتِ الأحداث | WASLA Trust | معرّفُ تكاملٍ مسجَّلٌ في `wasla-core:contracts/registry.json` وفي بياناتِ Core | يكسرُ بياناتِ اعتمادِ الخدمةِ والاشتراكاتِ والسجلّ |
| `wasla-move` | قيمةُ `system` في Core (`account_link`) | حساباتُ WASLA Move Pro | قيمةٌ مُعرَّفةٌ في Core (ADR 0027) — مالكُها Core | قرارٌ لـCore؛ Trust لا يستعملُها |
| `trust_person.identity_id` | `migrations/0001_trust_schema.sql` وكلُّ المخازن | حتى TR-8: معرّفُ الهويّةِ كما يصلُ من المصادقة (هويّةُ Core في وضعِ TR-6)؛ بعدَ TR-8: **معرّفُ حسابِ Trust** (ADR 0001) | إعادةُ تسميةِ عمودٍ مفتاحيٍّ تكسرُ كلَّ المفاتيحِ الأجنبيّةِ والمخازنِ وفحصَ تباعدِ المخطّط (`tools/schema-drift/tables.json`) | هجرةُ expand-and-contract إن لزمت؛ لا حاجةَ الآن |
| `wasla_code` (`WSL-XXXX-XXXX-C`) و`WQ1` | `src/domain/` | المعرّفُ العامُّ ورمزُ QR | صيغةٌ مشتركةٌ مع Core (ADR 0021) بمتّجهاتِ اختبار | يكسرُ كلَّ بطاقةٍ ورمزٍ مطبوع |
| `WASLA_QR_SECRET` | متغيّرُ بيئة | سرُّ توقيعِ QR | اسمٌ مشترك؛ الحروفُ الكبيرةُ عُرف | يكسرُ النشر |
| `CORE_BASE_URL`، `CORE_EVENT_SIGNING_SECRET(_PREVIOUS)`، `CORE_TIMEOUT_MS` | متغيّراتُ بيئة | تكاملُ Core | أسماءٌ صحيحةٌ اليوم | — |
| `TRUST_DEV_AUTH`، `TRUST_WEB_DIR`، `TRUST_REQUIRE_DATABASE` | متغيّراتُ بيئة | وضعُ التطوير والصفحةُ والاختبار | أسماءٌ صحيحةٌ اليوم | — |
| `trust` | اسمُ قاعدةِ CI (`postgresql://…/trust`) | قاعدةُ WASLA Trust | محلّيّةٌ عابرة | — |
| `network_*`، `circles`، `circle_*` | جداولُ منقولةٌ من Move القديم | شبكةُ الثقةِ في Trust | أسماءٌ محايدةٌ؛ يقارنُها فحصُ التباعدِ بنسخِ Core وMove القديم | تكسرُ فحصَ التباعدِ والمخازن |
| `uxxxug/waslah-move` | `ci.yml` (مصدرُ فحصِ التباعد)، `PROVENANCE.md` | Move القديم — أرشيفٌ فقط | مرجعٌ تاريخيٌّ للقراءة؛ **لا يُعدَّل** | — |
| `uxxxug/ceezr` | `PROVENANCE.md` | اسمٌ سابقٌ لـ`waslah-move` | سجلٌّ تاريخيٌّ مُعلَّم «اسمٌ سابق» | — |
