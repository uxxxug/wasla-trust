import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFile(new URL(`../${path}`, import.meta.url), "utf8");

/**
 * حراسةُ مصدرِ الصفحةِ (TR-4): الصفحةُ واجهةُ عرضٍ لا منطقَ ثقة، لكنّها قد تُفسِد التجربةَ
 * بثلاثِ طرقٍ رصدناها في اختبارٍ بشريّ فعليّ: نافذةُ `prompt` (تحجبُ التفاعلَ وتُلغى على بعض
 * المتصفّحاتِ)، وقراءةُ حقلٍ لا يعيدُه الخادمُ (فتظهرُ «0 عضو» دائماً)، وتسريبُ نصِّ الخطأِ
 * الخامِّ إلى المستخدمِ. هذه الاختباراتُ تُثبّتُ اجتنابَها.
 */
describe("web page source guards", () => {
  it("لا تُعلِنُ نجاحاً حينَ يُعيدُ الخادمُ found:false", async () => {
    const source = await read("web/app.js");
    expect(source).toMatch(/result\.found === false/);
  });

  it("لا تستخدم نوافذ prompt/alert/confirm الحاجزة", async () => {
    const source = await read("web/app.js");
    expect(source).not.toMatch(/window\.(prompt|alert|confirm)\s*\(/);
  });

  it("تقرأ عددَ الأعضاءِ من الحقلِ الذي يعيدُه الخادمُ فعلاً", async () => {
    const source = await read("web/app.js");
    expect(source).toContain("circle.active_members");
  });

  it("تطلب النظرةَ العامّةَ مرّةً واحدةً في كلِّ تحديث", async () => {
    const source = await read("web/app.js");
    const calls = source.match(/"\/v1\/network\/overview"/g) ?? [];
    expect(calls).toHaveLength(1);
  });

  it("تُترجِمُ كلَّ رمزِ خطأٍ يعيدُه الخادمُ إلى جملةٍ عربيّة", async () => {
    const source = await read("web/app.js");
    const serverCodes = new Set<string>();
    for (const file of ["src/trust/store/memory.ts", "src/trust/store/pg.ts", "src/trust/contracts.ts"]) {
      const text = await read(file);
      for (const match of text.matchAll(/no\("([A-Z_]+)"\)/g)) serverCodes.add(match[1]!);
      for (const match of text.matchAll(/err\("([A-Z_]+)"\)/g)) serverCodes.add(match[1]!);
    }
    const missing = [...serverCodes].filter((code) => !source.includes(`${code}:`));
    expect({ missing }).toEqual({ missing: [] });
  });

  it("تُعلِنُ حالةَ تحميلٍ ثمّ تُطفِئُها في finally", async () => {
    const source = await read("web/app.js");
    expect(source).toContain("جارٍ التحديث…");
    // الإطفاءُ في finally لا في مسارِ النجاحِ وحدَه: فشلُ الطلبِ يجبُ ألّا يُبقي «جارٍ…» على الشاشة.
    expect(source).toMatch(/finally\s*\{[^}]*busy\.textContent = ""/);
    const html = await read("web/index.html");
    expect(html).toContain('id="busy"');
    expect(html).toMatch(/id="busy"[^>]*aria-live="polite"/);
  });

  it("لكلِّ قسمٍ حالةٌ فارغةٌ عربيّةٌ ظاهرة", async () => {
    const source = await read("web/app.js");
    for (const text of ["لا دعواتٍ واردة.", "لا دوائرَ بعد.", "لا تزكيات."]) {
      expect(source).toContain(text);
    }
  });

  it("فشلُ الشبكةِ يعطي جملةً عربيّةً وزرَّ إعادةِ محاولةٍ لا نصَّ خطأٍ خامّاً", async () => {
    const source = await read("web/app.js");
    expect(source).toContain("تعذّرَ تحديثُ الصفحةِ. تحقّقْ من الاتصال ثمّ أعِدِ المحاولة.");
    expect(source).toContain('button("أعِدِ المحاولة"');
    // لا يُعرَضُ كائنُ الخطأِ ولا رسالتُه الخامّةُ في السجلّ.
    const logged = source.match(/log\(([^)]*)\)/g) ?? [];
    expect(logged.some((call) => /error\.(message|name|stack)/.test(call))).toBe(false);
  });
});
