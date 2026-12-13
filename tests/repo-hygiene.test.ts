/**
 * الغرض: لا يُودَعُ في المستودعِ أثرُ تشغيلٍ محلّيّ — `node_modules` (مجلّداً أو رابطاً رمزيّاً)، `test-results/`،
 *   `playwright-report/`، `.core-live/`، `dist/` — ولا رابطٌ رمزيٌّ إلى مسارٍ مطلقٍ أو خارجَ المستودع.
 *   أُضيفَ بعدَ أن أُودِعَ رابطُ `node_modules` إلى جهازِ وكيلٍ سابقٍ في #80 (`docs/evidence/README.md`).
 * الحالة: منفَّذ. يقرأُ فهرسَ git (`git ls-files -s`)؛ يُتخطّى خارجَ نسخةِ git فقط.
 */
import { execFileSync } from "node:child_process";
import { readlinkSync } from "node:fs";
import { isAbsolute, join, normalize } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..");
let entries: { mode: string; path: string }[] | null = null;
try {
  entries = execFileSync("git", ["-C", root, "ls-files", "-s", "-z"], { encoding: "utf8" })
    .split("\0")
    .filter(Boolean)
    .map((line) => {
      const [meta, path] = line.split("\t") as [string, string];
      return { mode: meta.split(" ")[0]!, path };
    });
} catch {
  entries = null;
}

const FORBIDDEN = [/^node_modules(\/|$)/, /(^|\/)node_modules(\/|$)/, /^test-results(\/|$)/, /^playwright-report(\/|$)/, /^\.core-live(\/|$)/, /^dist(\/|$)/];

describe.skipIf(entries === null)("repository hygiene", () => {
  it("tracks no local run output (node_modules, test-results, playwright-report, .core-live, dist)", () => {
    const bad = entries!.filter((e) => FORBIDDEN.some((rx) => rx.test(e.path))).map((e) => e.path);
    expect(bad).toEqual([]);
  });

  it("tracks no symbolic link that points to an absolute path or outside the repository", () => {
    const links = entries!.filter((e) => e.mode === "120000");
    const bad = links
      .map((e) => {
        let target: string;
        try {
          target = readlinkSync(join(root, e.path));
        } catch {
          target = execFileSync("git", ["-C", root, "cat-file", "-p", `:${e.path}`], { encoding: "utf8" });
        }
        return { path: e.path, target };
      })
      .filter(({ path, target }) => isAbsolute(target) || normalize(join(path, "..", target)).startsWith(".."));
    expect(bad).toEqual([]);
  });
});
