# سياسةُ الاختبارِ في Trust

## ١. الطبقات

| الطبقة | الملفّات | تحتاجُ قاعدة؟ |
| --- | --- | --- |
| المجال (WSL، WQ1، المتّجهاتُ المشتركةُ مع Core) | `tests/wasla-code.test.ts` | لا |
| القواعد (المستويات، الحدود، No Block Oracle، التزكيات) — **مجموعةُ مطابقة** | `tests/conformance/trust-levels.test.ts`، `tests/conformance/trust-commands.test.ts` | تُشغَّلُ على الذاكرةِ دائماً، وعلى PostgreSQL حينَ توجدُ القاعدة |
| بطاقتي ورمزُ QR: الإصدار، المسحُ من شخصٍ آخر، التدويرُ يُبطِلُ القديم، وضعُ «بلا توقيع»، والسائلُ غيرُ النشط | `tests/conformance/card.test.ts` | على المخزنين |
| بطاقتي عبرَ HTTP: `401`، الرؤوس، SVG بلا `<script`، التدويرُ عبرَ الأوامر، `503` بلا سرّ، `409` | `tests/card-http.test.ts` | لا |
| **الرحلةُ المرجعيّةُ (TM-2) عبرَ HTTP:** دعوةٌ ← قبولٌ ← بطاقةٌ ← تزكيةٌ ← عرضُها ← تقييدٌ ← مغادرةٌ ← حظر، بلا أيِّ قاعدةِ منتجٍ آخر | `tests/conformance/journey-http.test.ts` | على المخزنين |
| التسابق: حدودُ الحصصِ تحتَ أوامرَ متزامنة (30 إنشاءً → 20، 25 دعوةً → 20) | `tests/conformance/concurrency.test.ts` | كذلك |
| HTTP (الحالاتُ والأشكال) | `tests/http.test.ts` | لا |
| الإقلاعُ والمصادقةُ التطويريّة (S-1) | `tests/boot.test.ts` | لا |
| صفحةُ التطويرِ (`GET /`): الخدمةُ بلا مصادقة، رؤوسُ CSP و`nosniff`، لا سكربتَ مضمَّناً، رفضُ كلِّ مسارٍ آخرَ (ومنها محاولةُ الخروجِ من المجلّد)، وغيابُها حينَ لا تُحقَن | `tests/web-page.test.ts` | لا |
| التسجيلُ التطويريُّ والبطاقةُ المحايدةُ عبرَ HTTP (S-8، H-3) | `tests/enrollment.test.ts` | لا |
| حارسُ الحياد: لا مفرداتِ Move في `src/` | `tests/vocabulary.test.ts` | لا |
| PostgreSQL (المخطّطُ وقيودُه والهجرات، وغيابُ أعمدةِ Move بعدَ `0002`) | `tests/pg/schema.test.ts` وغيرُه | **نعم** |
| مخزنُ PostgreSQL: تطابقٌ تامٌّ مع الذاكرةِ في سيناريو كامل، الإرجاعُ عندَ فشلِ أيِّ عبارة، Fail-Closed بلا قاعدة، تطابقُ العباراتِ بين رمزٍ مجهولٍ وحاظر (S-2)، التسجيلُ وشواهدُ الرموز | `tests/pg/store.test.ts` | **نعم** |

**مجموعةُ المطابقة (TR-3):** `tests/conformance/backends.ts` يعرّفُ مخزنين، و`conformance(name, fn)` يشغّلُ الاختباراتِ نفسَها
على كلٍّ منهما؛ PostgreSQL في مخطّطٍ مؤقّتٍ لكلِّ ملفٍّ مع تفريغِ الجداولِ لكلِّ عالَم. **فُحِصَت قوّتُها بطفرتين يدويّتين** (لم تُودَعا):
عكسُ ترتيبِ جهاتِ الاتّصالِ في `pg.ts` أفشلَ اختبارَ التطابق، وإزالةُ القفلِ الاستشاريِّ أفشلَت اختبارَي التسابق (22 بدلَ 20).

## ٢. التشغيل

المشغّل: **`vitest@4.1.12`** (منذ TR-1؛ يدعمُ Node 20 الذي يستخدمُه CI؛ `vitest@5` يتطلّبُ Node ≥ 22.12 فلم يُعتمَد بعد).

```bash
npm ci
npm run typecheck
npm test                                        # بلا قاعدة: اختباراتُ tests/pg تُتخطّى
DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/trust \
TRUST_REQUIRE_DATABASE=1 npm test               # مع قاعدة: لا تخطّي
node scripts/db-migrate.mjs up && node scripts/db-migrate.mjs status
node --test tools/doc-gate/                     # 57 اختباراً: المحرّك + المحقِّق المستقلّ + اتّساق البصمات
```

## ٣. قاعدةُ التخطّي

اختبارُ PostgreSQL **يُتخطّى بلا `DATABASE_URL`** كي يبقى `npm test` قابلاً للتشغيلِ بعدَ الاستنساخ مباشرة.
لكنْ في وظيفةِ CI «Verify against PostgreSQL» يُضبَطُ `TRUST_REQUIRE_DATABASE=1`، فيفشلُ اختبارٌ صريحٌ إن غابتِ
القاعدة: **التخطّي هناك فشل، لا نجاحٌ صامت.** وكلُّ ملفٍّ على القاعدةِ يعملُ في مخطّطٍ عشوائيٍّ يُحذَفُ بعدَه
(`tests/pg/harness.ts`)، فلا يلمسُ بياناتٍ أخرى.

## ٤. وظائفُ CI (`.github/workflows/ci.yml`)

| الوظيفة | ما تثبتُه |
| --- | --- |
| `Verify without a database` | typecheck + build + كلُّ الاختبارات بلا قاعدة + `npm audit --omit=dev --audit-level=high` + فحصُ أسرار |
| `Verify against PostgreSQL` | PostgreSQL 17 حقيقيّ: تطبيقُ الهجرات، حالتُها، ثمَّ كلُّ الاختباراتِ بلا تخطّي |
| `doc-gate` / `doc-gate-selftest` | بوّابةُ التوثيق (`docs/governance/GOVERNANCE.md`) |
