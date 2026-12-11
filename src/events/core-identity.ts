/**
 * الغرض: استهلاكُ `core.identity.verified` v1 الحقيقيِّ من Core (TR-7) — التحقّقُ من الأصلِ والسلامةِ،
 *   ثمّ التحقّقُ من العقدِ حرفياً، ثمّ تحويلُه إلى «حقيقةِ توثيقٍ» يطبّقُها المخزنُ مرّةً واحدةً.
 * الحالة: منفَّذ. Core يسلّمُ عبرَ `DeliveryWorker`: `POST` بجسمِ الظرفِ كما هو، و`x-wasla-signature:
 *   sha256=<hex>` = HMAC-SHA256 على **البايتاتِ الخامِ** بسرِّ الاشتراك، و`x-wasla-event-id`، و
 *   `x-wasla-delivery-attempt`. التسليمُ at-least-once: Core يعيدُ المحاولةَ على 5xx/408/429/المهلة،
 *   ويُميتُ (dead-letter) كلَّ 4xx آخر فوراً. لذا:
 *     - توقيعٌ غائبٌ أو خاطئ ⇒ 401 (لن يصلحَه التكرار)؛
 *     - ظرفٌ أو حمولةٌ لا تطابقُ العقد ⇒ 422 (لن يصلحَها التكرار)؛
 *     - `event_id` مكرَّرٌ بالبايتاتِ نفسِها ⇒ 200 `duplicate` (لا أثرَ ثانٍ)؛
 *     - `event_id` مكرَّرٌ ببايتاتٍ مختلفة ⇒ 409 (لا يُقبَلُ تبديلُ حدثٍ مسجَّل)؛
 *     - تعذُّرُ المخزن ⇒ 503 فيعيدُ Core المحاولة، ولا يُسجَّلُ شيءٌ نصفَ تسجيل.
 * العقد: `wasla-core/contracts/events/core.identity.verified.v1.schema.json` و`envelope.schema.json`
 *   (كلاهما `additionalProperties: false`). لا متغيّرَ إلغاءٍ أو تصحيحٍ أو انتهاءٍ في v1، ولا عمليّةَ في
 *   Core تُعلّقُ هويّةً اليوم؛ تعليقُ الهويّةِ يسري عبرَ التحقّقِ من الجلسةِ (`401` في TR-6). انظر `docs/EVENTS.md`.
 * ينتمي إلى: events
 */

import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export const CORE_IDENTITY_VERIFIED = "core.identity.verified";
export const SIGNATURE_HEADER = "x-wasla-signature";
export const EVENT_ID_HEADER = "x-wasla-event-id";
/** أقلُّ طولٍ يقبلُه Core لسرِّ الاشتراك (`SubscriptionRegistry.register`). */
export const MIN_SECRET_LENGTH = 32;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SIGNATURE = /^sha256=[0-9a-f]{64}$/;
/** RFC 3339 بمنطقةٍ صريحة، كما يكتبُ Core (`toISOString()`). */
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;
const EVENT_TYPE = /^(core|move|market)\.[a-z_]+\.[a-z_]+$/;
const ENVELOPE_KEYS = [
  "event_id",
  "event_type",
  "version",
  "producer",
  "occurred_at",
  "correlation_id",
  "causation_id",
  "entity_type",
  "entity_id",
  "payload",
] as const;
const PAYLOAD_KEYS = ["identity_id", "principal_id", "channel_type", "verified_at"] as const;
export const CHANNEL_TYPES = ["telegram", "phone", "email", "web", "partner_api"] as const;
export type ChannelType = (typeof CHANNEL_TYPES)[number];

/** ما يحفظُه Trust من الحدث: معرّفاتٌ ووقتٌ وقناة — لا اسمَ ولا هاتفَ ولا معرّفَ خارجيّ. */
export interface IdentityVerifiedFact {
  readonly event_id: string;
  readonly event_type: typeof CORE_IDENTITY_VERIFIED;
  readonly version: 1;
  readonly occurred_at: string;
  readonly identity_id: string;
  readonly principal_id: string;
  readonly channel_type: ChannelType;
  readonly verified_at: string;
  /** sha256 للبايتاتِ الموقَّعة: يميّزُ التكرارَ الحقيقيَّ من تبديلِ حدثٍ بالمعرّفِ نفسِه. */
  readonly body_sha256: string;
}

export type ApplyOutcome = "applied" | "duplicate" | "stale";
export type ApplyFailure = "conflict" | "unavailable";

/** منفذُ المخزنِ الوحيدُ الذي يحتاجُه المستهلك — الذاكرةُ وPostgreSQL ينفّذانه. */
export interface IdentityVerificationSink {
  /**
   * معاملةٌ واحدة: صندوقُ الوارد (`event_id` مفتاحٌ أساسيّ) + حالةُ التوثيقِ الدائمة + إسقاطُ البطاقة.
   * `duplicate`: المعرّفُ والبايتاتُ مسجَّلانِ سلفاً. `stale`: سُجِّلَ الحدثُ لكنّ حالةً أحدثَ (`occurred_at`)
   * مطبَّقةٌ سلفاً فلم تتغيّر. `conflict`: المعرّفُ مسجَّلٌ ببايتاتٍ أخرى. `unavailable`: لم يُكتَبْ شيء.
   */
  applyIdentityVerified(fact: IdentityVerifiedFact): Promise<{ ok: true; value: ApplyOutcome } | { ok: false; error: ApplyFailure }>;
}

export type Rejection =
  | { readonly status: 401; readonly code: "invalid_signature" }
  | { readonly status: 422; readonly code: "invalid_event" | "unsupported_event" };

export function signatureOf(secret: string, body: Buffer | string): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

/** مقارنةٌ ثابتةُ الزمن على البايتاتِ الخام؛ أيُّ سرٍّ في القائمةِ يكفي (تدويرُ السرِّ بلا انقطاع). */
export function verifySignature(secrets: readonly string[], body: Buffer, header: unknown): boolean {
  if (typeof header !== "string" || !SIGNATURE.test(header)) return false;
  const given = Buffer.from(header);
  let match = false;
  for (const secret of secrets) {
    const expected = Buffer.from(signatureOf(secret, body));
    // الأطوالُ متساويةٌ دائماً هنا (النمطُ ثابتُ الطول)؛ لا خروجَ مبكّرَ يكشفُ أيَّ سرٍّ طابق.
    if (expected.length === given.length && timingSafeEqual(expected, given)) match = true;
  }
  return match;
}

function isDateTime(value: unknown): value is string {
  return typeof value === "string" && DATE_TIME.test(value) && !Number.isNaN(Date.parse(value));
}

function exactKeys(value: Record<string, unknown>, allowed: readonly string[], required: readonly string[]): boolean {
  const keys = Object.keys(value);
  return keys.every((k) => allowed.includes(k)) && required.every((k) => Object.hasOwn(value, k));
}

/**
 * بعدَ ثبوتِ التوقيع: الظرفُ ثمّ الحمولةُ حرفاً بحرفِ العقد. `headerEventId` يجبُ أن يطابقَ `event_id`
 * في الجسم — وإلّا فالرأسُ الذي يُبنى عليه منعُ التكرارِ يكذب.
 */
export function parseCoreIdentityEvent(
  body: Buffer,
  headerEventId: unknown,
): { ok: true; value: IdentityVerifiedFact } | { ok: false; error: Rejection } {
  const invalid = { ok: false as const, error: { status: 422 as const, code: "invalid_event" as const } };
  let raw: unknown;
  try {
    raw = JSON.parse(body.toString("utf8"));
  } catch {
    return invalid;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return invalid;
  const e = raw as Record<string, unknown>;
  if (!exactKeys(e, ENVELOPE_KEYS, ENVELOPE_KEYS)) return invalid;
  if (typeof e.event_id !== "string" || !UUID.test(e.event_id)) return invalid;
  if (headerEventId !== e.event_id) return invalid;
  if (typeof e.event_type !== "string" || !EVENT_TYPE.test(e.event_type)) return invalid;
  if (typeof e.version !== "number" || !Number.isInteger(e.version) || e.version < 1) return invalid;
  if (!isDateTime(e.occurred_at)) return invalid;
  if (typeof e.correlation_id !== "string" || e.correlation_id.length === 0) return invalid;
  if (e.causation_id !== null && typeof e.causation_id !== "string") return invalid;
  if (typeof e.entity_type !== "string" || typeof e.entity_id !== "string") return invalid;
  if (typeof e.payload !== "object" || e.payload === null || Array.isArray(e.payload)) return invalid;
  // الأصل: الموقِّعُ هو Core وحدَه؛ ظرفٌ يدّعي منتجاً آخرَ بتوقيعٍ صحيحٍ خطأُ إعدادٍ لا يُقبَل.
  if (e.producer !== "wasla-core") return invalid;
  if (e.event_type !== CORE_IDENTITY_VERIFIED || e.version !== 1) {
    return { ok: false, error: { status: 422, code: "unsupported_event" } };
  }
  const p = e.payload as Record<string, unknown>;
  if (!exactKeys(p, PAYLOAD_KEYS, PAYLOAD_KEYS)) return invalid;
  if (typeof p.identity_id !== "string" || !UUID.test(p.identity_id)) return invalid;
  if (typeof p.principal_id !== "string" || !UUID.test(p.principal_id)) return invalid;
  if (typeof p.channel_type !== "string" || !(CHANNEL_TYPES as readonly string[]).includes(p.channel_type))
    return invalid;
  if (!isDateTime(p.verified_at)) return invalid;
  // الكيانُ هو الهويّةُ نفسُها: ظرفٌ يشيرُ إلى كيانٍ ويحملُ هويّةً أخرى لا يُطبَّق.
  if (e.entity_type !== "identity" || e.entity_id.toLowerCase() !== p.identity_id.toLowerCase()) return invalid;
  return {
    ok: true,
    value: {
      event_id: e.event_id.toLowerCase(),
      event_type: CORE_IDENTITY_VERIFIED,
      version: 1,
      occurred_at: new Date(e.occurred_at).toISOString(),
      identity_id: p.identity_id.toLowerCase(),
      principal_id: p.principal_id.toLowerCase(),
      channel_type: p.channel_type as ChannelType,
      verified_at: new Date(p.verified_at).toISOString(),
      body_sha256: createHash("sha256").update(body).digest("hex"),
    },
  };
}
