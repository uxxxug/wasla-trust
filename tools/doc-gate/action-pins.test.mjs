/**
 * الغرض: حارسٌ دائمٌ يمنعُ إدخالَ إجراءٍ خارجيٍّ على وسمٍ متحرّكٍ في أيِّ ملفِّ سيرِ عملٍ تحتَ
 *   `.github/workflows/**` — لا في `doc-gate.yml` و`doc-gate-integrity.yml` وحدَهما.
 *   `pins.test.mjs` يحرسُ بصمةَ الملفِّ كاملًا (فيُفشِلُ أيَّ تعديلٍ بلا بصمةٍ معتمَدةٍ سلفًا)،
 *   لكنّه لا يقرأُ محتوى السطرِ: تعديلٌ يُضيفُ `uses: actions/foo@v3` داخلَ ملفٍّ بصمتُه معتمَدةٌ
 *   كان يمرُّ لو أُضيفت البصمةُ الجديدةُ في طلبٍ سابق. هذا الاختبارُ يقرأُ الأسطرَ نفسَها.
 * الحالة: منفَّذ. يُشغَّلُ بـ`node --test tools/doc-gate/` (خطوةٌ في ci.yml).
 * ينتمي إلى: tools/doc-gate
 *
 * لماذا SHA كامل: الوسمُ (`@v4`، `@v7`) مرجعٌ قابلٌ لإعادةِ التوجيهِ من المستودعِ المُصدِرِ في أيِّ
 * لحظةٍ وبلا أثرٍ في مستودعِنا؛ الـSHA الأربعونيّ يُثبِّتُ الشيفرةَ التي راجعناها بالضبط.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const WORKFLOWS = ".github/workflows";
const FULL_SHA = /^[0-9a-f]{40}$/;

/** يقرأُ كلَّ ملفٍّ YAML/YML تحتَ .github/workflows (بلا تعمّقٍ في مجلداتٍ فرعية، فلا مجلداتَ اليوم). */
function workflowFiles(dir = WORKFLOWS) {
  const found = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...workflowFiles(path));
    else if (/\.ya?ml$/.test(entry.name)) found.push(path);
  }
  return found.sort();
}

/** كلُّ قيمةِ `uses:` في الملفّ، مع رقمِ السطر، بعدَ إسقاطِ التعليقِ اللاحق. */
function usesEntries(path) {
  const out = [];
  readFileSync(path, "utf8")
    .split("\n")
    .forEach((line, index) => {
      const match = /^\s*(?:-\s*)?uses:\s*([^\s#]+)\s*(?:#.*)?$/.exec(line);
      if (match) out.push({ line: index + 1, value: match[1] });
    });
  return out;
}

test("سيرُ العملِ موجودٌ فعلًا — لا يمرُّ الحارسُ على قائمةٍ فارغة", () => {
  const files = workflowFiles();
  assert.ok(files.length >= 3, `وُجِدَ ${files.length} ملفَّ سيرِ عملٍ فقط — الحارسُ لا يجبُ أن ينجحَ على لا شيء`);
  const totalUses = files.reduce((n, f) => n + usesEntries(f).length, 0);
  assert.ok(totalUses > 0, "لا سطرَ `uses:` واحدًا في كلِّ الملفّات — القارئُ معطوبٌ لا المستودعُ نظيف");
});

test("كلُّ إجراءٍ خارجيٍّ مثبَّتٌ على SHA كاملٍ — والوسومُ المتحرّكةُ مرفوضةٌ في كلِّ الملفّات", () => {
  const violations = [];
  for (const file of workflowFiles()) {
    for (const { line, value } of usesEntries(file)) {
      if (value.startsWith("./")) continue; // إجراءٌ محليٌّ في المستودعِ نفسِه
      if (value.startsWith("docker://")) continue; // صورةٌ، لا إجراءُ GitHub — تُثبَّتُ بالوسمِ لا بالـSHA هنا
      const at = value.lastIndexOf("@");
      const ref = at === -1 ? "" : value.slice(at + 1);
      if (!FULL_SHA.test(ref)) {
        violations.push(`${file}:${line}  uses: ${value}  ← المرجعُ «${ref || "(بلا مرجع)"}» ليس SHA كاملًا`);
      }
    }
  }
  assert.deepEqual(
    violations,
    [],
    `إجراءاتٌ على وسمٍ متحرّكٍ أو مرجعٍ غيرِ مثبَّت:\n${violations.join("\n")}\n` +
      "ثبِّتْها على SHA الأربعينيّ مع تعليقٍ بالوسم: `uses: owner/action@<40 hex> # vX`",
  );
});

test("التعليقُ بالوسمِ مرافقٌ لكلِّ SHA — ليبقى التتبّعُ ممكنًا عندَ المراجعة", () => {
  const missing = [];
  for (const file of workflowFiles()) {
    const lines = readFileSync(file, "utf8").split("\n");
    for (const { line, value } of usesEntries(file)) {
      if (value.startsWith("./") || value.startsWith("docker://")) continue;
      const raw = lines[line - 1];
      if (!/#\s*v\d/.test(raw)) missing.push(`${file}:${line}  uses: ${value}  ← بلا تعليقِ وسمٍ (# vX)`);
    }
  }
  assert.deepEqual(missing, [], `إجراءاتٌ مثبَّتةٌ بلا وسمٍ موثَّق:\n${missing.join("\n")}`);
});
