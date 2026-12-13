# تطبيقُ Trust (Flutter) — الحالةُ والأدلّةُ لكلِّ منصّة

الشيفرة: `apps/flutter/` (انظر `apps/flutter/README.md`). سيرُ العمل: `.github/workflows/flutter-apps.yml`.
التطبيقُ يستخدمُ **حساباتِ TR-8 وجلساتِها المعتمة وحدَها** (`/v1/auth/*`)؛ لا جلسةَ Core ولا Market ولا Move Pro،
ولا تخزينَ مشترَكًا بينَ المنتجات (قرارُ المالك §5.1، ADR 0001). التحقّقُ في Trust لا يمنحُ صلاحيّاتٍ في أيِّ منتجٍ آخر.

## ما يُثبَتُ لكلِّ منصّةٍ في CI

| المنصّة | الوظيفة | بناء | تشغيلٌ واختبارٌ على الجهاز | التخزينُ الآمنُ الحقيقيّ | خادمٌ حقيقيّ |
| --- | --- | --- | --- | --- | --- |
| Linux | `flutter: Linux desktop (real Trust backend on PostgreSQL)` | `flutter build linux --release` | `integration_test` تحتَ Xvfb | libsecret (gnome-keyring) | نعم: Trust على PostgreSQL 17، `TRUST_E2E_REQUIRED=1` |
| Web/PWA | `flutter: Web/PWA (headless Chrome)` | `flutter build web --release` + `manifest.json` و service worker | `flutter drive` في Chrome بلا واجهة | WebCrypto | لا |
| Android | `flutter: Android (APK + emulator)` | `flutter build apk --release` (مفتاحُ التطوير) | `integration_test` على محاكي API 35 (KVM) | Android Keystore | لا |
| Windows | `flutter: Windows desktop` | `flutter build windows --release` | `integration_test` | DPAPI | لا |
| macOS | `flutter: macOS desktop + iOS simulator` | `flutter build macos --release` بلا توقيع | `integration_test` | Keychain (سلسلةُ الدخول حتّى يتوفّرَ التوقيع) | لا |
| iOS | الوظيفةُ نفسُها | `flutter build ios --release --no-codesign` | `integration_test` على محاكي iPhone | Keychain | لا |

«بناءٌ» و«اختبارٌ على محاكٍ» **ليسا** تثبيتًا لدى مستخدمٍ ولا نشرًا في متجر. رابطُ أوّلِ تشغيلٍ أخضرَ لكلِّ وظيفةٍ يُسجَّلُ في `ROADMAP.md`.

## محاكي Android: لماذا علِقَ ثمّ كيفَ يفشلُ الآن بسرعة

في #72 علِقَت خطوةُ المحاكي 40 دقيقةً في `adb wait-for-device` حتّى ألغاها حدُّ الوظيفة، بلا أيِّ سجلّ. السبب:
`cmdline-tools/latest` في صورةِ المشغِّلِ أقدمُ من بياناتِ SDK XML v4 (التحذيرُ في السجلّ)، فيكتبُ `avdmanager` القديمُ
الـAVD تحتَ `~/.android/avd` بينما يبحثُ المحاكي الحديثُ — مع `XDG_CONFIG_HOME` المضبوطِ على المشغِّل — تحتَ
`$XDG_CONFIG_HOME/.android/avd`، فيخرجُ فورًا («Unknown AVD name») وينتظرُ `adb` إلى الأبد.
`apps/flutter/ci/android-emulator-test.sh` الآن: يثبّتُ `ANDROID_AVD_HOME` للأداتين، ويحدّثُ `cmdline-tools`، ويتحقّقُ
أنّ المحاكي يرى الـAVD قبلَ الإقلاع، ويفحصُ بقاءَ عمليّةِ المحاكي أثناءَ الإقلاع، ويحدُّ الإقلاعَ بـ600 ثانية، ويطبعُ
`emulator.log` عندَ أيِّ فشل؛ وللخطوةِ حدٌّ زمنيٌّ خاصٌّ (35 دقيقة). لا تخطٍّ: غيابُ `/dev/kvm` فشل.

## سباقُ `pumpAndSettle` مع التخزينِ الآمن، وحدُّ خطوةِ iOS

بعدَ إصلاحِ الإقلاع فشلَ اختبارُ Android مرّةً (تشغيلُ `49053818465`) عندَ `app_flow_test.dart:44`: لم يوجد `account-email`
بعدَ تسجيلِ الدخول. السبب: أثناءَ انتظارِ كتابةِ Keystore الحقيقيّة لا يتحرّكُ شيءٌ على الشاشة (الزرُّ معطَّلٌ فقط)، فيعودُ
`pumpAndSettle` قبلَ `setState`. الاختبارُ الآن يضخُّ الإطاراتِ حتّى يظهرَ العنصرُ بحدٍّ 30 ثانية (`pumpUntilFound`) ثمّ يُجري
**التأكيدَ نفسَه**؛ لا تخطٍّ ولا تخفيف. وعلِقَت خطوةُ iOS مرّتينِ بعدَ «Xcode build done» بلا مخرجاتٍ حتّى أُلغيَت (الصورةُ
والمحاكي نفسُهما في التشغيلِ الناجحِ الذي استغرقَ 8.5 دقيقة)؛ سببُه غيرُ مثبَتٍ بعد، فللخطوةِ الآن حدٌّ 20 دقيقة كي تفشلَ
صراحةً بدلَ استهلاكِ حدِّ الوظيفة (60 دقيقة).

## ما يحتاجُ المالك

انظر «ما يحتاجُ المالك» في `apps/flutter/README.md`: توقيعُ Android وApple وWindows، حساباتُ المتاجر، FCM/APNs،
نطاقُ الروابطِ العميقة، وتثبيتُ معرّفِ التطبيق. هذه حواجزُ خارجيّة؛ لا تُوصَفُ المنصّةُ بأنّها جاهزةٌ للإنتاجِ قبلَها.
