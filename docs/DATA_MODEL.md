# نموذجُ بياناتِ Trust وملكيّتُها

> **القاعدة:** Trust يملكُ قاعدتَه وحدَه (`DATABASE_URL` الخاصّ به). لا جدولَ هنا يقرأُ قاعدةَ غيرِه، ولا مفتاحَ أجنبيّاً
> إلى نظامٍ آخر. الهجراتُ في `migrations/NNNN_*.sql`، ويطبّقُها `scripts/db-migrate.mjs` ببصمةٍ لكلِّ ملفّ.

## ١. الجداول (عندَ `0002_neutral_person.sql`)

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
| `trust_schema_migrations` | Trust | `scripts/db-migrate.mjs` | رقمُ الهجرةِ واسمُها وبصمتُها `sha256`؛ تعديلُ هجرةٍ مطبَّقةٍ يُرفَض |

## ٢. أعمدةٌ موروثةٌ من Move أُزيلَت (H-3، TR-2)

`0002_neutral_person.sql` حذفَ من `trust_person`: `role` (`rider`/`driver`)، `driver_verified`، `vehicle_type`، `rating_average`،
`rating_count`، `city_id`، `city_name_ar`، `city_name_en` — هذه حقائقُ Move، ونسخُها هنا كان يجعلُ Trust مالكاً ثانياً لكلماتٍ لا يعرّفُها.
وأضافَ مكانَها `identity_verified`. لم تُعدَّلْ `0001` (الهجرةُ المطبَّقةُ ثابتة، وبصمتُها تُفحَص)، ولا بياناتَ فُقِدَت: لم تُطبَّقْ `0001`
على أيِّ بيئةٍ مشتركة. يُثبتُ `tests/pg/schema.test.ts` الأعمدةَ الباقيةَ بالترتيب وغيابَ المحذوفة. ولا تراجعَ آليّاً: المفرداتُ المحذوفةُ لا تعودُ.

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
- المحوُ نفسُه **حدثٌ من Core** (`core.identity.erased` مقترَح)، لا قرارٌ يتّخذُه Trust.
- لا حذفَ لبياناتِ أيِّ بيئةٍ مشتركةٍ في هذا العمل؛ الاختباراتُ تعملُ في مخطّطاتٍ مؤقّتةٍ تُحذَفُ بعدَها (`tests/pg/harness.ts`).
