# استضافةُ Trust المحلّيّة: حزمةُ Compose

**الحالة: حزمةٌ مختبَرةٌ محلّيًّا، لا نشر.** لا خادمَ ولا قاعدةَ إنتاجيّةَ لـTrust بعد. تشغيلُها على مضيفٍ تملكُه WASLA **إجراءُ
مالك**، ولا ينفّذُه وكيل.

| الملفّ | ما يفعل |
| --- | --- |
| `../Dockerfile` | صورةٌ واحدةٌ متعدّدةُ المراحل على `node:26-bookworm-slim` مثبَّتةٍ بالبصمة، تعملُ بالمستخدم `node`. الأوامرُ الثلاثة: الخادم، والناقل، والهجرة. |
| `compose.yaml` | PostgreSQL 17 (مثبَّتٌ بالبصمة، بلا منفذٍ منشور) ← `migrate` بدورِ `wasla_trust_owner` ← `api` بدورِ `wasla_trust_app` على `127.0.0.1` فقط ← `relay` (ملفّ `relay`، معطَّلٌ افتراضيًّا). الحاوياتُ `read_only` و`cap_drop: ALL` و`no-new-privileges`. |
| `postgres/initdb/20-trust-role-passwords.sh` | يضعُ كلمتَي مرورِ الدورَين من البيئةِ مرّةً واحدةً على قاعدةٍ فارغة، بعدَ `postgres/trust-roles.sql` (يُركَّبُ بالاسم `10-trust-roles.sql`). |
| `trust.env.example` | قائمةُ الأسرار بلا قيم. الملفُّ الحقيقيُّ `deploy/trust.env` مستثنى في `.gitignore`. |
| `compose-smoke.sh` | الإثباتُ المحلّيّ أدناه. |

## التشغيل (إجراءُ مالك)

```sh
cp deploy/trust.env.example deploy/trust.env && chmod 600 deploy/trust.env   # املأ كلَّ قيمةٍ بـ openssl rand -hex 32
docker compose -f deploy/compose.yaml --env-file deploy/trust.env up -d --build
# الناقلُ بعدَ توفّرِ عنوانِ أحداثِ Core ورمزِ الخدمة:
docker compose -f deploy/compose.yaml --env-file deploy/trust.env --profile relay up -d relay
```

TLS والاسمُ العامُّ ليسا في هذا الملفّ: الخادمُ على حلقةِ المضيفِ فقط، والوكيلُ العكسيُّ على المضيفِ مدخلٌ من المالك (DNS،
الشهادة). إن وُضِعَ وكيلٌ عكسيّ، اضبط `TRUST_TRUSTED_PROXY` (`docs/SECURITY.md`).

## ما يُثبِتُه `compose-smoke.sh`

أسرارٌ مؤقّتة ومجلّدُ بياناتٍ مؤقّت، ثمّ `down -v`. يتحقّقُ من:

1. صحّةُ الخادمِ على `127.0.0.1`، وخروجُ `migrate` بـ0، وتطبيقُ كلِّ الهجرات.
2. كلُّ جدولٍ يملكُه `wasla_trust_owner`، ولا دورَ منهما خارقٌ أو `BYPASSRLS`.
3. الخادمُ مضبوطٌ على `wasla_trust_app`.
4. دورُ التشغيلِ يدخلُ ويقرأ (ضابطٌ إيجابيّ)، ثمّ يُرفَضُ برسالةِ صلاحيّة: `CREATE`، و`TRUNCATE`، والكتابةُ في سجلِّ الهجرات.
5. إعادةُ تشغيلِ الخادم، ثمّ إعادةُ تشغيلِ القاعدةِ مع بقاءِ الخادمِ سليمًا.
6. الناقلُ بلا عنوانِ Core ورمزِه يخرجُ بـ2 (إعدادٌ مرفوض)، لا يعملُ صامتًا.

```sh
deploy/compose-smoke.sh                    # يبني الصورةَ ثمّ يشغّل
BUILD_NETWORK=host deploy/compose-smoke.sh  # مضيفٌ بلا جسرٍ افتراضيٍّ لـDocker
```

`TRUST_SMOKE_PREBUILT=1` يتخطّى البناء، و`TRUST_SMOKE_OVERRIDE=<ملف>` يضيفُ ملفَّ Compose ثانيًا لمضيفٍ لا تعملُ فيه شبكةُ
الحاويات كما هي. التشغيلُ بلا هذا الملفِّ هو وحدَه إثباتُ `compose.yaml` كما هو.

**غيرُ مثبَتٍ بعد:** لا وظيفةَ CI تشغّلُ هذا السكربت. إضافتُها تحتاجُ طلبَين بحسبِ `tools/doc-gate/WORKFLOW_PINS.json`
(بصمةُ الملفِّ أوّلًا ثمّ الملفّ)، وهما في الجولةِ التالية. لا نسخَ احتياطيَّ في هذه الحزمة بعد: مزوّدُه ومكانُه ومدّةُ استبقائه
قرارُ مالك.
