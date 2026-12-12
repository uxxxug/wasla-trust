/**
 * الغرض: منفذُ مزوّدِ KYC المحايد (TR-9) ومزوّدُ اختبارٍ حتميّ.
 * الحالة: منفَّذ. لا مزوّدَ إنتاجيّاً معتمَداً بعد (EXT-KYC، قرارُ المالك): الإنتاجُ بلا مزوّدٍ حقيقيٍّ
 *   يرفضُ تقديمَ قضايا الهويّةِ والمزوّد (`PROVIDER_UNAVAILABLE`) ولا يُقلِعُ بمزوّدِ الاختبار.
 * ينتمي إلى: verification
 *
 * ## العقد
 *
 * - `submit` يتلقّى رقمَ الوثيقةِ الكاملَ مرّةً واحدةً ولا يُخزّنُه Trust؛ يعيدُ مرجعَ المزوّد.
 *   الطلبُ نفسُه (`reference` = معرّفُ القضيّة) يعيدُ المرجعَ نفسَه (Idempotent).
 * - `result` يعيدُ `pending` أو نتيجةً نهائيّة `clear|consider|failed`. القرارُ للمراجِعِ البشريّ
 *   دائماً: النتيجةُ توصيةٌ تُسجَّلُ ولا تعتمدُ قضيّة.
 * - كلُّ خطأِ نقلٍ أو جوابٍ لا يطابقُ العقدَ ⇒ `unavailable` (Fail-Closed)، لا نتيجة.
 */

import { createHash } from "node:crypto";
import { err, ok, type Result } from "../domain/result.js";
import type { CaseKind, DocumentType } from "./model.js";

export interface KycSubmission {
  readonly reference: string;
  readonly kind: CaseKind;
  readonly document_type: DocumentType;
  readonly issuing_country: string;
  readonly document_number: string;
}

export type KycOutcome = "pending" | "clear" | "consider" | "failed";

export interface KycProvider {
  /** اسمٌ يُحفَظُ مع القضيّة. */
  readonly name: string;
  /** `false` لمزوّدِ الاختبار: الإقلاعُ في الإنتاجِ يرفضُه. */
  readonly productionGrade: boolean;
  submit(input: KycSubmission): Promise<Result<{ readonly provider_ref: string }, "unavailable" | "invalid_input">>;
  result(providerRef: string): Promise<Result<{ readonly outcome: KycOutcome }, "unavailable" | "unknown_reference">>;
}

const DOC_NUMBER = /^[A-Za-z0-9]{4,32}$/;

/**
 * مزوّدُ اختبارٍ حتميّ: النتيجةُ من آخرِ خانةٍ في رقمِ الوثيقة — 0–6 `clear`، 7–8 `consider`، 9 `failed`،
 * وحرفٌ أخيرٌ ⇒ يبقى `pending` (لاختبارِ الانتظار). المرجعُ sha256 للقضيّة، فالإعادةُ لا تُنشئُ فحصاً ثانياً.
 * `unavailable: true` يحاكي انقطاعَ المزوّد.
 */
export function createDeterministicTestKycProvider(options: { unavailable?: () => boolean } = {}): KycProvider & {
  readonly submitted: ReadonlyMap<string, KycSubmission>;
} {
  const byRef = new Map<string, { outcome: KycOutcome }>();
  const submitted = new Map<string, KycSubmission>();
  const down = options.unavailable ?? (() => false);
  return {
    name: "test-deterministic",
    productionGrade: false,
    submitted,
    async submit(input) {
      if (down()) return err("unavailable");
      if (!DOC_NUMBER.test(input.document_number)) return err("invalid_input");
      const ref = "tkyc_" + createHash("sha256").update(input.reference).digest("hex").slice(0, 24);
      const last = input.document_number.slice(-1);
      const digit = /[0-9]/.test(last) ? Number(last) : null;
      const outcome: KycOutcome = digit === null ? "pending" : digit <= 6 ? "clear" : digit <= 8 ? "consider" : "failed";
      if (!byRef.has(ref)) byRef.set(ref, { outcome });
      submitted.set(ref, input);
      return ok({ provider_ref: ref });
    },
    async result(providerRef) {
      if (down()) return err("unavailable");
      const found = byRef.get(providerRef);
      if (found === undefined) return err("unknown_reference");
      return ok({ outcome: found.outcome });
    },
  };
}

/**
 * المزوّدُ من البيئة: `TRUST_KYC_PROVIDER=test` خارجَ الإنتاجِ وحدَه؛ لا قيمةَ ⇒ لا مزوّد (التقديمُ
 * يُرفَضُ بـ`PROVIDER_UNAVAILABLE`)؛ أيُّ قيمةٍ أخرى ⇒ رفضُ الإقلاع (لا مزوّدَ إنتاجيٌّ معتمَدٌ بعد).
 */
export function kycProviderFromEnv(env: Readonly<Record<string, string | undefined>>): KycProvider | null {
  const value = env.TRUST_KYC_PROVIDER;
  if (value === undefined || value === "") return null;
  if (value === "test") {
    if (env.NODE_ENV === "production") {
      throw new KycProviderRefused("TRUST_KYC_PROVIDER=test is refused when NODE_ENV=production.");
    }
    return createDeterministicTestKycProvider();
  }
  throw new KycProviderRefused(
    `TRUST_KYC_PROVIDER=${JSON.stringify(value)} is not a known provider; no production KYC vendor is approved yet.`,
  );
}

export class KycProviderRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KycProviderRefused";
  }
}
