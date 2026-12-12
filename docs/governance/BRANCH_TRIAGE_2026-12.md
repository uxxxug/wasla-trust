# فرزُ فروعِ `wasla-trust` — 2026-12-12

> **المنهج:** لكلِّ فرعٍ بعيد: عددُ الالتزاماتِ غيرِ الموجودةِ في `main` (`git rev-list origin/main..B`)، هل هو سلفٌ لـ`main`،
> و`git cherry` (تطابقُ الرقع)، والطلبُ المرتبطُ ورأسُه (`headRefOid`) ونوعُ دمجِه. **لا يُحذَفُ فرعٌ إلّا بدليلِ أنّ محتواه في `main`
> أو أنّه مُستبدَلٌ بقرارٍ مسجَّل.** `main` عندَ الفرز: `63717cc`. عددُ الفروعِ البعيدةِ غيرِ `main`: 36. كلُّ SHA أدناه يبقى قابلاً للاستعادة من طلبِه (`refs/pull/N/head`).

## ١. مدموجٌ بالكامل (الفرعُ سلفٌ لـ`main`) — يُحذَف

22 فرعاً، لكلٍّ منها طلبٌ `MERGED` بالتزامِ دمج: `ci/core-pin-709c6b0` (#65)، `ci/core-pin-d329b7d-step2` (#61)، `ci/integrity-1.2.1-step2` (#52)،
`ci/integrity-1.2.2-step1` (#53)، `ci/integrity-1.2.2-step2` (#54)، `ci/pin-gate-workflows-actions-v7` (#47)، `ci/upgrade-gate-workflows-actions-v7` (#48)،
`feat/tr-7-core-identity-consumer` (#59)، `fix/export-identity-verification` (#63)، `gate/verifier-anchor-step1` (#38)، `gate/verifier-anchor-step1b` (#39)،
`gate/verifier-anchor-step2` (#40)، `gates/core-pin-709c6b0-step1` (#64)، `gates/core-pin-d329b7d-step1` (#60)، `gates/drift-in-ci` (#26)،
`gates/pins-private-repo-auth` (#22)، `gates/pins-statuses-permission` (#24)، `gates/private-repo-auth-workflow` (#23)، `gates/schema-drift-stage2` (#20)،
`gates/statuses-permission` (#25)، `test/core-live-bearer` (#49)، `test/issue-36-device-a11y-v2` (#62). **القرار: حذف** — صفرُ التزاماتٍ فريدة.

## ٢. مدموجٌ بالدمجِ المُسطَّح (squash) — رأسُ الفرعِ = رأسُ الطلبِ المدموج — يُحذَف

| الفرع | فريدة | الطلب | رأسُ الطلب = رأسُ الفرع | التزامُ الدمجِ في `main` | القرار |
| --- | --- | --- | --- | --- | --- |
| `ci/core-live-job` | 2 | #50 | `c09328f` ✓ | `bd023ad` | حذف — المحتوى في `main` |
| `ci/pin-all-actions` | 4 | #34 | `147e511` ✓ | `d812c49` | حذف |
| `ci/pin-integrity-1.2.1-step1` | 1 (`git cherry`: `-` = مطابق) | #51 | `951b45f` ✓ | `c45701c` | حذف |
| `feat/tr5-data-export` | 3 | #44 | `10e4977` ✓ | `2c303d3` | حذف |
| `gates/pins-all-workflows` | 2 | #33 | `8ba3877` ✓ | `373bb6b` | حذف |
| `test/trust-ownership-negative` | 2 | #43 | `8d44c86` ✓ | `29bd8e4` | حذف |

## ٣. مُغلَقٌ بلا دمجٍ ومُستبدَل — يُحذَف

| الفرع | الطلب | لماذا مُستبدَل | الدليل |
| --- | --- | --- | --- |
| `ci/bump-checkout-setupnode-v7` | #29 CLOSED | ترقيةُ v7 دخلت بمسارِ الطلبَين #47 + #48 | `main` يستعملُ `checkout@3d3c42e…` v7.0.1 و`setup-node@8fccf15…` v7.2.0 |
| `gates/pin-v7-hashes` | #28 CLOSED | بصماتُ v7 اعتُمدت في #47 | `WORKFLOW_PINS.json` |
| `gates/pin-checkout-setupnode-v7` | #19 CLOSED | كذلك | كذلك |
| `dependabot/github_actions/actions/setup-node-7` | #15 CLOSED | كذلك | `docs/governance/DEPENDENCY_LOG.md` سطر setup-node |
| `dependabot/npm_and_yarn/vitest-5.1.2` | #16 CLOSED | `ERESOLVE` مع `@types/node@20` وvitest 5 يشترطُ Node ≥ 22.12؛ القرارُ مسجَّلٌ بدليلِ تشغيل | `DEPENDENCY_LOG.md` سطر vitest؛ يُعادُ فتحُه بطلبِ هجرةٍ مخصَّص |
| `gates/private-repo-auth` | #21 CLOSED | استُبدِلَ بـ#22 + #23 (المسارُ ذو الطلبَين) | `docs/governance/GOVERNANCE.md §٦` |

## ٤. عملٌ **لم يصل إلى `main`** رغمَ أنّ طلبَه «MERGED» — يُنقَلُ ثمّ يُحذَف

| الفرع | فريدة | ما حدث | المحتوى المفقود | القرار |
| --- | --- | --- | --- | --- |
| `gate/trust-public-perms2` | 8 (منها `c97399e` و`b43502f` و`16696c6`) | الطلبُ #42 كان **مكدَّساً** على `gate/trust-public-perms-pins1`؛ دُمِجَ #41 (القاعدة) في `main` بالتسطيحِ أوّلاً، ثمّ دُمِجَ #42 **في فرعِ القاعدةِ لا في `main`** (التزامُ الدمج `f1596a4` هو رأسُ `gate/trust-public-perms-pins1`) | الخطوةُ 2/2 بعدَ عودةِ المستودعِ إلى العامّ: `persist-credentials: false` في `doc-gate.yml` و`doc-gate-integrity.yml`، وإسقاطُ `statuses: read` من الفاحص. **`main` اليومَ ما زالَ `persist-credentials: true` و`statuses: read`**، بينما `tools/doc-gate/README.md §٤.١-ب` يصفُ الحالةَ «بعدَ دمجِ الخطوة 2» كأنّها قادمة | **يُنقَلُ** بمسارِ الطلبَين من جديد على `main` الحاليّ (الملفّاتُ تغيّرت منذ: v7) — موجة الحوكمة في `docs/EXECUTION_STATE_2026-12.md`؛ ثمّ يُحذَفُ الفرعان |
| `gate/trust-public-perms-pins1` | 5 | قاعدةُ #42 بعدَ دمجِ #41؛ رأسُه `f1596a4` | لا شيءَ غيرَ ما في الصفِّ السابق | يُحذَفُ مع السابق بعدَ النقل |

## ٥. النتيجة

- **يُحذَفُ الآن:** 34 فرعاً (§١ + §٢ + §٣).
- **يُبقى مؤقّتاً:** 2 (§٤) حتى يُدمَجَ النقل.
- **`main`:** محميّ (Ruleset `28848696`).
