/**
 * الغرض: حالةُ استخدامِ `POST /v1/network/resolve` — معاينةٌ مقروءةٌ لحسابٍ بمعرّفِه العامِّ
 *   (`wasla_code`) أو برمزِ QR الموقَّعِ (`qr_token`) — `WR-62` · ADR 0325.
 * الحالة: منفّذ فعلياً — `WR-62` (المرحلة 1A، PR 2). معاينةٌ فقط: لا يكتبُ علاقةً.
 * ينتمي إلى: application/identity
 * يُستخدم من: `apps/gateway/src/routes/network-resolve.ts`.
 *
 * ## `No Block Oracle`
 *
 * سبعُ حالاتٍ تُعادُ فيها **القيمةُ نفسُها** (`{ found: false }`) ولا يُعرَفُ منها السبب:
 * رمزٌ غيرُ موجودٍ · رمزٌ ممحوٌّ (`wasla_code_tombstones`) · حسابٌ محجوبٌ · حسابٌ ممحوٌّ ·
 * رمزُ QR بتوقيعٍ أو صيغةٍ خاطئة · رمزُ QR بإصدارٍ أقدم · دورٌ خارجَ الراكبِ والسائق.
 * والحجبُ والمحوُ والدورُ مُرشَّحةٌ في **العبارةِ الواحدةِ** نفسِها، فكلُّ مسارٍ يبلغُ القاعدةَ
 * يُنفِّذُ استعلامًا واحدًا بعينِه. ولا يُستشارُ جدولُ الشواهدِ (`tombstones`) أصلًا: الرمزُ
 * الممحوُّ لا صفَّ له في `wasla_identities`، فيُعادُ «لا شيء» بالطريقِ نفسِه.
 *
 * ## الحقولُ المسموحة (الحدُّ الأقصى)
 *
 * الاسمُ الأوّلُ · شارةُ الدور · حالةُ التوثيق (للسائقِ وحدَه) · المدينة. لا هاتفَ ولا
 * `users.id` ولا `telegram_id` ولا سجلَّ رحلاتٍ ولا علاقاتٍ ولا تفاصيلَ ثقة.
 */

import { parseWaslaCode } from "../domain/wasla-code.js";
import { err, ok, type Result } from "../domain/result.js";
import type { NetworkContactCandidate, NetworkContactDirectory, WaslaQrSigner } from "./ports.js";

/** أطولُ مُدخَلٍ نصّيٍّ مقبول — الرمزُ القانونيُّ ١٥ محرفًا، والتسامحُ للمسافاتِ والشرطات. */
export const RESOLVE_CODE_MAX_LENGTH = 32;
/** رمزُ QR بصيغةِ `WQ1` نحوَ ٧٠ محرفًا؛ الحدُّ يرفضُ ما هوَ أطولُ بلا تفكيك. */
export const RESOLVE_QR_MAX_LENGTH = 128;
/** طولُ الاسمِ الأوّلِ المعروضِ — الكلمةُ الأولى وحدَها ولا تُعرَضُ أطولَ من هذا. */
export const FIRST_NAME_MAX_LENGTH = 40;

export type ResolveNetworkInput =
  | { readonly kind: "code"; readonly waslaCode: string }
  | { readonly kind: "qr"; readonly qrToken: string };

export type ResolveNetworkPublicErrorCode =
  | "WASLA_QR_UNAVAILABLE"
  | "NETWORK_DIRECTORY_NOT_AVAILABLE";

export interface NetworkContactPreview {
  readonly first_name: string | null;
  readonly role_badge: "rider" | "driver";
  readonly verification: "verified" | "unverified" | null;
  readonly city: string;
}

export type ResolveNetworkOutput =
  | { readonly found: false }
  | { readonly found: true; readonly contact: NetworkContactPreview };

export interface ResolveNetworkDeps {
  readonly directory: NetworkContactDirectory;
  readonly signer: () => WaslaQrSigner | null;
}

/** الجوابُ الموحَّدُ للحالاتِ السبع — كائنٌ واحدٌ مجمَّدٌ، لا يُبنى في كلِّ فرعٍ. */
export const NOT_FOUND: ResolveNetworkOutput = Object.freeze({ found: false as const });

/**
 * XOR صارم: مفتاحٌ واحدٌ بالضبطِ من `wasla_code`/`qr_token`، نصٌّ غيرُ فارغٍ ضمنَ حدِّه،
 * ولا مفتاحَ ثالث. ما سواهُ `null` فيُردُّ `400` — خطأُ شكلٍ لا يكشفُ شيئًا عن الحسابات.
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

/** الكلمةُ الأولى من `full_name` — وفارغٌ أو مسافاتٌ أو `null` يُعرَضُ `null` بلا استثناء. */
export function firstNameOf(fullName: string | null): string | null {
  if (typeof fullName !== "string") return null;
  const first = fullName.trim().split(/\s+/u)[0] ?? "";
  if (first.length === 0) return null;
  return Array.from(first).slice(0, FIRST_NAME_MAX_LENGTH).join("");
}

function previewOf(
  candidate: NetworkContactCandidate,
  languageCode: string,
): NetworkContactPreview {
  return {
    first_name: firstNameOf(candidate.fullName),
    role_badge: candidate.role,
    verification:
      candidate.role === "driver"
        ? candidate.driverVerified === true
          ? "verified"
          : "unverified"
        : null,
    city: languageCode === "en" ? candidate.cityNameEn : candidate.cityNameAr,
  };
}

export async function resolveNetworkContact(
  deps: ResolveNetworkDeps,
  input: ResolveNetworkInput,
  languageCode: string,
  /** `WR-64`: مَن حظرَ هذا السائلَ يعودُ «غيرَ موجود» (ADR 0326). */
  viewerId?: string,
): Promise<Result<ResolveNetworkOutput, ResolveNetworkPublicErrorCode>> {
  let waslaCode: string;
  let qrVersion: number | null = null;

  if (input.kind === "qr") {
    // قرار 6: البحثُ النصّيُّ لا يحتاجُ السرَّ؛ أمّا رمزُ QR فيُغلَقُ عندَ غيابِه (`503`).
    const signer = deps.signer();
    if (signer === null) return err("WASLA_QR_UNAVAILABLE");
    const claims = signer.verifySignature(input.qrToken);
    if (claims === null) return ok(NOT_FOUND);
    waslaCode = claims.waslaCode;
    qrVersion = claims.version;
  } else {
    const parsed = parseWaslaCode(input.waslaCode);
    if (!parsed.ok) return ok(NOT_FOUND);
    waslaCode = parsed.value;
  }

  const found = await deps.directory.findByWaslaCode(waslaCode, viewerId);
  if (!found.ok) return err("NETWORK_DIRECTORY_NOT_AVAILABLE");
  const candidate = found.value;
  if (candidate === null) return ok(NOT_FOUND);
  if (qrVersion !== null && candidate.qrTokenVersion !== qrVersion) return ok(NOT_FOUND);

  return ok({ found: true, contact: previewOf(candidate, languageCode) });
}
// probe: code change without documentation — must be refused by doc-gate
