# نموذجُ بياناتِ Trust وملكيّتُها

> **القاعدة:** Trust يملكُ قاعدتَه وحدَه (`DATABASE_URL` الخاصّ به). لا جدولَ هنا يقرأُ قاعدةَ غيرِه، ولا مفتاحَ أجنبيّاً
> إلى نظامٍ آخر. الهجراتُ في `migrations/NNNN_*.sql`، ويطبّقُها `scripts/db-migrate.mjs` ببصمةٍ لكلِّ ملفّ.

## ١. الجداول (عندَ `0005_account_hardening.sql`)

| الجدول | المالك | المصدر | ما فيه |
| --- | --- | --- | --- |
| `trust_person` | **إسقاطٌ** لهويّةِ Core | Core (بعقدٍ مقترَح — `docs/EVENTS.md`)؛ وفي التطويرِ `POST /v1/dev/enrollments` | `identity_id` (UUID من Core)، `wasla_code`، اسمُ العرض (`full_name`)، `qr_token_version`، **`identity_verified`** (منطقيّ، الافتراضيّ `false`، من `core.identity.verified`)، `erased_at`، `is_blocked`، `is_staff` |
| `network_relationships` | Trust | المستخدم | حفظ/تقييد/حظر، باتّجاهٍ واحد |
| `circles` | Trust | المستخدم | دائرةٌ شخصيّة (`personal_group`) باسمٍ 1–40 محرفاً |
| `circle_members` | Trust | المستخدم | دعوةٌ (`invited` بمهلة) أو عضويّة (`active`)، وسياسةُ الإشعار |
| `circle_consent_log` | Trust | النظام | سجلٌّ إلحاقيٌّ لكلِّ فعلِ موافقة؛ ويحسبُ حدَّ الدعواتِ اليوميّ |
| `network_endorsements` | Trust | المستخدم | موافقةُ المزكّي وموافقةُ صاحبِ الملفّ، كلٌّ بسحبِها |
| `trust_engagement` | — | Move (حدثٌ لم يُعرَّف) | **خارجَ الـMVP**؛ يبقى فارغاً، ولا يُقرأُ في الـMVP |
| `wasla_code_tombstones` | Trust | النظام | رمزٌ ممحوٌّ لا يُعادُ إصدارُه |
| `trust_inbound_event` | Trust | Core (`core.identity.verified` v1، TR-7) | **صندوقُ الوارد**: صفٌّ واحدٌ لكلِّ `event_id` (مفتاحٌ أساسيّ)، ونوعُه وإصدارُه و`entity_id` و`occurred_at` و`body_sha256` (بصمةُ البايتاتِ الموقَّعةِ لا الجسم، لتمييزِ التكرارِ من تبديلِ حدثٍ مسجَّل) و`outcome` (`applied`/`stale`) |
| `trust_identity_verification` | **إسقاطٌ** لما أعلنَه Core | Core (`core.identity.verified` v1) | حالةُ التوثيقِ الدائمة لكلِّ `identity_id`: `principal_id`، `status` (مفردةٌ مغلقة: `verified`)، `channel_type`، `verified_at`، `source_event_id` (مفتاحٌ أجنبيٌّ إلى `trust_inbound_event`)، `source_occurred_at` (للترتيب). **بلا مفتاحٍ أجنبيٍّ إلى `trust_person`**: الحدثُ يصلُ عندَ إنشاءِ الهويّةِ في Core وقد يسبقُ وجودَ الشخصِ في Trust؛ والمشغّلُ `trust_person_verification_from_core` (قبلَ الإدراج) يعطي الشخصَ الذي يصلُ لاحقاً حالتَه |
| `trust_account` | Trust | تسجيلٌ أصيل (TR-8) | حسابُ Trust أصيل: `account_id` (UUID)، `email` موحَّدٌ فريد، `password_hash` بصيغةِ `scrypt$N$r$p$salt$hash`، `role` (`member`/`reviewer`/`admin`)، `status` (`active`/`suspended`)، وطابعا الإنشاءِ والتحديث. **لا `identity_id` ولا مفتاحَ أجنبيَّ إلى `trust_person`** |
| `trust_account_session` | Trust | النظام (TR-8) | جلسةُ حسابٍ: `token_hash` (sha256 للرمزِ المعتمِ وحدَه، فريد)، `created_at`، `expires_at`، و`revoked_at`. قيدُ عمرٍ صريحٌ يمنعُ جلسةً تنتهي قبلَ أن تبدأ |
| `trust_account_recovery_token` | Trust | النظام (TR-8) | رمزُ استعادةِ وصولٍ لمرّةٍ واحدة: تجزئةُ الرمزِ وحدَها، وسقفُ عمر، و`used_at` يُمنعُ به إعادةُ الاستعمال |
| `trust_auth_attempt` | Trust | النظام (TR-8) | محاولاتُ دخولٍ واستعادةٍ وتسجيل: `scope` (`login`/`recovery` مفتاحُهما sha256 للبريد؛ و`login_client`/`register_client` منذ `0005` مفتاحُهما sha256 لعنوانِ العميل)، و`key_hash` (تجزئةٌ لا البريدُ ولا العنوانُ نفسُه)، و`account_id` (يصيرُ `null` بحذفِ الحساب)، و`result` (`failed`/`succeeded`/`blocked`)، و`created_at` أساسُ النافذةِ الزمنيّةِ لحدِّ التخمين |
| `trust_account_audit` | Trust | النظام (TR-8) | سجلُّ تدقيقِ الحساباتِ إلحاقيٌّ فقط: `event` بمفرداتٍ مغلقة (`account.*`/`session.*`/`login.*`/`recovery.*`)، و`account_id` و`actor_account_id`، و`detail` ≤ 200، و`created_at`. مشغّلٌ يرفضُ `update` و`delete`. لا كلمةَ مرورٍ ولا رمزَ جلسةٍ فيه |
| `trust_schema_migrations` | Trust | `scripts/db-migrate.mjs` | رقمُ الهجرةِ واسمُها وبصمتُها `sha256`؛ تعديلُ هجرةٍ مطبَّقةٍ يُرفَض |

## ٢. أعمدةٌ موروثةٌ من Move أُزيلَت (H-3، TR-2)

`0002_neutral_person.sql` حذفَ من `trust_person`: `role` (`rider`/`driver`)، `driver_verified`، `vehicle_type`، `rating_average`،
`rating_count`، `city_id`، `city_name_ar`، `city_name_en` — هذه حقائقُ Move، ونسخُها هنا كان يجعلُ Trust مالكاً ثانياً لكلماتٍ لا يعرّفُها.
وأضافَ مكانَها `identity_verified`. لم تُعدَّلْ `0001` (الهجرةُ المطبَّقةُ ثابتة، وبصمتُها تُفحَص)، ولا بياناتَ فُقِدَت: لم تُطبَّقْ `0001`
على أيِّ بيئةٍ مشتركة. يُثبتُ `tests/pg/schema.test.ts` الأعمدةَ الباقيةَ بالترتيب وغيابَ المحذوفة. ولا تراجعَ آليّاً: المفرداتُ المحذوفةُ لا تعودُ.

### ١.١ `0003_core_identity_inbox.sql` (TR-7)

أضافَ الجدولينِ والمشغّلَ أعلاه، ولم يمسَّ `0001`/`0002`. `trust_person.identity_verified` يبقى الإسقاطَ الذي تقرؤه
البطاقة، ويُحدَّثُ في معاملةِ الحدثِ نفسِها (`applyIdentityVerified` في `src/trust/store/pg.ts`: قفلٌ استشاريٌّ على
الهويّة، ثمّ فحصُ الصندوق، ثمّ الإدراج، ثمّ الحالة، ثمّ الإسقاط — أو لا شيء). لا تراجعَ آليّ: حذفُ الجدولينِ يُسقطُ
سجلَّ ما سلّمَه Core. يُثبتُ `tests/pg/schema.test.ts` تفرّدَ `event_id` والمفردةَ المغلقةَ والمشغّل.

**حقُّ الوصول:** `me` في المخزنين يقرأُ `trust_identity_verification` بربطٍ يساريّ، فيشملُ `GET /v1/me/export` الحالةَ
والقناةَ وتاريخَ التوثيق — ما تحفظُه Trust عن الشخصِ يُصدَّرُ له. `principal_id` يبقى في الجدولِ لمطابقةِ ما أعلنَه Core
ولا يُصدَّر؛ و`trust_inbound_event` سجلٌّ تشغيليٌّ لا يحملُ بياناتٍ شخصيّةً غيرَ `entity_id` وبصمةِ الجسم.

### ١.٢ `0004_native_accounts.sql` (TR-8)

أضافَ الجداولَ الخمسةَ أعلاه، ولم يمسَّ `0001`–`0003`. الحسابُ الأصيلُ مستقلٌّ عن Core: **لا عمودَ `identity_id`
في أيِّ جدولٍ هنا ولا مفتاحَ أجنبيَّ إلى `trust_person`**، فلا ربطَ ضمنيّاً ولا صريحاً بينَ الحسابِ وهويّةِ Core.
القاعدةُ تفرضُ ما تفرضُه الشيفرة: بريدٌ موحَّدٌ (`email = lower(btrim(email))`)، وتجزئةُ `scrypt` بصيغتِها،
ودورٌ وحالةٌ من مفرداتٍ مغلقة، وتجزئةُ رمزٍ ستَّ عشريّةً بطولِ 64. الجلسةُ والاستعادةُ لا تُحفَظُ إلّا مجزّأتَيهما،
فقراءةُ القاعدةِ لا تمنحُ جلسةً عاملة. و`trust_account_audit` يُنفِّذُ الإلحاقيّةَ بمشغّلٍ يرفضُ التعديلَ والحذفَ
(بخلافِ `circle_consent_log` الذي يحرسُه تعليقٌ فقط)، فلا يُعادُ كتابةُ تاريخِ الحسابات.

المخزنانِ ينفّذانِ `AccountStore` نفسَه: `src/trust/store/memory.ts` و`src/trust/store/pg.ts`؛ عملياتُ الكتابةِ في
PostgreSQL كلُّها داخلَ `tx`، واستعادةُ الوصولِ تستهلكُ الرمزَ وتغيّرُ كلمةَ المرورِ وتُبطلُ كلَّ الجلساتِ في معاملةٍ
واحدةٍ فلا يبقى نصفُ تغيير. لا تراجعَ آليّ: حذفُ الجداولِ يُسقطُ الحساباتِ وجلساتِها وسجلَّ تدقيقِها.

### ١.٣ `0005_account_hardening.sql` (TR-8 تكميل، 2026-12-12)

يوسّعُ قيدَ `trust_auth_attempt.scope` بنطاقين: `login_client` و`register_client` (حدُّ العميلِ فوقَ حدِّ البريد)؛
لا يمسُّ `0004` ولا يُفقِدُ صفّاً لأنّ القيدَ يتّسعُ. لا تراجعَ آليّ (التضييقُ يُسقِطُ صفوفَ النطاقينِ الجديدين).

**الشخصُ يولدُ مع الحساب (تغييرُ سلوكٍ بلا هجرة):** `register` يُدرِجُ في المعاملةِ نفسِها صفَّ `trust_person`
بـ`identity_id = account_id` و`wasla_code` جديدٍ لم يُدفَن (يحترمُ `wasla_code_tombstones`) و`full_name` من
`display_name` أو `null`. جداولُ الحساباتِ ما زالت بلا `identity_id` وبلا مفتاحٍ أجنبيٍّ إلى `trust_person`؛ الاتّجاهُ
واحد: الشخصُ مفتاحُه معرّفُ الحساب. في وضعِ Core الإرثيِّ يبقى `identity_id` معرّفَ هويّةِ Core كما كان، ولا يتقاطعُ
الفضاءانِ لأنّهما UUID عشوائيّة. ربطُ الحسابِ بهويّةِ Core المركزيّةِ (TR-10) يمرُّ عبرَ `POST /v1/account-links` في
Core وحدَه، لا عبرَ هذا العمود.

## ٣. مخزنُ PostgreSQL

`src/trust/store/pg.ts` (`createPgTrustStore(pool)`) **عاملٌ منذ TR-3** ويحلُّ محلَّ المحوِّلِ الموروثِ الذي كان ينادي
دوالَّ `network_*` غيرَ موجودة (`HANDOVER_AUDIT` H-1). قواعدُه:

- **معاملةٌ واحدةٌ لكلِّ نداء.** الأوامرُ: `begin` ثمَّ `pg_advisory_xact_lock(hashtextextended('trust:actor:'||viewer,0))`
  فتتسلسلُ أوامرُ الفاعلِ الواحد، وحدودُ الحصص (20 دائرة، 20 دعوةً يومياً، 50 عضواً) لا تُخترَقُ بالتسابق.
  القراءات (`overview`، `circle`): `repeatable read read only` فترى لقطةً واحدةً متّسقة.
- **أيُّ خطأٍ يُرجِعُ المعاملةَ كلَّها** ويعودُ `NETWORK_STORE_FAILED` (Fail-Closed)؛ لا كتابةَ جزئيّة.
- **الساعةُ مُمرَّرةٌ معاملاً** (`now()` المحقونة)، لا `now()` الخاصّةُ بالقاعدة، فتتطابقُ المخازنُ والاختباراتُ في الزمن.
- **ترتيبٌ حتميّ:** كلُّ ترتيبٍ ينتهي بكسرِ تعادلٍ على `wasla_code` أو المعرّف بـ`collate "C"`، والذاكرةُ تفعلُ مثلَه (`byText`).
- **التسجيلُ** (`enroll`) يولّدُ رمزاً قانونيّاً ويرفضُ أيَّ رمزٍ في `wasla_code_tombstones`.
- الإقلاع: `src/http/boot.ts` يستعملُ هذا المخزنَ حينَ يوجدُ `DATABASE_URL`، وإلّا الذاكرة (ما زالَ وضعَ تطويرٍ وحدَه).

**بطاقتي (TR-4):** تقرأُ `me` صفَّ السائلِ نفسِه (`wasla_code`، `full_name`، `identity_verified`، `qr_token_version`)
إن لم يكن ممحوّاً ولا محظوراً من المنصّة. ويزيدُ `card.rotate_qr` العمودَ `qr_token_version` بمقدارِ 1 تحتَ قفلِ الفاعلِ نفسِه،
ويُلحِقُ بـ`circle_consent_log` صفّاً `action = 'card.rotate_qr'` بلا `subject` ولا `circle`. لا هجرةَ جديدة: العمودُ موجودٌ منذ `0001`.

**فرقٌ موثَّقٌ بين المخزنين:** عندَ `circle.delete` يصيرُ `circle_id` في `circle_consent_log` قيمةَ `null` في PostgreSQL
(`on delete set null`)، بينما يبقى في الذاكرة. لا يظهرُ هذا في أيِّ ردٍّ (السجلُّ لا يُقرأُ عبرَ الواجهة)، فلم يُفرَض تطابقُه.

## ٤. الاستبقاءُ والمحو

- `circle_consent_log` إلحاقيٌّ: لا تحديثَ ولا حذفَ لصفوفِه؛ محوُ الشخصِ يجعلُ مراجعَه `null` (`on delete set null`).
- `trust_account_audit` إلحاقيٌّ بمشغّلٍ في القاعدة، ولا يحملُ كلمةَ مرورٍ ولا رمزَ جلسةٍ ولا رمزَ استعادة.
  الجلساتُ المنتهيةُ ورموزُ الاستعادةِ المستهلكةُ تبقى اليومَ بلا مهمّةِ تنظيفٍ آليّة؛ التنظيفُ جزءٌ من الاستبقاءِ
  الآليِّ الذي لم يُبنَ بعد (`docs/DATA_INVENTORY.md` DI-1).
- المحوُ نفسُه **حدثٌ من Core** (`core.identity.erased` مقترَح)، لا قرارٌ يتّخذُه Trust.
- لا حذفَ لبياناتِ أيِّ بيئةٍ مشتركةٍ في هذا العمل؛ الاختباراتُ تعملُ في مخطّطاتٍ مؤقّتةٍ تُحذَفُ بعدَها (`tests/pg/harness.ts`).
