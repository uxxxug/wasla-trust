/**
 * الغرض: حارسُ الاتّساقِ المحلّيّ لبصماتِ البوّابة (TR-3 حوكمة). `integrity.mjs` يحكمُ على الطلبِ من
 *   فرعِ الأساس، لكنّه لا يعملُ محلّياً إلّا بوسمٍ ورمز؛ فهذا الاختبار يمنعُ أن يصلَ فرعُ الأساسِ إلى
 *   حالةٍ «غيرِ متّسقةٍ» أصلًا: كلُّ ملفٍّ مثبَّتٍ موجودٌ وبصمتُه ضمنَ القائمة، والمحرّكانِ يطابقانِ بصمتيهما.
 * الحالة: منفَّذ. يُشغَّلُ بـ`node --test tools/doc-gate/`.
 * ينتمي إلى: tools/doc-gate
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const pins = JSON.parse(readFileSync("tools/doc-gate/WORKFLOW_PINS.json", "utf8"));

test("كلُّ ملفٍّ مثبَّتٍ موجودٌ وبصمتُه الحاليّةُ ضمنَ القائمة", () => {
  for (const [path, allowed] of Object.entries(pins.pinned)) {
    const actual = sha256(path);
    assert.ok(
      allowed.includes(actual),
      `${path}: البصمة الحالية ${actual} ليست في WORKFLOW_PINS.json — تغييرُ بوّابةٍ يحتاجُ طلبين: أوّلًا البصمة، ثمّ الملفّ`,
    );
  }
});

test("محرّكُ البوّابةِ ومحرّكُ التحقّقِ يطابقانِ بصمتيهما المنشورتين", () => {
  assert.equal(readFileSync("tools/doc-gate/ENGINE.sha256", "utf8").trim(), `${sha256("tools/doc-gate/doc-gate.mjs")}  doc-gate.mjs`);
  assert.equal(readFileSync("tools/doc-gate/INTEGRITY.sha256", "utf8").trim(), `${sha256("tools/doc-gate/integrity.mjs")}  integrity.mjs`);
});

test("الفحوصُ المحميّةُ متّسقةٌ: العملُ الحقيقيُّ مثبَّتٌ وحكمُ التحقّقِ ضمنَ الأسماء", () => {
  assert.ok(pins.pinned[pins.genuine.workflow], "workflow الحقيقي يجب أن يكون مثبَّتًا");
  for (const name of pins.genuine.checks) assert.ok(pins.protectedNames.includes(name), `${name} يجب أن يكون في protectedNames`);
  assert.ok(pins.protectedNames.includes(pins.verdictCheck), "verdictCheck يجب أن يكون في protectedNames");
  for (const workflow of [".github/workflows/doc-gate-integrity.yml"]) {
    assert.ok(pins.pinned[workflow], `${workflow} يجب أن يكون مثبَّتًا وإلّا أمكن تعديلُه بطلبٍ واحد`);
  }
});
