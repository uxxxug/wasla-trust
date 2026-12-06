/**
 * حارسُ الحياد (TR-2، H-3): Trust منتجٌ مستقلٌّ لا يعرفُ مفرداتِ Move. أيُّ عودةٍ لـ`rider` أو
 * `driver` أو التقييمِ أو المدينةِ إلى `src/` أو إلى صفحةِ `web/` تُفشِلُ هذا الاختبار.
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const BANNED = /\b(rider|driver|role_badge|vehicle_type|vehicle_summary|rating_average|rating_count|city_name_ar|city_name_en|city_id)\b/i;

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

describe("neutral vocabulary", () => {
  it("src/ carries no Move vocabulary", () => {
    const offenders = files("src")
      .filter((f) => /\.(ts|json)$/.test(f))
      .flatMap((f) =>
        readFileSync(f, "utf8")
          .split("\n")
          .map((line, i) => ({ f, i: i + 1, line }))
          .filter(({ line }) => BANNED.test(line)),
      )
      .map(({ f, i, line }) => `${f}:${i}: ${line.trim()}`);
    expect(offenders).toEqual([]);
  });
});

describe("neutral page", () => {
  it("web/ carries no Move vocabulary either", () => {
    const offenders = files("web")
      .filter((f) => /\.(html|js|css)$/.test(f))
      .flatMap((f) =>
        readFileSync(f, "utf8")
          .split("\n")
          .map((line, i) => ({ f, i: i + 1, line }))
          .filter(({ line }) => BANNED.test(line)),
      )
      .map(({ f, i, line }) => `${f}:${i}: ${line.trim()}`);
    expect(offenders).toEqual([]);
  });
});
