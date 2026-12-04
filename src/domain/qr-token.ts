/**
 * الغرض: صيغةُ رمزِ QR الموقَّعِ لمعرّفِ وصلةَ — بلا تشفيرٍ هنا (التوقيعُ في
 *   `infrastructure/identity/wasla-qr-token.ts`). الحمولةُ **المعرّفُ العامُّ ورقمُ
 *   الإصدارِ وحدَهما**: لا `users.id` ولا `telegram_id` — معرّفاتٌ داخليّةٌ لا تخرجُ
 *   في صورةٍ يلتقطُها أيُّ أحد.
 * الحالة: منفّذ فعلياً — WR-60 (ADR 0322). لا مسارَ HTTP يُصدِرُه أو يتحقّقُ منه في
 *   المرحلة 0؛ أوّلُ مستهلكٍ «شبكتي» في 1A وإضافةُ جهةٍ بالمسحِ في 1B.
 * ينتمي إلى: domain/identity
 *
 * الصيغة: `WQ1.<wasla_code>.<qr_token_version>.<sig>`
 * - `WQ1` وسمُ الإصدارِ البنيويِّ للصيغةِ نفسِها (لا لرمزِ المستخدم).
 * - `qr_token_version` عددٌ صحيحٌ ≥ 1 يُخزَّنُ في `wasla_identities`؛ التدويرُ يزيدُه
 *   فيُبطِلُ كلَّ رمزٍ سابقٍ دونَ تغييرِ المعرّفِ العامّ.
 * - `sig` = base64url(HMAC-SHA256(secret, "WQ1.<code>.<version>")) بلا حشو.
 */

import { err, ok, type Result } from "./result.js";
import { isCanonicalWaslaCode } from "./wasla-code.js";

export const WASLA_QR_TOKEN_TAG = "WQ1" as const;
/** طولُ HMAC-SHA256 بـbase64url بلا حشو: 32 بايتًا → 43 محرفًا. */
export const WASLA_QR_SIGNATURE_LENGTH = 43;
const SIGNATURE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const VERSION_PATTERN = /^[1-9][0-9]{0,8}$/;

export interface WaslaQrClaims {
  readonly waslaCode: string;
  readonly version: number;
}

export interface ParsedWaslaQrToken extends WaslaQrClaims {
  readonly signingInput: string;
  readonly signature: string;
}

export type WaslaQrTokenError =
  | "QR_MALFORMED"
  | "QR_UNKNOWN_TAG"
  | "QR_BAD_CODE"
  | "QR_BAD_VERSION"
  | "QR_BAD_SIGNATURE"
  | "QR_STALE_VERSION";

/** النصُّ الذي يُوقَّع. */
export function waslaQrSigningInput(claims: WaslaQrClaims): string {
  return `${WASLA_QR_TOKEN_TAG}.${claims.waslaCode}.${claims.version}`;
}

/** تفكيكٌ بنيويٌّ فقط — لا يثبتُ التوقيعَ؛ ذلك عملُ المُتحقِّق. */
export function parseWaslaQrToken(token: string): Result<ParsedWaslaQrToken, WaslaQrTokenError> {
  const parts = token.split(".");
  if (parts.length !== 4) return err("QR_MALFORMED");
  const [tag, code, versionText, signature] = parts as [string, string, string, string];
  if (tag !== WASLA_QR_TOKEN_TAG) return err("QR_UNKNOWN_TAG");
  if (!isCanonicalWaslaCode(code)) return err("QR_BAD_CODE");
  if (!VERSION_PATTERN.test(versionText)) return err("QR_BAD_VERSION");
  if (!SIGNATURE_PATTERN.test(signature)) return err("QR_BAD_SIGNATURE");
  const version = Number(versionText);
  return ok({
    waslaCode: code,
    version,
    signingInput: waslaQrSigningInput({ waslaCode: code, version }),
    signature,
  });
}
