/**
 * المعرّفُ العامُّ (WSL) — المتّجهاتُ المشتركةُ مع القاعدة. تُقرأُ من الملفِّ ولا تُولَّدُ هنا:
 * تغييرُها تغييرُ عقدٍ، لا تحديثُ توقُّع.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  formatWaslaCode,
  isCanonicalWaslaCode,
  parseWaslaCode,
  waslaCodeFromBytes,
  waslaCheckCharacter,
} from "../src/domain/wasla-code.js";

interface Vectors {
  alphabet: string;
  check_char: { payload: string; check: string }[];
  encode: { bytes_hex: string; code: string }[];
  parse_ok: { input: string; canonical: string }[];
  parse_reject: { input: string; reason: string }[];
}

const vectors: Vectors = JSON.parse(
  readFileSync(new URL("../src/domain/wasla-code.vectors.json", import.meta.url), "utf8"),
);

describe("Wasla ID", () => {
  it("derives the same check character as the SQL mirror", () => {
    for (const vector of vectors.check_char) {
      expect(waslaCheckCharacter(vector.payload)).toBe(vector.check);
    }
  });

  it("encodes the same bytes to the same code", () => {
    for (const vector of vectors.encode) {
      const bytes = Uint8Array.from(vector.bytes_hex.match(/../g)!.map((byte) => parseInt(byte, 16)));
      expect(waslaCodeFromBytes(bytes)).toBe(vector.code);
    }
  });

  it("normalises what a person types without changing who it names", () => {
    for (const vector of vectors.parse_ok) {
      const parsed = parseWaslaCode(vector.input);
      expect(parsed.ok, vector.input).toBe(true);
      if (parsed.ok) expect(parsed.value).toBe(vector.canonical);
    }
  });

  it("refuses a defect instead of correcting it into another person's code", () => {
    for (const vector of vectors.parse_reject) {
      const parsed = parseWaslaCode(vector.input);
      expect(parsed.ok, vector.input).toBe(false);
      if (!parsed.ok) expect(parsed.error.reason).toBe(vector.reason);
    }
  });

  it("keeps the canonical shape a single definition", () => {
    const code = formatWaslaCode("04HMASW9");
    expect(code).toBe("WSL-04HM-ASW9-K");
    expect(isCanonicalWaslaCode(code)).toBe(true);
    expect(isCanonicalWaslaCode(code.toLowerCase())).toBe(false);
  });
});
