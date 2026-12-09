# تدقيقُ الاستلام — `wasla-trust` عندَ `9b9083e`

> **التاريخ:** 2026-12-06 · **المُستلِم:** مهندسُ منتجِ Trust · **النطاق:** المستودعُ كما وُجِد (التزامٌ واحد، 27 ملفّاً)
> **قاعدةُ هذه الوثيقة:** كلُّ ادّعاءٍ هنا مقيسٌ بأمرٍ مذكور، لا منقولٌ عن README.

## ١. ما شُغِّل وما نتج

| الفحص | الأمر | النتيجة |
| --- | --- | --- |
| التثبيت | `npm ci` | ناجح |
| فحصُ الأنواع | `npm run typecheck` | ناجح، صفرُ أخطاء |
| البناء | `npm run build` | ناجح (`dist/http/{app,main}.js`) |
| الاختبارات | `npx vitest run` | **33 ناجحة / 0 فاشلة** في 4 ملفّات (`trust-commands` 14، `trust-levels` 7، `http` 7، `wasla-code` 5) |
| اعتمادياتُ الإنتاج | `npm audit --omit=dev` | **0 ثغرات** (الاعتماديّةُ الوحيدةُ `pg`) |
| اعتمادياتُ التطوير | `npm audit` | **6 ثغرات** (2 حرجة، 1 عالية، 3 متوسّطة) كلُّها في سلسلةِ `vitest@2.1.9` (`tinypool`، `esbuild`، `@vitest/mocker`…)؛ لا تدخلُ وقتَ التشغيل؛ عُولِجَت في TR-1 بترقيةِ `vitest` إلى `4.1.12` (`npm audit` = 0) |
| المخطّطُ على PostgreSQL 18 | `node scripts/db-migrate.mjs up` | `0001_trust_schema.sql` يُطبَّقُ نظيفاً وينشئُ 8 جداول |
| مخزنُ PostgreSQL | `select network_person(...)` على المخطّطِ المطبَّق | **`ERROR: function network_person(uuid, unknown) does not exist`** |

## ٢. ما يعملُ فعلاً

- **المعرّفُ العامُّ `WSL-XXXX-XXXX-C`** (`src/domain/wasla-code.ts`): ترميزُ Crockford Base32 مع حرفِ تحقّقِ Luhn mod 32، ومتّجهاتٌ مشتركةٌ مع Core (`ADR 0021`) — مختبَر.
- **رمزُ QR الموقَّع `WQ1.<code>.<version>.<sig>`** (`src/domain/qr-token.ts` + `src/trust/qr.ts`): HMAC-SHA256 بمقارنةٍ ثابتةِ الزمن، وسرٌّ لا يقلُّ عن 32 محرفاً — مختبَر.
- **قواعدُ الشبكة في الذاكرة** (`src/trust/store/memory.ts`): سُلَّمُ المستويات، No Block Oracle، الحدودُ (20 دائرة · 50 مقعداً · 20 دعوةً/24 ساعة)، الحظرُ الذي يقطعُ العضويّاتِ والتزكياتِ في الاتّجاهين، والتزكيةُ بموافقتين — مختبَرة.
- **خادمُ HTTP** (`src/http/app.ts`): `GET /health`، `POST /v1/network/people`، `GET /v1/network/overview`، `GET /v1/network/circles/:id`، `POST /v1/network/commands`.

## ٣. ما لا يعمل أو يخالفُ حدودَ المنتج

| # | الملاحظة | الدليل | الأثر | يُعالَجُ في |
| --- | --- | --- | --- | --- |
| H-1 | **مخزنُ PostgreSQL غيرُ عامل**: ينادي دوالَّ `network_person/overview/circle/command` غيرَ موجودةٍ في أيِّ هجرة | §١ أعلاه؛ `src/trust/store/pg.ts:21-25` | لا تخزينَ دائماً؛ كلُّ شيءٍ يضيعُ عندَ إعادةِ التشغيل | TR-3 — **مُعالَج في TR-3**: مخزنٌ جديدٌ بعباراتٍ مباشرةٍ ومعاملةٍ لكلِّ أمر، ومجموعةُ المطابقةِ نفسُها خضراءُ على المخزنين |
| H-2 | **المصادقةُ رأسُ `x-identity-id` بلا تحقّق**، والخادمُ يقبلُه افتراضياً | `src/http/app.ts:79-88`، `src/http/main.ts` | أيُّ عميلٍ ينتحلُ أيَّ هويّة؛ غيرُ صالحٍ لأيِّ بيئةٍ مشتركة | TR-2 (حصرُه في وضعِ التطوير) ثمَّ TR-6 — **مُعالَجٌ في الشيفرةِ ومختبَرٌ منذ TR-6 (2026-12-09)**: جلسةُ Core Fail-Closed والرأسُ محظورٌ في الإنتاج؛ لم يُنشَر ولم يُجرَّب ضدَّ Core حقيقيّ |
| H-3 | **مفرداتُ Move داخلَ نموذجِ الشخص**: `role` (`rider`/`driver`)، `driver_verified`، `vehicle_type`، `rating_*`، `city_*`، و`track_record` في البطاقة | `migrations/0001_trust_schema.sql:22-41`، `src/trust/contracts.ts` (`TrustLayersView`) | منتجٌ مستقلٌّ يحملُ لغةَ منتجٍ آخر؛ Core أسقطَها من وحدتِه (`src/modules/trust/domain.ts` تعليقُ الرأس) | TR-2 — **مُعالَج في TR-2** (`0002_neutral_person.sql`، البطاقةُ المحايدة، `tests/vocabulary.test.ts`) |
| H-4 | **لا طريقَ لإنشاءِ شخص**: `seedPerson` في الاختباراتِ وحدَها، و`main.ts` يبدأُ بمخزنٍ فارغ | `src/http/main.ts` | الخادمُ يعملُ لكنّ كلَّ أمرٍ يعودُ `ACTOR_UNAVAILABLE` — لا قيمةَ لمستخدم | TR-2 (تسجيلٌ تطويريّ) ثمَّ TR-6 (إسقاطُ هويّةِ Core) — **مُعالَج للتطويرِ في TR-2** (`POST /v1/dev/enrollments`)؛ الإسقاطُ الحقيقيُّ من Core في TR-6 |
| H-5 | **لا مسارَ يُصدِرُ بطاقةً أو رمزَ QR**؛ التوقيعُ مستعمَلٌ للتحقّقِ فقط | `src/http/app.ts` | «بطاقتي» غيرُ موجودة | TR-4 — **مُعالَج في TR-4**: `GET /v1/me/card` و`qr.svg` و`card.rotate_qr` |
| H-6 | `resolve.ts` و`NetworkContactDirectory` غيرُ موصولين بأيِّ مسار | `grep -rn NetworkContactDirectory src` | شيفرةٌ ميّتة | TR-2 (حذفٌ أو وصل) — **مُعالَج في TR-2**: حُذِفَت المعاينةُ و`NetworkContactDirectory`، وبقيَ `parseResolveBody` الموصول |
| H-7 | تعليقاتٌ تشيرُ إلى مساراتِ Move (`apps/gateway/...`) | `grep -rn apps/gateway src` | قارئٌ يظنُّ الكودَ جزءاً من Move | تُصحَّحُ مع كلِّ ملفٍّ يُلمَس — **مُعالَج في `src/trust/contracts.ts` في TR-2**؛ والباقي (`src/trust/store/pg.ts`) **استُبدِلَ في TR-3** |
| H-8 | لا CI ولا بوّابةَ توثيق | لا `.github/` | لا فحصَ آليّ | **هذه الدفعة (TR-0)** |
| H-9 | المستودعُ **عامّ** (`gh repo view` → `PUBLIC`)، بينما وثائقُ Core (`DATA_OWNERSHIP_MAP` DM-7، `IMPLEMENTATION_STATUS §1`) تصفُه «خاصّاً» | `gh repo view uxxxug/wasla-trust --json visibility` | وثائقُ Core متقادمة في هذه النقطة؛ لا سرَّ في المستودع (فحصُ الأسرارِ في CI) | يُبلَّغُ /root لتصحيحِ Core |
| H-10 | **ثلاثُ نسخٍ من القواعدِ نفسِها** (Core `src/modules/trust/`، Move، وهنا) | `SERVICE_BOUNDARIES` G-05 | خطرُ تباعد | قرارُ مالكٍ — انظر `docs/ARCHITECTURE.md §٦` |

## ٤. ما قُرِئَ من Core (قراءةً فقط) ولماذا

- `docs/adr/0021-identity-public-handle.md`: Core يملكُ شكلَ `wasla_code` وجدولَ `identity_public_handle` و`qr_token_version`؛ أسرارُ التوقيعِ ليست لـCore في المرحلة 0.
- `src/modules/trust/` و`src/modules/reputation/`: نسخةُ Core من القواعدِ بلا `driver`/`rider`، والسمعةُ المشتقّةُ (`core.reputation.signal_recorded/retracted`) **وحدةٌ منفصلةٌ** لا تخلطُها Trust بالتزكيات.
- `docs/architecture/stage-0/{PRODUCT_CAPABILITY_MAP,SERVICE_BOUNDARIES,DATA_OWNERSHIP_MAP,OPEN_WORK_REGISTER}.md`: استقلالُ Trust كمنتجٍ محسوم؛ D-5 (تنظيمُ المستودع) مفتوح؛ الرحلةُ المرجعيّةُ TM-1/TM-2.
- `docs/event-catalog.md`: لا حدثَ يحملُ `wasla_code` اليوم؛ `core.identity.verified` موجودٌ ومستهلكوه المسجَّلون MOVE وMARKET فقط.
