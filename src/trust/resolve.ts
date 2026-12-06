/**
 * الغرض: شكلُ مُدخَلِ «من هذا؟» (`POST /v1/network/people`): رمزُ `wasla_code` أو رمزُ QR
 *   موقَّعٌ (`qr_token`)، واحدٌ منهما بالضبط.
 * الحالة: منفَّذ. أُزيلَت في TR-2 معاينةُ `resolve` الموروثةُ من Move (`NetworkContactDirectory`)
 *   لأنّها لم تكن موصولةً بأيِّ مسار، وكانت تحملُ شارةَ الدورِ والمدينة (H-3، H-6).
 * ينتمي إلى: trust
 *
 * ## No Block Oracle
 *
 * خطأُ الشكلِ وحدَه يُردُّ `400`؛ ورمزٌ مجهولٌ أو محجوبٌ أو ممحوٌّ أو QR بتوقيعٍ أو إصدارٍ خاطئ
 * يعودُ `{ found: false }` نفسَه من `readNetworkPerson`، فلا يُعرَفُ السبب.
 */

/** أطولُ مُدخَلٍ نصّيٍّ مقبول: الرمزُ القانونيُّ ١٥ محرفاً، والتسامحُ للمسافاتِ والشرطات. */
export const RESOLVE_CODE_MAX_LENGTH = 32;
/** رمزُ QR بصيغةِ `WQ1` نحوَ ٧٠ محرفاً؛ الحدُّ يرفضُ ما هوَ أطولُ بلا تفكيك. */
export const RESOLVE_QR_MAX_LENGTH = 128;

export type ResolveNetworkInput =
  | { readonly kind: "code"; readonly waslaCode: string }
  | { readonly kind: "qr"; readonly qrToken: string };

/**
 * XOR صارم: مفتاحٌ واحدٌ بالضبطِ من `wasla_code`/`qr_token`، نصٌّ غيرُ فارغٍ ضمنَ حدِّه،
 * ولا مفتاحَ ثالث. ما سواهُ `null` فيُردُّ `400`، وهو خطأُ شكلٍ لا يكشفُ شيئاً عن الحسابات.
 */
export function parseResolveBody(body: unknown): ResolveNetworkInput | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const keys = Object.keys(body);
  if (keys.length !== 1) return null;
  const record = body as Record<string, unknown>;
  if (keys[0] === "wasla_code") {
    const value = record.wasla_code;
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    if (trimmed.length === 0 || trimmed.length > RESOLVE_CODE_MAX_LENGTH) return null;
    return { kind: "code", waslaCode: trimmed };
  }
  if (keys[0] === "qr_token") {
    const value = record.qr_token;
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    if (trimmed.length === 0 || trimmed.length > RESOLVE_QR_MAX_LENGTH) return null;
    return { kind: "qr", qrToken: trimmed };
  }
  return null;
}
