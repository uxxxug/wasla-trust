/**
 * الغرض: تسجيلُ شخصٍ في Trust **للتطويرِ وحدَه**، كي تُجرَّبَ الرحلةُ كاملةً قبلَ وصلِ Core.
 * الحالة: منفَّذ (TR-2). في الإنتاجِ لا يُنشئُ Trust أشخاصاً أبداً: Core يملكُ الهويّةَ
 *   و`wasla_code` (ADR 0021)، ويصلُ الإسقاطُ بحدثٍ (`docs/EVENTS.md`، مقترَح). لذا لا يُركَّبُ
 *   هذا المسارُ إلّا حينَ `TRUST_DEV_AUTH=1`.
 * ينتمي إلى: trust
 */

import type { Result } from "../domain/result.js";

export const DISPLAY_NAME_MAX = 80;

export interface EnrollmentInput {
  readonly display_name: string;
  /** يحاكي `core.identity.verified`؛ الافتراضيّ `false`. */
  readonly identity_verified: boolean;
}

export interface Enrolled {
  readonly identity_id: string;
  readonly wasla_code: string;
}

export interface EnrollmentFailure {
  readonly code: "ENROLLMENT_FAILED";
}

export interface DevEnrollment {
  enroll(input: EnrollmentInput): Promise<Result<Enrolled, EnrollmentFailure>>;
}

/** `{display_name, identity_verified?}` بلا مفتاحٍ آخر؛ ما سواهُ `null` فيُردُّ `400`. */
export function parseEnrollmentBody(body: unknown): EnrollmentInput | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const input = body as Record<string, unknown>;
  if (!Object.keys(input).every((k) => k === "display_name" || k === "identity_verified"))
    return null;
  const name = input.display_name;
  if (typeof name !== "string") return null;
  const trimmed = name.trim();
  if (trimmed.length === 0 || Array.from(trimmed).length > DISPLAY_NAME_MAX) return null;
  const verified = input.identity_verified;
  if (verified !== undefined && typeof verified !== "boolean") return null;
  return { display_name: trimmed, identity_verified: verified === true };
}
