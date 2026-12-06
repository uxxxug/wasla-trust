# واجهةُ HTTP لـ Trust

> **الحالة:** تصفُ ما يعملُ في `src/http/app.ts` عندَ آخرِ تغيير. كلُّ تغييرٍ في المسارات (تصنيف `contract-api`) يحدّثُ هذه الوثيقة في الطلبِ نفسِه.
> **الجمهور:** واجهةُ Trust نفسُها (`web/`) وأيُّ عميلٍ تطويريّ. لا يستهلكُها Core ولا Move ولا Market.

## ١. قواعدُ عامّة

- الجسمُ JSON بحدٍّ أقصى **8 KB**؛ الأكبرُ أو المعيبُ `400 {code:"invalid_request"}`.
- كلُّ جوابٍ `content-type: application/json; charset=utf-8` و`cache-control: no-store`.
- **No Block Oracle:** كلُّ ما لا يحقُّ للسائلِ رؤيتُه يعودُ `200 {"found":false}` حرفياً — رمزٌ مجهول، معيب، محجوب، ممحوّ، حسابُ خدمة، أو شخصٌ حظرَ السائل. لا `404` يفرّقُ بينها.
- **المصادقة (مؤقّتة):** رأسُ `x-identity-id: <uuid>`. بلا رأسٍ صالحٍ `401 {code:"unauthenticated"}`. **غيرُ آمنٍ خارجَ التطوير** — `docs/SECURITY.md` S-1.
- اللغة: `x-language: en` وإلّا `ar` (يحدّدُ اسمَ المدينةِ في البطاقةِ اليوم).

## ٢. المسارات

| المسار | الغرض | الجسم | الأجوبة |
| --- | --- | --- | --- |
| `GET /health` | فحصُ حياة، بلا مصادقة | — | `200 {ok:true}` |
| `POST /v1/network/people` | بطاقةُ ثقةِ شخص | `{wasla_code}` أو `{qr_token}` | `200` بطاقة · `200 {found:false}` · `503 WASLA_QR_UNAVAILABLE` (لا سرَّ توقيع) · `503 NETWORK_STORE_NOT_AVAILABLE` |
| `GET /v1/network/overview` | نظرتي: علاقاتي ودوائري ودعواتي الواردة وتزكياتي المعطاةُ والمستلَمة وحدودي | — | `200` · `503` |
| `GET /v1/network/circles/:circle_id` | دائرةٌ أملكُها أو أنا عضوٌ نشطٌ فيها | — | `200` · `404 CIRCLE_NOT_FOUND` |
| `POST /v1/network/commands` | أمرٌ واحد من القائمةِ المغلقة | انظر §٣ | `200 {ok:true, level?, circle_id?}` · `200 {found:false}` · `400` · `409 <reason>` |

## ٣. الأوامر (`POST /v1/network/commands`)

| `command` | الحقول | ملاحظات |
| --- | --- | --- |
| `relationship.set` | `wasla_code`, `state` ∈ `saved·restricted·blocked·none` | الحظرُ يقطعُ العضويّاتِ والتزكياتِ في الاتّجاهين |
| `circle.create` | `name` (1–40) | حدُّ 20 دائرةً للمالك |
| `circle.delete` | `circle_id` | للمالكِ فقط |
| `circle.invite` | `circle_id`, `wasla_code`, `note?` (≤140) | 50 مقعداً، 20 دعوةً/24 ساعة، مهلةُ 7 أيّام |
| `circle.respond` | `circle_id`, `action` ∈ `accept·decline` | |
| `circle.leave` | `circle_id` | |
| `circle.remove_member` | `circle_id`, `wasla_code` | للمالكِ فقط |
| `circle.notification_policy` | `circle_id`, `policy` ∈ `all·important·none` | للعضوِ النشط |
| `endorsement.give` / `endorsement.revoke` | `wasla_code` | يتطلّبُ `CIRCLE_MEMBER` على الأقلّ |
| `endorsement.display` / `endorsement.hide` | `wasla_code` (المزكّي) | موافقةُ صاحبِ الملفّ |

أسبابُ `409` قائمةٌ مغلقة: `SELF`، `INVALID`، `ACTOR_UNAVAILABLE`، `CIRCLE_NOT_FOUND`، `CIRCLE_LIMIT`، `MEMBER_LIMIT`،
`DAILY_INVITE_LIMIT`، `NOT_ELIGIBLE`، `ALREADY_MEMBER`، `ALREADY_INVITED`، `NOT_A_MEMBER`، `ENDORSEMENT_NOT_FOUND`
(و`SELF`/`INVALID` تُعادانِ `400`). سببٌ خارجَ القائمةِ من المخزنِ يُعامَلُ عطلاً `503`.

## ٤. مخطَّطٌ في الدفعاتِ القادمة (غيرُ موجودٍ اليوم)

| المسار المقترَح | القصّة | الدفعة |
| --- | --- | --- |
| `GET /v1/me/card` | بطاقتي ورمزُ QR الموقَّع | TR-4 |
| `GET /` | صفحةُ الويبِ الدنيا | TR-4 |
| `GET /v1/me/export` | تصديرُ بياناتي | TR-5 |
