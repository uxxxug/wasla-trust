# أدلّةٌ محفوظة

ملفّاتٌ أُبقيَت لأنّها دليلٌ على قياسٍ أو تشغيلٍ مسمّى، لا لأنّها مخرجاتُ تشغيلٍ محلّيّ. المخرجاتُ نفسُها (`test-results/`،
`playwright-report/`، `.core-live/`، `node_modules`) غيرُ متتبَّعة، و`tests/repo-hygiene.test.ts` يُفشِلُ أيَّ إيداعٍ لها.

| الملفّ | ما هو | مصدرُه |
| --- | --- | --- |
| `gates-ci-runs-20261207.md` | أرقامُ تشغيلاتِ CI لدفعةِ البوّابات | مقروءةٌ من GitHub API (2026-12-07) |
| `issue-36-network-20261211.json` | قياسُ Issue #36 (Chromium، Pixel 7: Slow 4G حاجزٌ وSlow 3G مقيس) بتاريخ `measured_at` 2026-12-11T12:56Z | أُودِعَ خطأً في `test-results/issue-36-network.json` مع `264bf60` (خطوة 1/2 لوظيفةِ المتصفّح)؛ نُقِلَ هنا بالبايتاتِ نفسِها. القياسُ الحيُّ لكلِّ تشغيلٍ هو الأثرُ `issue-36-network` في وظيفةِ «Real browser (Issue 36)»، لا هذا الملفّ |

ما حُذِفَ في التنظيف (2026-12-13):

- `node_modules` — **رابطٌ رمزيٌّ** إلى المسارِ المطلقِ `/home/user/workspace/wasla/repos/trust-main/node_modules` على جهازِ
  وكيلٍ سابق، أُودِعَ في #80 (`dc987f0`) لأنّ `.gitignore` كانَ `node_modules/` (يطابقُ المجلّداتِ لا الروابط). لا يعملُ على
  أيِّ جهازٍ آخر، و`npm ci` يرفضُ الكتابةَ عبرَه. لا محتوى فيه يستحقُّ الحفظ.
- `test-results/.last-run.json` — حالةُ آخرِ تشغيلٍ محلّيٍّ لـPlaywright (`{"status":"passed","failedTests":[]}`) من `264bf60`؛
  لا يدلُّ على شيءٍ خارجَ ذلك الجهاز.
