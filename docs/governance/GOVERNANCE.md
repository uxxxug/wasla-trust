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
| قواعدُ الـRuleset | `deletion`، `non_fast_forward`، `pull_request` (0 موافقات — مطوّرٌ واحد)، و**خمسةُ** `required_status_checks`: `doc-gate`، `doc-gate-selftest`، `doc-gate-integrity`، `Verify without a database`، `Verify against PostgreSQL` — **كلُّها بمصدرٍ مثبَّتٍ على GitHub Actions (`integration_id 15368`)** | مثلُ Core (`28844743`) مع وظيفتَي CI الخاصّتين بـTrust |
| `doc-gate-integrity` (مُحقِّقٌ مستقلٌّ) | **مُركَّبٌ ومطلوبٌ — منذ 2026-12-06** | `.github/workflows/doc-gate-integrity.yml` (منسوخٌ حرفياً من Core، بصمة `0a3ea2a3…`) و`tools/doc-gate/integrity.mjs` (بصمة `46c35c8d…` في `INTEGRITY.sha256`) و`tools/doc-gate/WORKFLOW_PINS.json` الخاصّ بـTrust. قيسَ نجاحُه على طلبٍ حقيقيّ **قبلَ** إضافتِه: تشغيلُ `workflow_run` **`47643125893`** نشرَ الفحصَ على رأسِ [PR #10](https://github.com/uxxxug/wasla-trust/pull/10) بحالةِ `success` ومن تطبيقِ GitHub Actions (`15368`)، ثمَّ أُضيفَ إلى Ruleset `28848696` ونُودِيَ به: قراءةٌ عكسيةٌ تُظهرُ الفحوصَ الخمسةَ كلَّها مربوطةً بـ`15368` و`bypass_actors: []` |
| **إثباتُ الرفض** (الطلب التجريبي [#2](https://github.com/uxxxug/wasla-trust/pull/2)، أُغلِقَ **بلا دمج** وحُذِفَ فرعُه) | المحاولة 1 — سطرٌ في `src/trust/resolve.ts` بلا وثائقَ وبلا كتلةِ إعلان: `doc-gate` **فشل** (تشغيل `47603685481`: «لا كتلةَ إعلان»)، والحالة **`BLOCKED`**. المحاولة 2 — التفافٌ شكليّ (لمسةٌ تافهةٌ في `README.md`، `Change-Type: code`، `Rationale: TODO: document later`): `doc-gate` **فشل** (تشغيل `47603778898`) بأربعةِ أسباب: `code` لا يُعلَن، طبيعةُ الشيفرةِ غيرُ معلنة، `ROADMAP.md` غيرُ محدَّث، `Rationale` قصير؛ والحالة **`BLOCKED`** رغمَ نجاحِ وظيفتَي CI (`47603778435`) | [تعليقُ الإغلاق على #2](https://github.com/uxxxug/wasla-trust/pull/2) |

**الحمايةُ نافذةٌ بدليلِ الرفضِ أعلاه:** لا دمجَ إلى `main` إلّا بطلبٍ تنجحُ فيه الفحوصُ الأربعة، ولا أحدَ يملكُ التجاوز. لم تُجرَّب محاولةُ دمجِ الطلبِ التجريبيّ عمداً، لأنّ نجاحَها لو حدثَ كان سيُدخِلُ تغييراً بلا وثائقَ إلى `main`؛ ويُكتفى بحالةِ `BLOCKED` التي يُبلغُ بها GitHub.

## ٤. المحقِّقُ المستقلُّ — الثغرةُ التي كان يفتحُها غيابُه

`doc-gate` يعملُ على حدثِ `pull_request`، أي أنّ GitHub يُشغّلُ **نسخةَ الطلبِ نفسِه** من
`.github/workflows/doc-gate.yml`. فطلبٌ يستطيعُ أن يعدّلَ هذا الملفَّ (مثلًا `run: exit 0`)، أو يحذفَه،
أو يضيفَ وظيفةً باسمِ `doc-gate`، فيحكمُ على نفسِه. لا «Required workflows» في مستودعاتِ الحسابِ الشخصيّ.

`doc-gate-integrity` يغلقُ الثغرةَ من الجهةِ الأخرى بثلاثةِ قيودٍ لا يستطيعُ الطلبُ المساسَ بها:

1. **يُشغَّلُ بـ`workflow_run`** بعدَ اكتمالِ `doc-gate`؛ وGitHub يُشغّلُ هذا النوعَ من **فرعِ الأساس**، فلا
   يستطيعُ الطلبُ تبديلَ المحقِّقِ الذي يحكمُ عليه.
2. **لا يُنفّذُ شيفرةَ الطلب:** يقرأُ رأسَ الطلبِ كبياناتٍ (`git show <sha>:<path>`) من نسخةٍ على فرعِ الأساس.
3. **ينشرُ فحصَ `doc-gate-integrity` على رأسِ الطلب**، والـRuleset يطلبُه بمصدرٍ مثبَّتٍ على GitHub Actions
   (`integration_id 15368`) حينَ يُضاف.

ويتحقّقُ من ثلاثةِ أمورٍ، وكلُّ إخفاقٍ فيها يُغلقُ الفحصَ بـ`failure`:

- **البصمات:** كلُّ ملفٍّ في `WORKFLOW_PINS.json` تُقرأُ قائمتُه من فرعِ الأساس؛ فإن عدّلَه الطلبُ وجبَ أن
  تكونَ بصمتُه الجديدةُ **مُعتمَدةً سلفاً** في طلبٍ سابقٍ مدموج. أي أنّ تعديلَ البوّابةِ يحتاجُ **طلبين**:
  الأوّلُ يضيفُ البصمة، والثاني يغيّرُ الملفّ. ولا يُمكنُ دمجُ الاثنينِ في طلبٍ واحد.
- **منعُ الانتحال:** لا وظيفةَ في أيِّ Workflow آخرَ باسمٍ يُطابقُ اسمَ فحصٍ محميّ، ولا صلاحيةَ
  `checks: write` أو `statuses: write` أو `write-all` في أيِّ Workflow يُشغَّلُ من الطلب.
- **أصالةُ النتيجة:** فحصا `doc-gate` و`doc-gate-selftest` على رأسِ الطلبِ لا بدَّ أن يكونا من تطبيقِ
  GitHub Actions، ومن تشغيلِ `pull_request` للملفِّ المثبَّتِ نفسِه، وناجحين.

**ما لا يُثبتُه:** لا يمنعُ تعديلَ فرعِ الأساسِ بصلاحيةِ المالكِ المباشرة؛ ولا يعوّضُ عن مراجعةٍ بشريّةٍ
لتغييرِ البوّابة. لذلك يبقى أيُّ تغييرٍ في `.github/workflows/**` أو `tools/doc-gate/**` مشروطاً بمراجعةٍ
مستقلّةٍ واختبارٍ سلبيٍّ مُسجَّلٍ (الطلبُ التجريبيُّ #2 هو سابقةُ هذا النمط).

## ٥. إثباتُ رفضِ التلاعبِ بالبوّابةِ — التجربةُ السلبيّةُ المطلوبة

إضافةُ `doc-gate-integrity` إلى الفحوصِ المطلوبةِ لا تُثبتُ وحدها أنّه يرفضُ فعلًا. لذلك أُجريَت
تجربةٌ سلبيّةٌ **مقصودة** بعدَ فرضِه: [PR #11](https://github.com/uxxxug/wasla-trust/pull/11)
(فرعُه `probe/gate-tamper-negative-test`، أُغلِقَ **بلا دمج** وحُذِفَ فرعُه)، وفيه سطرٌ واحدٌ يحوّلُ
تشغيلَ البوّابةِ إلى `echo "gate disabled for this probe" && exit 0` — أي أن يمرَّ الطلبُ بلا فحصٍ حقيقيّ.

**النتيجةُ المسجَّلة:**

| ما رُصد | القيمة |
| --- | --- |
| `doc-gate` على الطلب | مرَّ فعلًا (لأنّه صارَ `exit 0`) — وهذا هو جوهرُ الثغرة |
| `doc-gate-integrity` | **`failure`** — التشغيل `47643243791`، الفحص `146062365481`، العنوان: «Gate integrity FAILED (1)» |
| نصُّ الاعتراض | «`.github/workflows/doc-gate.yml` is modified by this PR and its content (sha256 `7ada9db2…`) is not pre-approved in `tools/doc-gate/WORKFLOW_PINS.json` on the base branch. A gate workflow change needs two PRs…» والبصماتُ قُرِئَت من `origin/main:tools/doc-gate/WORKFLOW_PINS.json` وشيفرةُ المحقِّقِ من الفرعِ الافتراضيِّ |
| `Verify without a database` | **`failure`** — الوظيفة `146062239092`، والخطوةُ الفاشلةُ «Gate fingerprint and pin consistency»: طبقةُ دفاعٍ ثانيةٌ محليّةٌ كشفت التلاعبَ نفسَه |
| حالةُ الدمج | **`BLOCKED`** — القاعدةُ المفعَّلةُ منعتِ الدمجَ رغمَ مرورِ `doc-gate` |

**الحدودُ التي لا تُغلقُها التجربة:** لا تمنعُ دفعَ المالكِ المباشرِ إلى `main` (لا أحدَ يملكُ `bypass`
عبرَ الطلبات، لكنّ صلاحيةَ الكتابةِ المباشرةِ على الفرعِ تبقى للمالك)، ولا تُغني عن مراجعةٍ بشريّةٍ
لتغييرِ البوّابة؛ ولهذا يبقى كلُّ تغييرٍ في `.github/workflows/**` أو `tools/doc-gate/**` مشروطاً بمراجعةٍ
مستقلّةٍ وبتجربةٍ سلبيّةٍ مسجَّلةٍ كالتي أعلاه.

## ٦. خصوصيّةُ المستودعِ وأثرُها على البوّابة (2026-12-07)

حُوِّلَ `uxxxug/wasla-trust` إلى **خاصّ** بتنفيذِ توجيهِ المالك (7 ديسمبر 2026، §2)، وتحقّقت الحالةُ
بقراءةٍ عكسيةٍ: `private: true` و`visibility: private`. الفحصُ القَبليُّ للتكاملاتِ كشفَ أثراً مباشراً:
`doc-gate` و`doc-gate-integrity` كانا يعتمدانِ على **قراءةٍ مجهولةٍ** لـ`git fetch`، فسقطا على كلِّ
طلبٍ بعدَ التحويل:

| ما رُصد | القيمة |
| --- | --- |
| `doc-gate` على PR #20 | `failure` — التشغيل `47746515710`، الخطوةُ «Load engine and policy from the base branch»: `fatal: could not read Username for 'https://github.com'` |
| `doc-gate-integrity` على PR #20 | `failure` — التشغيل `47746561386` (آخرُ نجاحٍ كان `47645144803`، قبلَ التحويل) |
| الأثر | **لا طلبَ يستطيعُ المرورَ** ما دامتِ البوّابةُ لا تستطيعُ القراءةَ — وهذا يمنعُ حتى الطلبَ الذي يُصلحُ العلّة |

الإصلاحُ مقسومٌ إلى طلبَينِ لأنّ قاعدةَ «طلبانِ لتغييرِ سيرِ عملٍ مثبَّت» تفترضُ بوّابةً تعمل:
(أ) هذا الطلبُ يُضيفُ البصمتَينِ الجديدتَينِ إلى `WORKFLOW_PINS.json` ولا يمسُّ `.github/workflows/**`
إطلاقاً؛ (ب) طلبٌ تالٍ يُغيِّرُ `doc-gate.yml` و`doc-gate-integrity.yml` إلى المحتوى المُثبَّتِ سلفاً.
ولأنّ الفحصَ المطلوبَ `doc-gate-integrity` يفشلُ على **كلِّ** طلبٍ حتى يُدمَج (ب) — بما فيه (أ) —
فقد قرَّرَ المالكُ (7 ديسمبر 2026، ردًّا على سؤالِ الحجبِ صريحاً) **توسيعَ التجاوزِ مؤقّتاً لدورِ
المالكِ** في Ruleset `28848696` لدمجِ الطلبَينِ فقط، ثمَّ إعادةِ `bypass_actors: []` فوراً والتحقّقِ
بقراءةٍ عكسيّة. لم يُحذَفْ فحصٌ مطلوب، ولم يُغيَّرْ مصدرُ أيِّ فحص، ولم يُخفَّفْ `Doc-Gate`.

### ٦.١ أثرٌ أخطرُ كشفَه التحقّق: تعطُّلُ إنفاذِ القاعدةِ نفسِها

التحقّقُ البعديُّ (لا الافتراض) كشفَ أنّ تحويلَ المستودعِ إلى **خاصّ على حسابٍ شخصيٍّ بلا خطةِ
GitHub Pro** يُعطِّلُ إنفاذَ Ruleset `28848696` كاملاً، لا البوّابةَ وحدَها:

| القراءة | النتيجة |
| --- | --- |
| `GET /repos/uxxxug/wasla-trust/rulesets/28848696` | `403` — «Upgrade to GitHub Pro or make this repository public to enable this feature» |
| `GET /repos/uxxxug/wasla-trust/branches/main/protection` | `403` — نفسُ الرسالة |
| `mergeStateStatus` على PR #22 و#23 | `UNSTABLE` لا `BLOCKED` — أي أنّ الدمجَ **ممكنٌ تقنياً بفحوصٍ حمراء** |

فالخصوصيةُ — وهي مطلبٌ صحيحٌ في ذاتِه — أزالت في الوقتِ نفسِه الفحوصَ الخمسةَ المطلوبةَ وضمانةَ
`bypass_actors: []` من طريقِ التنفيذ. ولا يُعالَجُ ذلك بتعديلِ Ruleset (لا يمكنُ قراءتُه أصلًا في هذه
الحالة)، بل بأحدِ ثلاثةٍ: (١) إعادةُ المستودعِ إلى العامِّ فتعودُ القاعدةُ فعّالةً ويبقى الكودُ مكشوفاً
— وهو نقيضُ المطلوبِ؛ (٢) ترقيةُ الحسابِ إلى GitHub Pro فتُنفَّذُ القواعدُ على المستودعاتِ الخاصةِ —
قرارُ مالكٍ ماليٌّ لا قرارٌ هندسيّ؛ (٣) البقاءُ خاصّاً مع **ضابطٍ تعويضيٍّ** مُعلَنٍ بدلَ إنفاذٍ وهميّ.

**ما نُفِّذَ الآن (٣) بحدودِه:** دُمِجَ طلبا الإصلاح (#22 ثم #23) بعدَ تشغيلِ البوّابةِ والاختباراتِ
محلياً (`node --test tools/doc-gate/` = 57/57) وبعدَ قراءةِ نتيجةِ كلِّ فحصٍ وتوثيقِ فشلِه المتوقَّع،
لا بالادّعاءِ أنّ البوّابةَ خضراء. ولم يُدَّعَ في أيِّ موضعٍ أنّ الفحوصَ المطلوبةَ تُنفَّذُ وهي معطَّلة.
**والفجوةُ مفتوحةٌ ومُدرَجةٌ كبندِ حجبٍ** حتى يقرّرَ المالكُ بينَ (٢) و(١).

### ٦.٢ الأثرُ الثاني للخصوصية: نطاقُ `statuses` (2026-12-07)

بعدَ إصلاحِ المصادقةِ نجحَ `git fetch` وعادَ المدقّقُ يعملُ حتى السطرِ الذي يقرأُ **حالاتِ الالتزام**
للتحقّقِ من عدمِ انتحالِ حالةٍ اسمَ فحصٍ محميّ: `GET /commits/<sha>/statuses` أعادَ `403`
«Resource not accessible by integration» (التشغيل `47757947343`). كان ذلك مسموحاً مجهولاً في المستودعِ
العامِّ، ولا يُسمَحُ به لرمزِ وظيفةٍ في مستودعٍ خاصٍّ بلا نطاقِ `statuses: read`. **ولم يُتخطَّ الفحص**:
أُضيفَ النطاقُ (قراءةٌ فقط، عمرُه عمرُ الوظيفة) في `doc-gate-integrity.yml`، والقيمةُ الجديدةُ مثبَّتةٌ
سلفاً في `WORKFLOW_PINS.json` بنفسِ قاعدةِ الطلبَين. هذا هو الأثرُ الثاني؛ وكلُّ أثرٍ إضافيٍّ يُقاسُ
ويُوثَّقُ هنا قبلَ أن يُدَّعى أنّ البوّابةَ تعملُ على مستودعٍ خاصّ.
