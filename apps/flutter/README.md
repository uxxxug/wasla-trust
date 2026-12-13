# تطبيقُ وصلة ثقة (Flutter) — `apps/flutter`

تطبيقُ Trust الأصيلُ لكلِّ المنصّات من شيفرةٍ واحدة. **هويّةُ Trust وحدَها:** حساباتُ TR-8 وجلساتُها المعتمة (`/v1/auth/*`) — لا جلسةَ Core ولا Market ولا Move Pro تُقبَلُ هنا، ولا يُشارَكُ أيُّ تخزينٍ أو جلسةٍ مع تطبيقٍ آخر (قرارُ المالك؛ ADR 0001).

| المسار | ما فيه |
| --- | --- |
| `packages/wasla_app_kit/` | حزمةٌ **تقنيّةٌ** مشتركةٌ بينَ تطبيقاتِ المنتجاتِ الثلاثة (نسخةٌ مطابقةٌ في كلِّ مستودعِ منتج): مخزنُ جلسةٍ مربوطٌ بمنتجٍ واحد، عميلُ HTTP يصنّفُ كلَّ خطأ، محلِّلُ روابطَ عميقة، حالةُ الإشعارات. تشاركُ **الشيفرةَ لا الحالة**. |
| `trust_app/` | التطبيق: دخول/تسجيل، التحقّقُ من الجلسةِ لدى الخادمِ عندَ الإقلاع، خروج، رابطُ `waslatrust://card/<code>`، واجهةٌ عربيّةٌ RTL. |
| `ci/` | تثبيتُ Flutter المثبَّت (`FLUTTER_VERSION`) وتشغيلُ محاكي Android. |

## العزلُ بينَ المنتجات (ما يُختبَرُ فعلًا)

1. **نظامُ التشغيل:** كلُّ منتجٍ تطبيقٌ مستقلٌّ بمعرّفِه (`sa.wasla.wasla_trust`) ومخطّطِ روابطِه (`waslatrust`)، فـKeystore/Keychain/libsecret/DPAPI/أصلُ الويب منفصلةٌ أصلًا.
2. **التطبيق:** كلُّ سجلِّ جلسةٍ يحملُ وسمَ منتجِه؛ سجلٌّ لمنتجٍ آخرَ أو بلا وسمٍ يُرفَضُ ويُحذَف (`ForeignProductRejected`)، وعميلُ HTTP يرفضُ مخزنَ منتجٍ آخر، ورابطُ منتجٍ آخرَ يُرفَض.
3. **الخادم (حقيقيّ):** `integration_test/real_backend_test.dart` يقدّمُ لخادمِ Trust الحقيقيِّ (على PostgreSQL) رمزًا بشكلِ Move Pro (JWT) ورمزًا بشكلِ Market (معتم) فيرفضُهما `401`، ورمزًا أُلغيَ بالخروجِ فيرفضُه `401`.

## الاختبارات

| الطبقة | الملف | الخلفيّة |
| --- | --- | --- |
| وحدة (الحزمة) | `packages/wasla_app_kit/test/kit_test.dart` (27) | لا شبكة |
| واجهة | `trust_app/test/app_test.dart` (5) | خادمٌ وهميٌّ في الذاكرة |
| على الجهاز | `trust_app/integration_test/app_flow_test.dart` | خادمٌ وهميّ + **تخزينُ المنصّةِ الآمنُ الحقيقيّ** |
| على الجهاز + خادمٌ حقيقيّ | `trust_app/integration_test/real_backend_test.dart` | Trust حقيقيٌّ (`TRUST_AUTH_MODE=native`) على PostgreSQL؛ `TRUST_E2E_REQUIRED=1` يجعلُ غيابَه فشلًا |

```bash
cd apps/flutter/trust_app
flutter test                                              # واجهة
xvfb-run -a flutter test integration_test/app_flow_test.dart -d linux
xvfb-run -a flutter test integration_test/real_backend_test.dart -d linux \
  --dart-define=TRUST_E2E_BASE=http://127.0.0.1:8090/ --dart-define=TRUST_E2E_REQUIRED=1
```

## حالةُ المنصّات

الحالةُ تُقرأُ من `.github/workflows/flutter-apps.yml` ومن أدلّةِ الأشواطِ المذكورةِ في `docs/APPS.md`؛ «بناءٌ» لا يعني «تثبيتٌ لدى مستخدم» ولا «نشرٌ في متجر».

## ما يحتاجُ المالك (عوائقُ خارجيّة)

- **توقيعُ Android للمتجر** (keystore الإصدار + حسابُ Google Play). الـAPK الحاليُّ موقَّعٌ بمفتاحِ التطوير.
- **Apple:** حسابُ Apple Developer، شهاداتُ التوقيعِ وملفّاتُ التزويد (iOS/macOS)، وتوثيقُ macOS (notarization)، وحسابُ App Store Connect. البناءُ الحاليُّ بلا توقيع.
- **Windows:** شهادةُ توقيعِ الشيفرة وحسابُ Microsoft Store (أو قرارُ توزيعٍ آخر).
- **الإشعاراتُ الفوريّة:** مشروعُ Firebase (FCM) وملفّاتُه، ومفتاحُ APNs. بدونِها يعرضُ التطبيقُ «غيرُ مهيّأة» ولا يدّعي العمل.
- **روابطُ https (App Links / Universal Links):** نطاقٌ مملوكٌ وملفّا `assetlinks.json` و`apple-app-site-association`. المخطّطُ المخصّصُ `waslatrust://` يعملُ بلا نطاق.
- **معرّفُ التطبيق** `sa.wasla.wasla_trust` مؤقّت؛ يُثبَّتُ بقرارِ المالكِ قبلَ أوّلِ رفعٍ لمتجر.
- **الويب/PWA:** خادمُ Trust بلا CORS، فنسخةُ الويبِ تعملُ من الأصلِ نفسِه فقط (تُقدَّمُ من خادمِ Trust أو خلفَ وكيلٍ واحد). لم يُغيَّر الخادم.
