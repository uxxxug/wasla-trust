# أحداثُ Trust — المستهلَكةُ والمُصدَرة

> **القاعدة:** كلُّ حدثٍ له مالكٌ ومستهلكون وسلوكُ إعادةِ محاولةٍ وفشل، ويُسجَّلُ في كتالوجِ Core
> (`wasla-core:docs/event-catalog.md` + `contracts/events/`) **في الطلبِ الذي يُنفِّذُه فعلاً** — لا قبلَه.
> **لا اسمَ في هذه الوثيقةِ معتمَدٌ** إلّا ما عليه علامةُ «مسجَّلٌ في Core».

## ١. الحالةُ اليوم

**Trust يستهلكُ حدثاً واحداً حقيقيّاً منذ TR-7 (2026-12-11): `core.identity.verified` v1** من Core؛ صندوقُ الواردِ
جدولٌ في قاعدةِ Trust (`trust_inbound_event`). **ومنذ TR-10 (2026-12-13) يكتبُ حدثاً واحداً في صندوقِ صادرٍ دائم:
`trust.verification.changed` v1** (§٣.١) — **مكتوبٌ، ويُسلَّمُ إلى Core حينَ يُشغَّلُ الناقل** (§٣.٢؛ Core المثبَّتُ `0453cb3` يقبلُه منذ CORE #128)؛ لم يُنشَر، ولا
مشتركَ في Core يعملُ به بعد.

### ١.١ `core.identity.verified` v1 — العقدُ والتسليمُ والاستهلاك

| البند | القيمة |
| --- | --- |
| العقد | `wasla-core:contracts/events/core.identity.verified.v1.schema.json` (الحمولةُ `{identity_id, principal_id, channel_type, verified_at}`، `additionalProperties:false`) داخلَ `envelope.schema.json` (`producer: "wasla-core"`، `entity_type: "identity"`، `entity_id = identity_id`) |
| متى يُصدِرُه Core | مرّةً واحدةً لكلِّ هويّةٍ **جديدة**: `POST /v1/identities` حينَ يُنشئُ هويّة، و`consumeIdentityLinked` حينَ يُنشئُ هويّة — كلاهما عبرَ صندوقِ Core الصادرِ في المعاملةِ نفسِها. التكرارُ لا يُصدِرُ شيئاً، و`event_id` ثابتٌ عبرَ المحاولاتِ والإحياء |
| التسليم | `node dist/relay.js` في Core ← `DeliveryWorker`: `POST` إلى `https://<trust>/v1/events/core` بجسمِ الظرفِ كما هو، و`x-wasla-signature: sha256=<hex>` (HMAC-SHA256 على البايتاتِ الخامِ بسرِّ الاشتراك)، و`x-wasla-event-id`، و`x-wasla-delivery-attempt`. at-least-once: 2xx تسليم، و5xx/408/429/المهلة إعادةُ محاولةٍ بتراجعٍ أسّيّ (1s·2^n، 8 محاولات)، وأيُّ 4xx آخرَ يُميتُ التسليمَ فوراً (يُحيى بـ`npm run revive` في Core) |
| الاشتراك | يسجّلُه مشغّلُ Core: `POST /v1/event-subscriptions {subscriber:"wasla-trust", event_type:"core.identity.verified", endpoint_url:"https://…/v1/events/core", signing_secret}` بصلاحيةِ `organization.write`. Core يرفضُ غيرَ `https` ويرفضُ سرّاً أقصرَ من 32؛ وTrust يحملُ السرَّ نفسَه في `CORE_EVENT_SIGNING_SECRET` (و`CORE_EVENT_SIGNING_SECRET_PREVIOUS` أثناءَ التدوير) ويرفضُ الإقلاعَ بسرٍّ أقصر |
| المستهلك | `src/events/core-identity.ts` (التوقيعُ والعقد) و`src/events/receiver.ts` (المسار)، والمخزنانِ `applyIdentityVerified` في `src/trust/store/memory.ts` و`pg.ts` |
| الترتيب | لا يَعِدُ Core بترتيبٍ بينَ الأحداث. حدثٌ واحدٌ لكلِّ هويّةٍ في v1، ومع ذلك يحفظُ Trust `occurred_at` لآخرِ حدثٍ مطبَّق: حدثٌ أقدمُ يُسجَّلُ `stale` ولا يُطبَّق |

**جدولُ الأجوبة** (كلُّ جوابٍ رمزٌ فقط؛ لا يُعادُ الجسمُ ولا السرّ):

| الحالة | الجواب | ما يفعلُه Core |
| --- | --- | --- |
| توقيعٌ صحيحٌ وعقدٌ صحيحٌ وحدثٌ جديد | `200 {outcome:"applied"}` — صندوقُ الوارد + `trust_identity_verification` + `trust_person.identity_verified` في معاملةٍ واحدة | تسليم |
| المعرّفُ والبايتاتُ مسجَّلانِ سلفاً | `200 {outcome:"duplicate"}` بلا أثرٍ ثانٍ | تسليم |
| حدثٌ أقدمُ من المطبَّقِ للهويّةِ نفسِها | `200 {outcome:"stale"}` يُسجَّلُ ولا يُطبَّق | تسليم |
| توقيعٌ غائبٌ أو خاطئٌ أو على بايتاتٍ أخرى | `401 invalid_signature`، لا يُسجَّلُ شيء | يُميت |
| ظرفٌ أو حمولةٌ تخالفُ العقد، أو `x-wasla-event-id` ≠ `event_id`، أو `producer` ≠ `wasla-core`، أو `entity_id` ≠ `identity_id` | `422 invalid_event` | يُميت |
| نوعٌ أو إصدارٌ غيرُ `core.identity.verified` v1 | `422 unsupported_event` | يُميت |
| `event_id` مسجَّلٌ ببايتاتٍ مختلفة | `409 event_id_conflict` | يُميت |
| جسمٌ أكبرُ من 64 KiB | `413 payload_too_large` | يُميت |
| تعذُّرُ المخزن | `503 store_unavailable`، لا يُسجَّلُ شيءٌ نصفَ تسجيل | يعيدُ المحاولة |

**الإلغاءُ والتصحيحُ وانتهاءُ الوثائق — غيرُ موجودةٍ في Core، فلا يُدَّعى استهلاكُها.** v1 لا متغيّرَ له يُلغي التوثيق،
ولا عمليّةَ في Core اليومَ تُعلّقُ هويّةً أو تُلغي ربطاً (الحالةُ `suspended` في مخطّطِ Core لا يكتبُها شيء)، ولا
وثائقَ هويّةٍ لها تاريخُ انتهاءٍ في أيِّ مستودع. أكّدَ مهندسُ Core (2026-12-11) أنّه لن يخترعَ حدثاً بلا عمليّةٍ حقيقيّةٍ
وراءَه، وأنّه إن أُضيفَ فسيكونُ عقداً مستقلّاً (مثلَ `core.identity.suspended.v1`/`reinstated.v1` مرتَّباً لكلِّ
`entity_id` بـ`occurred_at`). ما يحمي Trust اليوم: (١) هويّةٌ يُعلّقُها Core يُرفَضُ كلُّ طلبٍ لها بـ`401` لأنّ الجلسةَ
تُتحقَّقُ في كلِّ طلب (TR-6، `tests/core-live/real-core.test.ts`)؛ (٢) الجدولُ `trust_identity_verification.status`
مفردتُه مغلقةٌ (`verified`) ويُوسَّعُ بهجرةٍ مع العقدِ الجديد، والترتيبُ بـ`source_occurred_at` قائمٌ من الآن.

**الأذوناتُ المرتبطةُ بالتوثيق:** في Trust اليومَ مخرجٌ واحدٌ يعتمدُ على التوثيق: `identity.verified` في البطاقة
(`GET /v1/me/card` و`POST /v1/network/people` والتصدير). يُقرأُ من القاعدةِ في كلِّ طلبٍ بلا ذاكرةٍ مؤقّتة، فتغيّرُ
الحالةِ يظهرُ في القراءةِ التالية. لا أمرَ في Trust مشروطٌ بالتوثيق (التزكيةُ مشروطةٌ بمستوى العلاقة، لا بالتوثيق)،
وإضافةُ شرطٍ كهذا قرارُ منتجٍ لا يُتّخذُ هنا.

## ٢. ما سيستهلكُه Trust — مقترحات

| الاسم | الحالة | المالك | لماذا يحتاجُه Trust | إعادةُ المحاولةِ والفشل |
| --- | --- | --- | --- | --- |
| `core.identity.verified` v1 | **مسجَّلٌ في Core ومُستهلَكٌ فعلاً منذ TR-7** (§١.١)؛ تحويلُ Trust في `contracts/registry.json` وكتالوجِ Core من `simulated` إلى `implemented` يجري في Core بعدَ الدمج | Core | معرفةُ أنّ هويّةً موثّقةٌ لعرضِ «موثّقُ الهويّة» على البطاقة | at-least-once؛ صندوقُ واردٍ دائمٌ على `event_id`؛ الفشلُ يُبقي الحالةَ «غيرَ موثّق» (Fail-Closed) |
| `core.identity.public_handle_assigned` | **اقتراحُ اسمٍ فقط** — غيرُ موجودٍ في Core | Core | الحدثُ الوحيدُ الذي يُخبرُ Trust بـ`wasla_code` و`qr_token_version` لهويّةٍ (ADR 0021 يقولُ: «لا حدثَ» في المرحلة 0) | كذلك؛ رمزٌ لا يصلُ = لا بطاقة (`{found:false}`)، لا رمزٌ مولَّدٌ محلّياً في بيئةٍ غيرِ تطويريّة |
| `core.identity.public_handle_rotated` | **اقتراحُ اسمٍ فقط** | Core | تدويرُ `qr_token_version` يُبطلُ الرموزَ القديمة | كذلك؛ تأخُّرُ الحدثِ يعني قبولَ رمزٍ قديمٍ مدّةَ التأخّر — يُقاسُ قبلَ الاعتماد |
| `core.identity.erased` | **اقتراحُ اسمٍ فقط** | Core | محوُ الشخصِ من كلِّ ما يعرضُه Trust (`erased_at`، شاهدُ `wasla_code_tombstones`) | كذلك؛ الفشلُ يُعيدُ المحاولةَ ولا يُسقطُ الحدث |

## ٣. ما يُصدِرُه Trust

### ٣.١ `trust.verification.changed` v1 — **مكتوبٌ في الصادر؛ مسجَّلٌ في Core (عقدٌ مالكُه Trust، منذ `0453cb3`)؛ لا مشتركَ يعملُ به**

- **العقد:** `contracts/events/trust.verification.changed.v1.schema.json` (المالك: `wasla-trust`). الظرفُ بشكلِ ظرفِ
  Core (`event_id`، `event_type`، `version`، `producer`، `occurred_at`، `correlation_id`، `causation_id`،
  `entity_type: trust_account`، `entity_id`)، والحمولة: `account_id`، `previous_level`، `level`،
  `cause {case_id, kind, action ∈ approve|revoke|expire}`، `changed_at`، و**`grants_permissions` ثابتٌ `false`
  وإلزاميّ** (قرارُ المالك: التحقّقُ لا يمنحُ صلاحيّة، ولا يجوزُ لمستهلكٍ أن يشتقَّ منه سلطة).
- **ما لا يحملُه:** لا دليلَ ولا رقمَ وثيقةٍ ولا بريدَ ولا هاتفَ ولا معرّفَ هويّةٍ من Core.
- **متى:** كلُّ انتقالٍ يغيّرُ مستوى الحساب، ويُحسَبُ تحتَ قفلٍ لكلِّ صاحبِ قضايا (`pg_advisory_xact_lock`) فتتسلسلُ
  أحداثُ الحسابِ الواحد: `previous_level` لكلِّ حدثٍ هو `level` الذي قبله (عيبُ سباقٍ أُصلِح — `docs/VERIFICATION.md` §٧).
- **الكتابة:** في `trust_outbox` **بمعاملةِ الانتقالِ نفسِها** (`writeTrustOutbox`)؛ الجدولُ إلحاقيٌّ (لا حذفَ ولا
  `truncate`، و`published_at` يُكتَبُ مرّةً واحدة). المنتِجُ `src/events/trust-verification.ts` والمدقِّقُ الحرفيُّ
  `verificationChangedViolation`.
- **مختبَر:** `tests/trust-verification-event.test.ts` (الثابتُ في الملفّ، والمدقِّقُ يطابقُ المخطّطَ حقلاً بحقل، ويرفضُ
  `true`)، و`tests/pg/contact-integrity.test.ts` (صفٌّ حقيقيٌّ في `trust_outbox` على PostgreSQL يطابقُ العقد).
- **في Core (`0453cb3`، CORE #128):** `POST /v1/events` يقبلُ المنتِجَ `wasla-trust` بالبادئةِ `trust.*` وحدَها (المنتِجُ
  يساوي `service_name` الاعتماد؛ `core.*`/`move.*`/`market.*` باعتمادِ Trust ⇒ `403`)، ومُطبِّعٌ صارمٌ للحمولة (مغلقةٌ،
  و`grants_permissions` حرفيّاً `false` وإلّا `400` بلا تخزين)، وإعادةُ التسليمِ `202` بـ`first_delivery:false`. Core يحملُ
  هذا الملفَّ **مطابقاً بايتاً ببايت** (`vendored`، قاعدةُ X3): **تعديلُه هنا يحتاجُ البايتاتِ نفسَها في Core**، واختبارُ
  `tests/core-live/contract-pin.test.ts` يُفشِلُ أيَّ فرق. (طلبُ الناقلِ #78 عدّلَ وصفَه قبلَ معرفةِ ذلك؛ أُعيدَت البايتاتُ في
  طلبِ رفعِ التثبيت.)
- **ما ينقصُه:** لا مشتركَ في Core يعملُ بالحدث (يُحفَظُ ويُعلَّمُ معالَجاً)، ولا مستهلكَ مسمّى. وملفُّ ظرفِ Core المنشور
  `envelope.schema.json` ما زالَ يسردُ `core|move|market` وحدَها: توسيعُه كسرٌ بقاعدةِ R-6/C1 (Move Pro ينسخُه) — **قرارُ
  مالك**؛ لا يحجبُ التسليمَ لأنَّ فحصَ الحافّةِ بنيويّ.

### ٣.٢ ناقلُ الصادر (`src/events/outbox-relay.ts`) — **منفَّذٌ ومختبَرٌ ضدَّ Core `0453cb3` حقيقيّ من انتقالٍ حقيقيٍّ على PostgreSQL حتّى `inbound_event`؛ مطفأٌ افتراضيّاً؛ لم يُنشَر**

- **التشغيل:** `npm run ops:outbox-relay` من مجدوِل (دورٌ واحدٌ لكلِّ نداء، يطبعُ سطرَ JSON)، أو **عاملاً مستمرّاً**
  `npm run ops:outbox-relay-worker` (`--loop`، §3.3). المتغيّرات:
  `TRUST_OUTBOX_RELAY` (`off`/غائبٌ ⇒ معطَّل؛ `on` ⇒ يعمل؛ غيرُهما ⇒ رفض)، `TRUST_CORE_EVENTS_URL` (أساسُ Core؛ يُرسَلُ
  إلى `{base}/v1/events`)، `TRUST_CORE_SERVICE_TOKEN` (اعتمادُ الخدمةِ نفسُه الذي يستعملُه `account-links`)، `DATABASE_URL`.
  رموزُ الخروج: `0` نجاح/معطَّل/مشغول، `1` القاعدة، `2` إعدادٌ مرفوض، `3` توقّفَ لأنَّ Core رفضَ الاعتماد.
- **مغلقٌ افتراضيّاً (Fail-Closed):** `on` يُرفَضُ ما دامَ `contracts/core-pin.json` `capabilities.trust_event_ingress`
  `false` (ومرآتُه `CORE_PIN_TRUST_EVENT_INGRESS`؛ اختبارٌ يفرضُ تطابقَهما، واختبارُ `tests/core-live/contract-pin.test.ts`
  يفرضُ أن تساويَ القيمةُ ما يقبلُه Core المسحوبُ فعلاً: ظرفُه المنشور، أو سجلُّه بعقدٍ مالكُه Trust ونسخةٍ مطابقة). منذ
  `0453cb3` القيمةُ `true`، فيبقى الإطفاءُ بـ`TRUST_OUTBOX_RELAY` غائباً أو `off`. وبلا URL أو رمز، أو بـ`http` في الإنتاج ⇒ رفض.
- **الترتيبُ لكلِّ كيان:** `trust_outbox.seq` (هجرةُ `0008`) يرتّبُ الإدراج؛ لا يُرسَلُ حدثٌ لحسابٍ ما دامَ قبلَه حدثٌ
  غيرُ منشورٍ للحسابِ نفسِه (مؤجَّلاً أو ميّتاً) — فسلسلةُ `previous_level → level` لا تصلُ مقلوبةً ولا مثقوبة.
  أحداثُ الحساباتِ الأخرى لا تتأثّر.
- **التصنيف:** `202` بجسمٍ يعيدُ `event_id` و`accepted:true` ⇒ مسلَّم (ويُختَمُ `published_at` في المعاملةِ نفسِها؛
  `first_delivery:false` يُعدُّ مسلَّماً — Core يزيلُ التكرارَ بـ`event_id`، فالتسليمُ «مرّةً على الأقلّ» آمن). `202` بجسمٍ
  آخر ⇒ إعادة (`contract_violation`). `400` ⇒ مرفوضٌ نهائيّاً (ميّت). `401/403` ⇒ يتوقّفُ الدورُ كلُّه (الاعتمادُ لا
  يصلحُ لحدثٍ دونَ آخر) ويُعادُ لاحقاً. `429`/`5xx`/انقطاعٌ/مهلةٌ (10 ثوانٍ)/غيرُ ذلك ⇒ إعادة. نوعٌ غيرُ معروفٍ أو ظرفٌ لا
  يطابقُ العقد ⇒ يُرفَضُ محلّيّاً بلا نداء.
- **التأجيل:** `30s × 2^(n−1)` بسقفِ ساعة؛ بعدَ 25 محاولةً يموتُ الحدث. حدٌّ لكلِّ دور: 500 حدثٍ بدفعاتِ 50.
- **الحصريّة:** قفلٌ استشاريٌّ بالجلسة (`trust:outbox-relay:<schema>`)؛ دورٌ ثانٍ متزامنٌ يعودُ `busy` بلا إرسال. لا
  معاملةَ مفتوحةً أثناءَ نداءِ Core.
- **الحدثُ الميّت يوقفُ حسابَه:** `trust_outbox_delivery.dead_at` نهائيٌّ في القاعدة، والناقلُ لا يتخطّاه. **منذ `0009`**
  له مخرجٌ واحدٌ موثَّق: إصلاحُ السببِ ثمَّ `ops:outbox-requeue` (إعادةُ المحاولةِ بطلبِ مشغّلٍ مسمّى وسببٍ مكتوب، §3.3).
  «قبولُ الثقب» (تخطّي الميّتِ ونشرُ ما بعدَه) وإعادةُ إصدارِ حدثٍ مصحَّحٍ بمعرّفٍ جديد **لم يُقرَّرا ولم يُبنَ لهما أمر** —
  قرارُ مالك.
- **مختبَر:** `tests/conformance/outbox-relay.test.ts` (الذاكرةُ وPostgreSQL أمامَ Core وهميٍّ عبرَ HTTP)،
  `tests/pg/outbox-delivery.test.ts` (المشغّلاتُ وأمرُ التشغيل)، `tests/outbox-relay-config.test.ts`،
  و`tests/core-live/events-ingress.test.ts` ضدَّ Core `0453cb3` حقيقيّ: الناقلُ يسلّمُ حدثَين لحسابٍ واحدٍ بالترتيب
  (`202`)، وإعادةُ الإرسالِ `first_delivery:false`، وCore نفسُه يرفضُ `grants_permissions:true` (`400`) و`core.*` باعتمادِ
  Trust (`403`). (عندَ `e86dcbf` كانَ يرفضُ مغلّفَ Trust الصالح، فبقيَ الناقلُ مغلقاً.) ومنذ §3.3:
  `tests/core-live/outbox-relay-e2e.test.ts` — انتقالُ تحقّقٍ حقيقيٌّ (تسجيلٌ ⇒ رمزُ تواصلٍ ⇒ تأكيدُه) على PostgreSQL ⇒ صفُّ
  `trust_outbox` ⇒ `outboxRelayMain` بمخزنِ PostgreSQL ⇒ Core حقيقيّ ⇒ صفُّ `inbound_event` في قاعدةِ Core يصيرُ `processed`؛
  ثمَّ انقطاعُ Core (وكيلُ TCP يقطعُ الاتّصال) ⇒ `retry`/`unavailable` بلا شيءٍ في Core ⇒ عودتُه ⇒ العاملُ المستمرُّ يسلّمُ كلَّ
  شيء. **التسليمُ مُثبَتٌ في CI فقط؛ لا نشر.**

### ٣.٣ تشغيلُ الناقل (`src/events/outbox-ops.ts`) — **منفَّذٌ ومختبَرٌ على PostgreSQL وأمامَ Core حقيقيّ؛ لم يُنشَر**

«وجودُ ناقلٍ في الشيفرة لا يُثبِتُ أنّه يعملُ باستمرار» (التوجيه §11). ما يُثبَتُ هنا، وما لا يُثبَت:

- **الجدولة/الاستمرار:** `ops:outbox-relay --loop` دورٌ فدورٌ تحتَ القفلِ نفسِه، بفاصلِ `TRUST_OUTBOX_RELAY_INTERVAL_MS`
  (5000؛ 1000–600000)، وبلا انتظارٍ حينَ يمتلئُ الدور (500)، وبتضاعفِ الانتظارِ حتّى 5 دقائقَ عندَ تعذّرِ القاعدةِ أو رفضِ
  Core للاعتماد، ثمَّ العودةِ إلى الفاصلِ بعدَ أوّلِ نجاح. `SIGTERM`/`SIGINT` يوقفُه **بعدَ** الدورِ الجاري (فلا محاولةَ
  نصفَ مسجَّلة) ويخرجُ بـ0. إعدادٌ مرفوضٌ ⇒ 2 فوراً. وحدةُ systemd مثالٌ في `deploy/systemd/` (لم تُشغَّل تحتَ systemd).
  أداةُ المجدوِلِ القديمةُ (دورٌ واحد) باقيةٌ كما هي.
- **المراقبة:** `ops:outbox-status` (قراءةٌ بلا قفل): `pending`، `due`، `retrying`، `refused`، `dead`، `requeued`،
  `blocked_behind_dead`، `oldest_pending_at`، `last_delivered_at`، `last_attempt_at`، والحكم: `failing` لميّتٍ غيرِ مُعادٍ
  أو لحدثٍ آخرُ ردٍّ عليه `401/403`؛ `degraded` لما يُعادُ أو لأقدمِ منتظِرٍ أقدمَ من `TRUST_OUTBOX_STALE_AFTER_MS` (15
  دقيقة)؛ وإلّا `ok`. رمزُ الخروج `0`/`4`/`5` (و`1` القاعدة) فيصلحُ فحصاً مباشراً. والعاملُ يفتحُ اختياريّاً على
  `127.0.0.1` وحدَه (`TRUST_OUTBOX_RELAY_HEALTH_PORT`): `GET /healthz` (حياةُ العامل: آخرُ دورٍ نجحَ ولم يتأخّر ⇒ `200`، وإلّا
  `503`) و`GET /status` (الحالةُ أعلاه؛ `503` لـfailing). ومنذ 2026-12-13 أيضاً `GET /v1/admin/outbox/status` للمدير (رمزُ الحسابِ الأصيل، الدورُ `admin`؛ `docs/API.md` §٦.٣) — للقراءةِ فقط.
- **الإعادةُ والتراجع:** كما في §3.2؛ وصارَ `limits.baseBackoffMs`/`maxBackoffMs` يُحترَمان (كانا يُهمَلانِ لصالحِ
  الافتراضيّ — عيبٌ أُصلِحَ هنا، `tests/outbox-worker.test.ts`).
- **عدمُ التكرار:** Core يزيلُ التكرارَ بـ`event_id` (`first_delivery:false`)، والناقلُ لا يُعيدُ المسلَّم (دورٌ ثانٍ لا يرسلُ
  شيئاً) — كلاهما مُثبَتٌ ضدَّ Core حقيقيّ، ومعه أنَّ `inbound_event` يحملُ صفّاً واحداً.
- **الحدثُ العالق (الميّت):** `ops:outbox-requeue --event <uuid> --actor <name> --reason "<text>"` يُدرِجُ في
  `trust_outbox_requeue` (إلحاقيّ، `0009`)؛ القاعدةُ ترفضُ ما ليسَ ميّتاً أو له طلبٌ معلَّق. الناقلُ يعيدُه في الدورِ التالي
  **بميزانيّةِ محاولاتٍ جديدة** (`attempts` نفسُه لا يُصفَّر)، وما حجبَه في حسابِه يتبعُه بالترتيب؛ وإن ماتَ ثانيةً عادَ
  نهائيّاً حتّى طلبٍ جديد. رموزُ الخروج: `0` أُعيد، `4` رُفِض (`REQUEUE_NOT_DEAD`/`REQUEUE_ALREADY_PENDING`/
  `REQUEUE_UNKNOWN_EVENT`/`REQUEUE_INVALID`)، `1` القاعدة، `2` استعمال. «المؤجَّلُ طويلاً» ليسَ عالقاً: موعدُه في
  `next_attempt_at` (سقفُ ساعة) وتراه الحالةُ `degraded`.
- **انقطاعُ Core:** كلُّ محاولةٍ `retry` بـ`unavailable` وموعدٍ لاحق، لا شيءَ يُفقَدُ ولا يموتُ قبلَ 25 محاولة (≈ 18 ساعة
  بالتراجعِ الافتراضيّ)، والعاملُ يسلّمُ بعدَ العودةِ بلا تدخّل — مُثبَتٌ أمامَ Core حقيقيٍّ خلفَ وكيلٍ يقطعُ الاتّصال.
- **أعطالُ الشبكةِ (§9.3 من التوجيه، 2026-12-13):** `tests/conformance/outbox-relay-resilience.test.ts` على المخزنين أمامَ
  Core وهميٍّ يزيلُ التكرار: المهلةُ تقطعُ طلباً بلا ردٍّ (`retry`، `status: null`، موعدٌ بعدَ `backoffMs(1)` بالضبط)؛ ردٌّ متأخّرٌ
  بعدَ المهلةِ وCore قد سجّلَ ⇒ المحاولةُ التاليةُ `first_delivery:false` وأثرٌ واحدٌ في Core؛ مقبسٌ يُهدَمُ ⇒ `retry` وخلفَه
  ينتظر؛ `307` إلى مضيفٍ آخرَ لا يُتبَع (`redirect: "error"`) فلا يصلُه الرمز، والرمزُ لا يظهرُ في أيِّ جدول؛ `202` بلا JSON ⇒
  `retry`؛ عاملٌ «مات» بعدَ قبولِ Core وقبلَ التسجيل ⇒ القفلُ يُفَكُّ والحدثُ يُختَمُ مرّةً (`already_held: 1`)؛ مهلاتٌ متتاليةٌ ⇒
  موتٌ عندَ `maxAttempts` وحكمُ `failing` ولا إعادةَ تلقائيّة، ثمّ إعادةٌ بمشغّلٍ مسمّى تُسلِّمُه وما خلفَه بالترتيب؛ كلُّ غلافٍ يصلُ
  Core يحملُ `grants_permissions: false`، وصفٌّ خامٌ يدّعي `true` يُرفَضُ محلّيّاً بلا إرسال، والقاعدةُ ترفضُ تعديلَ غلافٍ قائم؛
  وعلى PostgreSQL عاملٌ قُتِلَ وهو يحملُ القفلَ الاستشاريَّ (`pg_terminate_backend`) لا يحجزُ الصادر. فحصُ الطفرة: حذفُ
  `redirect: "error"` يُسقِطُ اختبارَ الرمز (المخزنان)، وحذفُ `AbortSignal.timeout` يُسقِطُ المهلةَ والتكرارَ والموت.
  **التوقيع:** Trust → Core يصادَقُ برمزِ خدمةٍ (Bearer) وCore يأخذُ المنتِجَ من الاعتماد؛ لا توقيعَ HMAC للغلافِ في عقدِ Core
  (`POST /v1/events`). إضافتُه تغييرُ عقدٍ يملكُه Core.
- **مختبَر:** `tests/conformance/outbox-ops.test.ts` (الذاكرةُ وPostgreSQL)، `tests/pg/outbox-requeue.test.ts` (المشغّلات،
  والأوامرُ الثلاثة، و`--loop` فعلاً بمنفذِ الصحّةِ والإيقاف)، `tests/outbox-worker.test.ts`،
  `tests/core-live/outbox-relay-e2e.test.ts`. **لم يُنشَر، ولم يعمل باستمرارٍ على أيِّ مضيف.**

لا حدثَ صادراً آخر. عندما يظهرُ مستهلكٌ لحدثٍ جديد، يُكتَبُ هنا أوّلاً بمالكِه ومستهلكيه، ثمَّ يمرُّ بكتالوجِ Core.

## ٤. لماذا لا يُقرأُ Core مباشرةً بدلاً من الأحداث

قاعدةُ «لا قاعدةَ مشتركة» (`SERVICE_BOUNDARIES` B-4) وADR 0022 (التكاملُ عبرَ Core بعقود). النداءُ المتزامنُ
الوحيدُ المحتمل — التحقّقُ من الجلسة — مذكورٌ في `docs/ARCHITECTURE.md §٥` ويحتاجُ قراراً في Core.
