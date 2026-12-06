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

`src/trust/store/pg.ts` **غيرُ عامل** اليوم: ينادي دوالَّ `network_*` غيرَ موجودة (`HANDOVER_AUDIT` H-1).
البديلُ في TR-3: مخزنٌ يكتبُ الجداولَ أعلاه بعباراتٍ مباشرةٍ في **معاملةٍ واحدةٍ لكلِّ أمر**، مع قفلٍ استشاريٍّ
(`pg_advisory_xact_lock`) على الفاعلِ لحدودِ الحصص، ويُختبَرُ **بالمجموعةِ نفسِها** التي تحكمُ مخزنَ الذاكرة.

## ٤. الاستبقاءُ والمحو

- `circle_consent_log` إلحاقيٌّ: لا تحديثَ ولا حذفَ لصفوفِه؛ محوُ الشخصِ يجعلُ مراجعَه `null` (`on delete set null`).
- المحوُ نفسُه **حدثٌ من Core** (`core.identity.erased` مقترَح)، لا قرارٌ يتّخذُه Trust.
- لا حذفَ لبياناتِ أيِّ بيئةٍ مشتركةٍ في هذا العمل؛ الاختباراتُ تعملُ في مخطّطاتٍ مؤقّتةٍ تُحذَفُ بعدَها (`tests/pg/harness.ts`).
