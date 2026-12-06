# حوكمةُ التغييرِ في Wasla Trust

> **القاعدةُ الحاكمة (ADR 0023 في Core):** لا يُدفَعُ عملٌ ولا يُدمَجُ دونَ تحديثِ وثائقِه **في الطلبِ نفسِه**.
> **المرجعُ الملزم:** [`wasla-core/docs/governance/DOCUMENTATION_RULE.md`](https://github.com/uxxxug/wasla-core/blob/main/docs/governance/DOCUMENTATION_RULE.md).
> هذه الوثيقةُ تصفُ تطبيقَها في هذا المستودع فقط، ولا تُعيدُ كتابتَها.

## ١. ما أُدخِلَ وكيف (TR-0)

| العنصر | المصدر | ملاحظة |
| --- | --- | --- |
| `tools/doc-gate/doc-gate.mjs` | منسوخٌ **حرفياً** من `wasla-core@2a26106` | `sha256 = 64ded7582f437a74ee8848ba4990bf4d1ca4799656dea55779cb5a14b308f59b` (`ENGINE.sha256`)؛ `doc-gate-selftest` يفشلُ إن اختلف |
| `tools/doc-gate/doc-gate.test.mjs` | منسوخٌ حرفياً | 27 اختبارَ محرّكٍ + سلامةُ السياسة + أمثلتُها الخمسة |
| `tools/doc-gate/README.md` | منسوخٌ مع سطرينِ محلّيّين (اسمُ سجلِّ الحالة، وذكرُ Trust بينَ المستودعات) | — |
| `tools/doc-gate/policy.json` | **خاصٌّ بـTrust** | انظر §٢ |
| `.github/workflows/doc-gate.yml` | منسوخٌ حرفياً من Core | `pull_request`، صلاحياتُ قراءة، المحرّكُ والسياسةُ من فرعِ الأساس؛ ومسارُ «التأسيس» يقبلُ الطلبَ الذي يُدخِلُ البوّابةَ أوّلَ مرّة |
| `.github/pull_request_template.md` | من Core، مع بندِ «أثر التغيير» مرتّباً لـTrust | — |
| `docs/governance/DOC_GATE_OVERRIDES.md` | من Core | لا استثناءات |

## ٢. سياسةُ Trust: التصنيفاتُ والوثائقُ المطلوبة

| التصنيف | المسارات | الوثيقةُ المطلوبة |
| --- | --- | --- |
| `contract-api` | `contracts/**`، `src/http/app.ts`، `src/http/routes/**` | `docs/API.md` |
| `contract-event` | `src/events/**` | `docs/EVENTS.md` |
| `data-migration` | `migrations/**`، `src/trust/store/pg*.ts`، `src/trust/store/db.ts`، `scripts/db-*.mjs` | `docs/DATA_MODEL.md` |
| `security` | `src/http/auth*`، `src/trust/qr.ts`، `src/domain/qr-token.ts` | `docs/SECURITY.md` أو `docs/adr/*.md` |
| `architecture` | `src/http/main.ts`، `src/trust/ports.ts`، `src/*/index.ts` | `docs/ARCHITECTURE.md` أو `docs/adr/*.md` |
| `ops-deploy` | `deploy/**`، `Dockerfile`، `docker-compose*.yml` | `docs/OPERATIONS.md` |
| `gates` | `.github/**`، `tools/**`، `scripts/check-*.mjs`، `vitest.config.ts`، `tsconfig*.json` | `tools/doc-gate/README.md` أو `docs/governance/*.md` أو `docs/TESTING.md` |
| `tests` (قابلٌ للاستثناء) | `tests/**` | `docs/TESTING.md` أو `docs/governance/*.md` |
| `dependencies` | `package.json`، `package-lock.json` | يُغطّى بـ`gates` أو `ops-deploy` |
| `code` (كشفٌ فقط) | `src/**`، `scripts/**`، `web/**` | يُعلَنُ بطبيعتِه الفعليّة؛ `product-behavior` ← `docs/*.md` |
| `internal` | — | `Doc-Exempt` صريح |

**سجلُّ الحالة (`ledger`):** `ROADMAP.md` — كلُّ تغييرٍ تنفيذيٍّ يحدّثُه، ولا يُحتسَبُ وحدَه توثيقاً.

## ٣. حالةُ التفعيل

| العنصر | الحالة | الدليل |
| --- | --- | --- |
| `doc-gate` + `doc-gate-selftest` | تعملُ على كلِّ طلب | طلبُ التأسيس TR-0 |
| CI: `Verify without a database`، `Verify against PostgreSQL` | تعملُ على كلِّ طلبٍ وعلى `main` | طلبُ التأسيس TR-0 |
| **Ruleset على `main`** | **مفعَّل** منذ 2026-12-06 — المعرّف **`28848696`** «Documentation gate (ADR 0023)»، الهدف `~DEFAULT_BRANCH`، `enforcement: active`، **`bypass_actors: []`** (`current_user_can_bypass: never`) | `gh api repos/uxxxug/wasla-trust/rulesets/28848696` |
| قواعدُ الـRuleset | `deletion`، `non_fast_forward`، `pull_request` (0 موافقات — مطوّرٌ واحد)، `required_status_checks`: `doc-gate`، `doc-gate-selftest`، `Verify without a database`، `Verify against PostgreSQL` | مثلُ Core (`28844743`) مع وظيفتَي CI الخاصّتين بـTrust |
| **إثباتُ الرفض** (الطلب التجريبي [#2](https://github.com/uxxxug/wasla-trust/pull/2)، أُغلِقَ **بلا دمج** وحُذِفَ فرعُه) | المحاولة 1 — سطرٌ في `src/trust/resolve.ts` بلا وثائقَ وبلا كتلةِ إعلان: `doc-gate` **فشل** (تشغيل `47603685481`: «لا كتلةَ إعلان»)، والحالة **`BLOCKED`**. المحاولة 2 — التفافٌ شكليّ (لمسةٌ تافهةٌ في `README.md`، `Change-Type: code`، `Rationale: TODO: document later`): `doc-gate` **فشل** (تشغيل `47603778898`) بأربعةِ أسباب: `code` لا يُعلَن، طبيعةُ الشيفرةِ غيرُ معلنة، `ROADMAP.md` غيرُ محدَّث، `Rationale` قصير؛ والحالة **`BLOCKED`** رغمَ نجاحِ وظيفتَي CI (`47603778435`) | [تعليقُ الإغلاق على #2](https://github.com/uxxxug/wasla-trust/pull/2) |

**الحمايةُ نافذةٌ بدليلِ الرفضِ أعلاه:** لا دمجَ إلى `main` إلّا بطلبٍ تنجحُ فيه الفحوصُ الأربعة، ولا أحدَ يملكُ التجاوز. لم تُجرَّب محاولةُ دمجِ الطلبِ التجريبيّ عمداً، لأنّ نجاحَها لو حدثَ كان سيُدخِلُ تغييراً بلا وثائقَ إلى `main`؛ ويُكتفى بحالةِ `BLOCKED` التي يُبلغُ بها GitHub.
