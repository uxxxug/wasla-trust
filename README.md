# وصلة ترست — WASLA Trust

**منتجٌ مستقلٌّ في منظومةِ WASLA (وَصْلة)، ومصدرُ هويّةٍ مستقلّ (ADR 0001):** بطاقةُ ثقةٍ بمعرّفِ وصلةَ (`WSL-XXXX-XXXX-C`) ورمزِ QR موقَّع، وعلاقاتٌ
يقرّرُها صاحبُها (حفظ · تقييد · حظر)، ودوائرُ بالدعوةِ والموافقة، وتزكياتٌ بموافقتينِ مع تنبيهٍ أنّها رأيٌ لا توثيق.
يُستخدَمُ **وحدَه** دونَ WASLA Move Pro ودونَ WASLA Market.

> **ليس جاهزاً للنشر.** لا نشرَ إنتاجيّاً. المصادقةُ الحاليّةُ بجلسةِ Core (TR-6) مختبَرةٌ ضدَّ Core حقيقيٍّ في CI (`Verify against real Core (bearer)`) لا ضدَّ نشرٍ؛ وبقرارِ المالك (ADR 0001) تصيرُ وضعاً قديماً اختيارياً حينَ تُنفَّذُ حساباتُ Trust وجلساتُها الأصيلة (TR-8). الحالةُ التفصيليّة: `docs/EXECUTION_STATE_2026-12.md`.

## الوثائق

| الوثيقة | ما فيها |
| --- | --- |
| [`docs/MVP.md`](docs/MVP.md) | ما يستطيعُ المستخدمُ فعلَه في النسخةِ الأولى، وما ليسَ فيها، ومقياسُ قبولِها |
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | المكوّنات، والحدودُ مع Core (Trust يملكُ حساباتِه وهويّتَه؛ Core طبقةُ ربطٍ بينَ الحسابات؛ لا قاعدةَ مشتركة) |
| [`docs/adr/`](docs/adr/README.md) | قراراتُ Trust — ADR 0001: مصدرُ هويّةٍ مستقلّ، والتوثيقُ لا يمنحُ صلاحيّاتٍ في تطبيقٍ آخر |
| [`docs/EXECUTION_STATE_2026-12.md`](docs/EXECUTION_STATE_2026-12.md) | حالةُ التنفيذِ الحاليّة لاستئنافِ العمل: الموجة، المنجَز، الطلبات، الاختبارات، المفتوح، ما يحتاجُ المالك |
| [`docs/DATA_INVENTORY.md`](docs/DATA_INVENTORY.md) | جردُ البيانات: التصنيف، الغرض، التقليل، الوصول، الاستبقاء — بوعيٍ بنظامِ حمايةِ البياناتِ الشخصيّةِ السعوديّ (PDPL) |
| [`docs/LEGACY_IDENTIFIERS.md`](docs/LEGACY_IDENTIFIERS.md) | المعرّفاتُ التقنيّةُ القديمةُ التي تبقى عمداً (أسماءُ أعمدةٍ ومتغيّراتٍ وحزم) وسببُ بقائها |
| [`docs/governance/BRANCH_TRIAGE_2026-12.md`](docs/governance/BRANCH_TRIAGE_2026-12.md) | فرزُ كلِّ الفروع: الالتزاماتُ الفريدة، الفرقُ عن `main`، القرار |
| [`docs/DATA_MODEL.md`](docs/DATA_MODEL.md) | الجداولُ وملكيّتُها والهجرات |
| [`docs/API.md`](docs/API.md) | مساراتُ HTTP |
| [`docs/EVENTS.md`](docs/EVENTS.md) | الأحداثُ المستهلَكةُ والمُصدَرة (مقترحاتٌ غيرُ معتمدة) |
| [`docs/SECURITY.md`](docs/SECURITY.md) | المخاطرُ ومعالجتُها |
| [`docs/TESTING.md`](docs/TESTING.md) | الاختباراتُ وCI |
| [`docs/governance/GOVERNANCE.md`](docs/governance/GOVERNANCE.md) | بوّابةُ التوثيقِ وحالةُ الحماية |
| [`docs/HANDOVER_AUDIT.md`](docs/HANDOVER_AUDIT.md) | تدقيقُ الاستلامِ عندَ `9b9083e` |
| [`docs/PROVENANCE.md`](docs/PROVENANCE.md) | أصلُ كلِّ ملفٍّ منقولٍ من Move |
| [`ROADMAP.md`](ROADMAP.md) | الدفعاتُ وسجلُّ التنفيذ |

## التشغيلُ المحلّيّ

```bash
npm ci
npm run typecheck
npm test                                  # بلا قاعدة
DATABASE_URL=postgresql://… TRUST_REQUIRE_DATABASE=1 npm test   # مع PostgreSQL
node scripts/db-migrate.mjs up            # يطبّقُ migrations/ على قاعدةِ Trust وحدَها
npm run build && TRUST_DEV_AUTH=1 npm start   # 127.0.0.1:8090، وضعُ تطويرٍ غيرُ آمن، مخزنٌ في الذاكرة (محظورٌ عندَ NODE_ENV=production)
npm run build && CORE_BASE_URL=https://core.example npm start   # وضعُ Core: Authorization: Bearer يُتحقَّقُ منه لدى Core (TR-6)
# بلا أحدِهما يرفضُ الخادمُ الإقلاع. الإنتاجُ يشترطُ CORE_BASE_URL بـhttps وDATABASE_URL ولا يقبلُ TRUST_DEV_AUTH.
curl -XPOST localhost:8090/v1/dev/enrollments -H 'content-type: application/json' -d '{"display_name":"Noura"}'
```

## الحالةُ باختصار

| الطبقة | الحالة |
| --- | --- |
| المعرّفُ العامُّ `WSL` ورمزُ `WQ1` | منفَّذانِ ومختبَران، بمتّجهاتٍ مشتركةٍ مع Core (ADR 0021) |
| قواعدُ الشبكة (المستويات، الحدود، No Block Oracle، التزكيات) | منفَّذةٌ في مخزنِ الذاكرةِ ومختبَرة |
| مخزنُ PostgreSQL | عاملٌ (TR-3): معاملةٌ لكلِّ أمر وقفلٌ استشاريٌّ للحصص؛ مجموعةُ المطابقةِ نفسُها خضراءُ على الذاكرة وPostgreSQL؛ يُستعمَلُ حينَ يوجدُ `DATABASE_URL` |
| HTTP | خمسةُ مسارات + تسجيلٌ تطويريّ؛ البطاقةُ محايدةٌ بلا مفرداتِ Move؛ المصادقةُ بجلسةِ Core (TR-6، Fail-Closed) أو تطويريّةٌ محليّةٌ بـ`TRUST_DEV_AUTH=1`؛ لا إقلاعَ بلا أحدِهما |
| بطاقتي ورمزُ QR | `GET /v1/me/card` و`GET /v1/me/card/qr.svg` و`card.rotate_qr` على المخزنين (TR-4)؛ صفحتانِ على `/`: صفحةُ التطوير (`web/`، `TRUST_DEV_AUTH=1` وحدَه) وصفحةُ الحسابِ الأصيل (`web/account/`، `TRUST_AUTH_MODE=native`: دخولٌ وتسجيلٌ واستعادةٌ وبطاقتي وQR والجلسات، الرمزُ في الذاكرةِ وحدَها — F-T02) |
| CI وبوّابةُ التوثيق | `Verify without a database`، `Verify against PostgreSQL`، `doc-gate`، `doc-gate-selftest` |

## مبادئُ الكود

1. **الخادمُ مرجعُ الحقيقة.** المستوى يُحسَبُ في الخادم، وأيُّ قيمةٍ مجهولةٍ تُغلَقُ إلى `NONE`.
2. **No Block Oracle.** كلُّ ما لا يُرى يعودُ `{found:false}` بالجوابِ نفسِه.
3. **الموافقةُ لا تُستنتَج.** التزكيةُ موافقتانِ تُسحَبُ كلٌّ منهما وحدَها.
4. **الحدودُ حصص:** 20 دائرة، 50 مقعداً، 20 دعوةً في 24 ساعة.
5. **الحظرُ يقطعُ كلَّ صلة** في الأمرِ نفسِه.
