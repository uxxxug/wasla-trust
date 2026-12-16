# تشغيلُ ناقلِ الصادرِ بـsystemd (مثال)

**الحالة: مثالٌ مختبَرٌ محلّيّاً لا نشرٌ.** لا خادمَ ولا قاعدةَ إنتاجيّةَ لـTrust بعد، ولا قرارَ استضافة (BRIEF · المحظورات).
الوحداتُ هنا تصفُ **كيفَ** يعملُ الناقلُ عاملاً مستمرّاً ومراقَباً حينَ يُعتمَدُ خادم؛ ولا تُثبِتُ أنّه يعمل في أيِّ مكان.
التصميمُ والحدودُ في `docs/EVENTS.md` §3.2–§3.3.

| الوحدة | ما تفعل |
| --- | --- |
| `trust-outbox-relay.service` | `node dist/ops/outbox-relay.js --loop`: دورٌ كلَّ `TRUST_OUTBOX_RELAY_INTERVAL_MS` (5000 افتراضيّاً)، يتضاعفُ الانتظارُ عندَ تعذّرِ القاعدةِ أو رفضِ Core للاعتماد حتّى 5 دقائق. `SIGTERM` ⇒ يُنهي الدورَ الجاري ويخرجُ بـ0. رمزُ 2 (إعدادٌ مرفوض، ومنه Core مثبَّتٌ لا يقبلُ `trust.*`) لا يُعادُ تشغيلُه. |
| `trust-outbox-status.service` + `.timer` | كلَّ دقيقة `node dist/ops/outbox-status.js`: `0` ok، `4` degraded (يُعدُّ نجاحاً للوحدة)، `5` failing و`1` القاعدة ⇒ الوحدةُ فاشلة (يُربَطُ بـ`OnFailure=` أو بمراقبٍ خارجيّ). |

**ملفُّ البيئة** `/etc/wasla-trust/outbox-relay.env` (يملكُه root، `0600`):

```
DATABASE_URL=postgres://wasla_trust_app:…@127.0.0.1/wasla_trust   # دورُ التشغيلِ لا المالك (deploy/postgres/README.md)
TRUST_OUTBOX_RELAY=on
TRUST_CORE_EVENTS_URL=https://core.example.internal
TRUST_CORE_SERVICE_TOKEN=…            # اعتمادُ خدمةِ Trust في Core (service_name=wasla-trust)
TRUST_OUTBOX_RELAY_INTERVAL_MS=5000
TRUST_OUTBOX_RELAY_HEALTH_PORT=9464    # اختياريّ؛ 127.0.0.1 وحدَه
TRUST_OUTBOX_STALE_AFTER_MS=900000     # اختياريّ؛ عمرُ أقدمِ منتظِرٍ الذي يجعلُ الحالةَ degraded
```

**منفذُ الصحّة** (حينَ يُضبَط، على `127.0.0.1` وحدَه — لا يُكشَفُ خارجَ المضيف): `GET /healthz` ⇒ `200`/`503` حياةُ العامل
(آخرُ دورٍ نجحَ ولم يتأخّر)، و`GET /status` ⇒ حالةُ الصادرِ وحكمُها (`503` لـfailing).

**حدثٌ ميّت** يحجبُ أحداثَ حسابِه: أصلِح السببَ ثمَّ
`node dist/ops/outbox-requeue.js --event <uuid> --actor <اسمك> --reason "<السبب>"` — يُسجَّلُ في `trust_outbox_requeue`
(إلحاقيّ) ويعيدُه الناقلُ في دورِه التالي بميزانيّةِ محاولاتٍ جديدة. لا أمرَ لتخطّي حدث: ذلك قرارُ مالك.

**ما يُثبِتُه الاختبار:** `tests/pg/outbox-requeue.test.ts` يشغّلُ `--loop` فعلاً (يلتقطُ ما يُكتَبُ بعدَ بدئِه، منفذُ
الصحّة، `503` عندَ رفضِ الاعتماد، الإيقافُ بالإشارة)، و`tests/core-live/outbox-relay-e2e.test.ts` العاملَ أمامَ Core حقيقيٍّ
خلالَ انقطاعٍ وبعدَه. `systemd-analyze verify` يقبلُ الوحداتِ الثلاث (اعتراضُه الوحيدُ محلّيّ: لا `/usr/bin/node` على جهازِ الفحص). **لم تُشغَّل الوحداتُ نفسُها تحتَ systemd** (لا مضيفَ لذلك هنا).
