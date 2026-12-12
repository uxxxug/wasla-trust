# أصلُ كلِّ ملفّ — وما لم يُنقَل

هذا المستودعُ نسخةٌ مستقلّةٌ من طبقةِ الثقةِ داخلَ MOVE القديم (`uxxxug/waslah-move` — مشروعُ Move القديم، **أرشيفٌ وتاريخٌ فقط، ليس المنتج**؛ والمنتجُ الحاليُّ هو WASLA Move Pro في `uxxxug/wasla-move-pro`). الغرضُ من هذا الملفِّ أن يجيبَ
عن سؤالٍ واحدٍ بلا تخمين: **من أين جاءَ هذا السطر؟**

## المصدر

- المستودع: `uxxxug/ceezr` (MOVE) — **اسمٌ سابق**: أُعيدَت تسميةُ المستودعِ إلى `uxxxug/waslah-move` (أرشيف). «Ceezr» لم يعُد اسمَ أيِّ منتجٍ حاليّ (كان اسماً سابقاً لـMove Pro).
- اللحظةُ المنقولة: `2026-12-04`، فرعُ `main` كما استُنسخَ في مساحةِ العمل.
- لم يُعدَّل في MOVE أيُّ ملفٍّ لأجلِ هذا النقل. النقلُ قراءةٌ فقط، وهذا شرطٌ لا رجعةَ فيه.

## المنقولُ حرفيًّا (بتعديلِ الاستيرادِ وحدَه)

| هنا | هناك |
| --- | --- |
| `src/domain/wasla-code.ts` | `packages/domain/identity/wasla-code.ts` |
| `src/domain/wasla-code.vectors.json` | `packages/domain/identity/wasla-code.vectors.json` |
| `src/domain/qr-token.ts` | `packages/domain/identity/qr-token.ts` |
| `src/domain/result.ts` | `packages/shared/result/index.ts` |
| `src/trust/contracts.ts` | `packages/application/network/trust-network.ts` |
| `src/trust/resolve.ts` | `packages/application/identity/resolve-network-contact.ts` |
| `src/trust/store/pg.ts` | `packages/infrastructure/network/trust-network-adapters.ts` |
| `src/trust/qr.ts` | `packages/infrastructure/identity/wasla-qr-token.ts` |

المتّجهاتُ (`wasla-code.vectors.json`) لم تُعَد كتابتُها: هي عقدٌ مشتركٌ بين TS وSQL، وتغييرُها
تغييرُ عقدٍ لا تحديثُ توقُّع.

## المنقولُ فكرًا لا سطرًا

`src/trust/store/memory.ts` و`migrations/0001_trust_schema.sql`: قواعدُ `WR-64` كانت مكتوبةً
داخلَ دوالِّ plpgsql (`network_person` و`network_overview` و`network_circle` و`network_command`
في `20261201120000_wr_64_network_relationships_circles.sql`). هنا أُعيدت كتابتُها بـTypeScript
لتكونَ قابلةً للاختبارِ بلا قاعدة، مع الحفاظِ على:

- ترتيبِ المستويات: `BLOCKED` ← `RESTRICTED` ← `ACTIVE_ENGAGEMENT` ← `CIRCLE_MEMBER` ←
  `VERIFIED_COUNTERPART` ← `REQUEST_PENDING` ← `SAVED_CONTACT` ← `NONE`.
- `network_share_circle`: الملكيّةُ أو العضويّةُ النشطةُ المشتركة.
- `network_visible_target`: المحوُ والحجبُ والطاقمُ وحجبُ السائلِ كلُّها `{found:false}`.
- الحدودِ: 20 دائرة، 50 مقعدًا (نشطٌ أو مدعوٌّ حيّ)، 20 دعوةً في 24 ساعة.
- الحظرِ الذي يقطعُ العضويّاتِ والتزكياتِ في الاتّجاهين، والتقييدِ الذي يُخفي الدعوةَ عن
  المدعوِّ وحدَه.

## ما لم يُنقَل — بقرار

- **جداولُ MOVE الداخليّة** (`users` · `cities` · `orders` · `drivers` · `riders`): الثقةُ
  هنا لا تقرأُ قاعدةَ غيرِها. الشخصُ `identity_id` من CORE، والمدينةُ باسمها، والرحلةُ
  `trust_engagement` يُغذّيهِ حدث.
- **الحالاتُ الميدانيّةُ** (`mobility-routine` · `circle-first` · `deliver-mobility-apology-notice`):
  هذه تنفيذُ عملٍ في MOVE، لا شبكةُ ثقة.
- **الدردشةُ المباشرة** (`WR-72` · `WR-73` · `WR-75`): سطحٌ آخرُ، ولا يدخلُ في هذه النسخة.
- **مسارُ MOVE في البوّابة** (`apps/gateway/src/routes/trust-network.ts`): استُبدلَ بخادمٍ
  مستقلٍّ في `src/http/app.ts` يحملُ الحالاتِ نفسَها.
