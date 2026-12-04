/**
 * الغرض: معرّفُ وصلةَ العامُّ الثابتُ (Wasla ID) — صيغتُه وترميزُه وحرفُ تحقّقِه
 *   وتطبيعُ ما يُدخلُه الإنسانُ. **مرآةٌ حرفيّةٌ** لدوالِّ SQL في الهجرةِ
 *   `20261129120000_wr_60_wasla_identities.sql`، والتطابقُ تفرضُه متّجهاتٌ مشتركةٌ
 *   (`wasla-code.vectors.json`) يقرؤها اختبارُ الوحدةِ واختبارُ التكاملِ على القاعدةِ.
 * الحالة: منفّذ فعلياً — WR-60 (المرحلة 0 من شبكة الثقة · ADR 0322).
 * ينتمي إلى: domain/identity
 * يُتوقع أن يستخدمه لاحقاً: شبكتي (1A) لعرضِ المعرّفِ، وإضافةُ جهةٍ موثوقةٍ بالرمزِ (1B).
 *
 * الصيغة: `WSL-XXXX-XXXX-C`
 * - ثمانيةُ محارفَ من أبجديّةِ Crockford Base32 = 40 بتًّا = خمسُ بايتاتٍ عشوائيّةٍ
 *   تشفيريًّا (`gen_random_bytes(5)` في القاعدةِ). 32 قوّةٌ لـ2 فلا انحيازَ في التحويلِ.
 * - حرفُ التحقّقِ: Luhn mod 32 على الأبجديّةِ نفسِها — يكشفُ كلَّ خطأِ حرفٍ واحدٍ
 *   وكلَّ تبديلِ حرفَينِ متجاورَينِ تقريبًا، بلا حرفٍ خارجَ الأبجديّة.
 * - التطبيع: أحرفٌ كبيرةٌ، `I`/`L`→`1`، `O`→`0`، وتُحذفُ الشرطاتُ والمسافاتُ
 *   والبادئةُ `WSL` (قاعدةُ Crockford في قراءةِ ما يكتبُه الإنسان).
 */

import { err, ok, type Result } from "./result.js";

/** أبجديّةُ Crockford Base32 — بلا I ولا L ولا O ولا U. */
export const WASLA_CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ" as const;
export const WASLA_CODE_PREFIX = "WSL" as const;
/** عددُ محارفِ الحمولةِ العشوائيّة. */
export const WASLA_CODE_PAYLOAD_LENGTH = 8;
/** عددُ البايتاتِ العشوائيّةِ التي تُولِّدُ الحمولة (8 × 5 بت = 40 بت). */
export const WASLA_CODE_RANDOM_BYTES = 5;
/** الصيغةُ القانونيّةُ المخزّنةُ — نفسُ قيدِ `check` في الجدول. */
export const WASLA_CODE_PATTERN =
  /^WSL-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]$/;

const BASE = WASLA_CODE_ALPHABET.length;

export type WaslaCodeError =
  | { readonly code: "INVALID_WASLA_CODE"; readonly reason: "bad_length" }
  | { readonly code: "INVALID_WASLA_CODE"; readonly reason: "bad_character" }
  | { readonly code: "INVALID_WASLA_CODE"; readonly reason: "bad_check_character" };

function alphabetIndex(ch: string): number {
  return WASLA_CODE_ALPHABET.indexOf(ch);
}

/**
 * حرفُ التحقّقِ بـLuhn mod N. الحمولةُ يجبُ أن تكونَ من الأبجديّةِ — وإلّا رُمي خطأٌ
 * برمجيٌّ (المُدخلُ البشريُّ يمرُّ بـ`parseWaslaCode` الذي يرفضُه قبلَ الوصولِ هنا).
 */
export function waslaCheckCharacter(payload: string): string {
  let factor = 2;
  let sum = 0;
  for (let i = payload.length - 1; i >= 0; i -= 1) {
    const ch = payload[i] as string;
    const codePoint = alphabetIndex(ch);
    if (codePoint < 0) throw new Error("waslaCheckCharacter: character outside alphabet");
    let addend = factor * codePoint;
    factor = factor === 2 ? 1 : 2;
    addend = Math.floor(addend / BASE) + (addend % BASE);
    sum += addend;
  }
  const remainder = sum % BASE;
  return WASLA_CODE_ALPHABET[(BASE - remainder) % BASE] as string;
}

/** خمسُ بايتاتٍ → ثمانيةُ محارفَ (البتُّ الأعلى أوّلًا). */
export function waslaPayloadFromBytes(bytes: Uint8Array): string {
  if (bytes.length !== WASLA_CODE_RANDOM_BYTES) {
    throw new Error(`waslaPayloadFromBytes: expected ${WASLA_CODE_RANDOM_BYTES} bytes`);
  }
  let value = 0n;
  for (const b of bytes) value = (value << 8n) | BigInt(b);
  let out = "";
  for (let i = WASLA_CODE_PAYLOAD_LENGTH - 1; i >= 0; i -= 1) {
    out += WASLA_CODE_ALPHABET[Number((value >> BigInt(i * 5)) & 31n)];
  }
  return out;
}

/** الصيغةُ القانونيّةُ من حمولةٍ صحيحة. */
export function formatWaslaCode(payload: string): string {
  return `${WASLA_CODE_PREFIX}-${payload.slice(0, 4)}-${payload.slice(4, 8)}-${waslaCheckCharacter(payload)}`;
}

/** بايتاتٌ → رمزٌ قانونيٌّ كاملٌ. نظيرُ `wasla_code_from_bytes(bytea)` في SQL. */
export function waslaCodeFromBytes(bytes: Uint8Array): string {
  return formatWaslaCode(waslaPayloadFromBytes(bytes));
}

/** تطبيعُ ما يكتبُه الإنسانُ إلى تسعةِ محارفَ مرشَّحةٍ (حمولةٌ + تحقّق) أو أقلَّ/أكثر. */
export function normalizeWaslaCodeInput(input: string): string {
  let s = input.toUpperCase().replace(/[\s-]/g, "");
  if (s.startsWith(WASLA_CODE_PREFIX)) s = s.slice(WASLA_CODE_PREFIX.length);
  return s.replace(/[IL]/g, "1").replace(/O/g, "0");
}

/** يقبلُ صيغةً بشريّةً متسامحةً ويُعيدُ الصيغةَ القانونيّةَ أو سببَ الرفض. */
export function parseWaslaCode(input: string): Result<string, WaslaCodeError> {
  const s = normalizeWaslaCodeInput(input);
  if (s.length !== WASLA_CODE_PAYLOAD_LENGTH + 1) {
    return err({ code: "INVALID_WASLA_CODE", reason: "bad_length" });
  }
  for (const ch of s) {
    if (alphabetIndex(ch) < 0) return err({ code: "INVALID_WASLA_CODE", reason: "bad_character" });
  }
  const payload = s.slice(0, WASLA_CODE_PAYLOAD_LENGTH);
  if (waslaCheckCharacter(payload) !== s[WASLA_CODE_PAYLOAD_LENGTH]) {
    return err({ code: "INVALID_WASLA_CODE", reason: "bad_check_character" });
  }
  return ok(formatWaslaCode(payload));
}

/** هل النصُّ رمزٌ قانونيٌّ مخزّنٌ (صيغةً وتحقّقًا)؟ */
export function isCanonicalWaslaCode(code: string): boolean {
  if (!WASLA_CODE_PATTERN.test(code)) return false;
  const r = parseWaslaCode(code);
  return r.ok && r.value === code;
}
