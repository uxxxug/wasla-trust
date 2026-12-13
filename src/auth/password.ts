/**
 * الغرض: تجزئةُ كلمةِ المرورِ والتحقّقُ منها بـ`scrypt` من `node:crypto` وحدَه — بلا اعتماديّةٍ جديدة.
 * الحالة: منفَّذ (TR-8). الصيغةُ المخزَّنةُ `scrypt$N$r$p$salt$hash` (salt/hash بترميز base64url)،
 *   فتُقرأ المعاملاتُ من الصفِّ نفسِه ويمكنُ رفعُ الكلفةِ لاحقاً بلا كسرِ كلماتِ المرورِ القائمة.
 * ينتمي إلى: auth
 *
 * ## القرارات
 *
 * - `N=16384, r=8, p=1` هي القيمةُ الافتراضيّةُ في Node لـscrypt؛ كافيةٌ الآنَ وقابلةٌ للرفعِ عبرَ
 *   البادئةِ المخزَّنة. `maxmem` صريحٌ (64 MiB) كي لا يعتمدَ السلوكُ على افتراضِ المنصّة.
 * - المقارنةُ بـ`timingSafeEqual` ولا مقارنةَ نصّيّة، فلا يسرّبُ زمنُ الرفضِ أيَّ بتٍّ من التجزئة.
 * - `verifyPassword` يعيدُ `false` لكلِّ صيغةٍ لا تُفكُّ (لا يرمي)، فصفٌّ تالفٌ لا يُسقِطُ الخادمَ
 *   ولا يُقبلُ بالخطأ (Fail-Closed).
 * - **تطبيعُ Unicode بـNFKC** قبلَ فحصِ الطولِ والتجزئةِ والتحقّق (NIST SP 800-63B §5.1.1.2: NFKC أو NFKD)، فـ«é»
 *   المركَّبةُ والمفكَّكة، والأرقامُ والحروفُ عريضةُ العرض، تعطي التجزئةَ نفسَها أيّاً كانت لوحةُ المفاتيح. للتوافق:
 *   إن لم يطابقِ الشكلُ المطبَّعُ وكانَ يختلفُ عن المُدخَل، جُرِّبَ المُدخَلُ كما هو (تجزئاتٌ أُنشئَت قبلَ التطبيع).
 */

import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const scrypt = promisify(scryptCallback) as (
  password: string,
  salt: Buffer,
  keylen: number,
  options: { N: number; r: number; p: number; maxmem: number },
) => Promise<Buffer>;

export const SCRYPT_DEFAULTS = Object.freeze({ N: 16384, r: 8, p: 1, keylen: 32 });
const MAX_MEM = 64 * 1024 * 1024;
const PREFIX = "scrypt";

/** يتحقّقُ من الطولِ وحدَه: لا قاعدةَ تنوّعٍ تعسّفيّةً تُضعِفُ عباراتِ المرورِ الطويلة. */
export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 200;

/** `null` حينَ تصلحُ كلمةُ المرور، وإلّا رمزُ السببِ (`too_short`/`too_long`). */
export function passwordProblem(password: unknown): "too_short" | "too_long" | null {
  if (typeof password !== "string") return "too_short";
  const length = Array.from(normalizePassword(password)).length;
  if (length < PASSWORD_MIN_LENGTH) return "too_short";
  if (length > PASSWORD_MAX_LENGTH) return "too_long";
  return null;
}

/** الشكلُ الذي يُجزَّأُ ويُتحقَّقُ منه: NFKC. */
export function normalizePassword(password: string): string {
  return password.normalize("NFKC");
}

/** كلمةُ مرورٍ مجزّأةٌ جاهزةٌ للتخزين؛ كلُّ نداءٍ بملحٍ عشوائيٍّ جديد. */
export async function hashPassword(password: string): Promise<string> {
  if (passwordProblem(password) !== null) throw new Error("password does not satisfy the policy");
  const salt = randomBytes(16);
  const { N, r, p, keylen } = SCRYPT_DEFAULTS;
  const derived = await scrypt(normalizePassword(password), salt, keylen, { N, r, p, maxmem: MAX_MEM });
  return [
    PREFIX,
    N.toString(),
    r.toString(),
    p.toString(),
    salt.toString("base64url"),
    derived.toString("base64url"),
  ].join("$");
}

/** `true` فقط حينَ تُطابقُ كلمةُ المرورِ تجزئةً سليمةً. أيُّ صيغةٍ تالفةٍ ⇒ `false` بلا رمي. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parsed = parseStored(stored);
  if (parsed === null) return false;
  const normalized = normalizePassword(password);
  if (await matches(normalized, parsed)) return true;
  return normalized !== password && (await matches(password, parsed));
}

async function matches(password: string, parsed: Parsed): Promise<boolean> {
  let derived: Buffer;
  try {
    derived = await scrypt(password, parsed.salt, parsed.hash.length, {
      N: parsed.N,
      r: parsed.r,
      p: parsed.p,
      maxmem: MAX_MEM,
    });
  } catch {
    return false;
  }
  return derived.length === parsed.hash.length && timingSafeEqual(derived, parsed.hash);
}

interface Parsed {
  readonly N: number;
  readonly r: number;
  readonly p: number;
  readonly salt: Buffer;
  readonly hash: Buffer;
}

function positiveInteger(value: string): number | null {
  if (!/^[0-9]{1,9}$/.test(value)) return null;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) return null;
  return parsed;
}

function parseStored(stored: string): Parsed | null {
  if (typeof stored !== "string") return null;
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== PREFIX) return null;
  const N = positiveInteger(parts[1] ?? "");
  const r = positiveInteger(parts[2] ?? "");
  const p = positiveInteger(parts[3] ?? "");
  if (N === null || r === null || p === null) return null;
  // حدُّ أعلى يمنعُ صفّاً مُصاغاً من إجهادِ الذاكرةِ (DoS) عبرَ معاملاتٍ هائلة.
  if (N > 1_048_576 || r > 32 || p > 16) return null;
  let salt: Buffer;
  let hash: Buffer;
  try {
    salt = Buffer.from(parts[4] ?? "", "base64url");
    hash = Buffer.from(parts[5] ?? "", "base64url");
  } catch {
    return null;
  }
  if (salt.length < 8 || hash.length < 16 || hash.length > 128) return null;
  return { N, r, p, salt, hash };
}
