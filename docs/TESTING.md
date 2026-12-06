# سياسةُ الاختبارِ في Trust

## ١. الطبقات

| الطبقة | الملفّات | تحتاجُ قاعدة؟ |
| --- | --- | --- |
| المجال (WSL، WQ1، المتّجهاتُ المشتركةُ مع Core) | `tests/wasla-code.test.ts` | لا |
| القواعد (المستويات، الحدود، No Block Oracle، التزكيات) | `tests/trust-levels.test.ts`، `tests/trust-commands.test.ts` | لا (مخزنُ الذاكرة) |
| HTTP (الحالاتُ والأشكال) | `tests/http.test.ts` | لا |
| الإقلاعُ والمصادقةُ التطويريّة (S-1) | `tests/boot.test.ts` | لا |
| التسجيلُ التطويريُّ والبطاقةُ المحايدةُ عبرَ HTTP (S-8، H-3) | `tests/enrollment.test.ts` | لا |
| حارسُ الحياد: لا مفرداتِ Move في `src/` | `tests/vocabulary.test.ts` | لا |
| PostgreSQL (المخطّطُ وقيودُه والهجرات، وغيابُ أعمدةِ Move بعدَ `0002`) | `tests/pg/*.test.ts` | **نعم** |

## ٢. التشغيل

المشغّل: **`vitest@4.1.12`** (منذ TR-1؛ يدعمُ Node 20 الذي يستخدمُه CI؛ `vitest@5` يتطلّبُ Node ≥ 22.12 فلم يُعتمَد بعد).

```bash
npm ci
npm run typecheck
npm test                                        # بلا قاعدة: اختباراتُ tests/pg تُتخطّى
DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/trust \
TRUST_REQUIRE_DATABASE=1 npm test               # مع قاعدة: لا تخطّي
node scripts/db-migrate.mjs up && node scripts/db-migrate.mjs status
node --test tools/doc-gate/                     # اختباراتُ بوّابةِ التوثيق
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
