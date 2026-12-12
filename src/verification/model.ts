/**
 * الغرض: نموذجُ التحقّقِ في Trust (TR-9) — أنواعُ القضايا، وآلةُ الحالاتِ المغلقة، ومستوياتُ الثقةِ
 *   الصريحة، ورموزُ الأسبابِ القياسيّة، وسلسلةُ تجزئةِ سجلِّ القرارات.
 * الحالة: منفَّذ. لا قاعدةَ ولا HTTP هنا: جداولُ ثابتةٌ ودوالُّ نقيّة يحكمُ بها المخزنانِ والخدمة،
 *   والجدولُ نفسُه منسوخٌ في مشغّلِ القاعدة (`migrations/0006_verification.sql`) فلا يكفي تجاوزُ أحدِهما.
 * ينتمي إلى: verification
 *
 * ## ما لا يفعلُه التحقّق
 *
 * مستوى الثقةِ حقيقةٌ عن حسابِ Trust وحدَه. لا يمنحُ صلاحيّةً في Trust ولا في أيِّ منتجٍ آخر
 * (`grants_permissions: false` قرارُ المالك)، ولا يربطُ حساباً بهويّةٍ في Core.
 */

import { createHash } from "node:crypto";

export const CASE_KINDS = ["account", "identity", "provider"] as const;
export type CaseKind = (typeof CASE_KINDS)[number];

export const CASE_STATUSES = [
  "open",
  "awaiting_provider",
  "pending_review",
  "in_review",
  "awaiting_information",
  "approved",
  "rejected",
  "withdrawn",
  "expired",
  "revoked",
] as const;
export type CaseStatus = (typeof CASE_STATUSES)[number];

/** حالاتٌ «حيّة» — قضيّةٌ واحدةٌ منها لكلِّ (حساب، نوع)، ومعها `approved` (فهرسٌ جزئيٌّ فريد). */
export const LIVE_STATUSES: readonly CaseStatus[] = [
  "open",
  "awaiting_provider",
  "pending_review",
  "in_review",
  "awaiting_information",
];
export const TERMINAL_STATUSES: readonly CaseStatus[] = ["rejected", "withdrawn", "expired", "revoked"];

export type Action =
  | "open"
  | "submit"
  | "provider_result"
  | "assign"
  | "request_information"
  | "respond"
  | "approve"
  | "reject"
  | "withdraw"
  | "revoke"
  | "expire"
  | "evidence_purged"
  | "erased";

/**
 * جدولُ الانتقالاتِ المغلق: (من، إلى) ⇒ الأفعالُ التي تُحدثُه. أيُّ زوجٍ غائبٍ مرفوض.
 * نسختُه في القاعدة: `trust_verification_transition_allowed()` — اختبارُ `tests/pg/verification-schema.test.ts`
 * يقارنُ الجدولينِ حرفاً بحرف.
 */
export const TRANSITIONS: Readonly<Record<string, readonly Action[]>> = Object.freeze({
  "open>awaiting_provider": ["submit"],
  "open>pending_review": ["submit"],
  "awaiting_provider>pending_review": ["provider_result"],
  "pending_review>in_review": ["assign"],
  "in_review>in_review": ["assign"],
  "in_review>awaiting_information": ["request_information"],
  "awaiting_information>in_review": ["respond"],
  "in_review>approved": ["approve"],
  "in_review>rejected": ["reject"],
  "open>withdrawn": ["withdraw"],
  "awaiting_provider>withdrawn": ["withdraw"],
  "pending_review>withdrawn": ["withdraw"],
  "in_review>withdrawn": ["withdraw"],
  "awaiting_information>withdrawn": ["withdraw"],
  "awaiting_information>expired": ["expire"],
  "approved>expired": ["expire"],
  "approved>revoked": ["revoke"],
});

export function transitionAllowed(from: CaseStatus, to: CaseStatus, action: Action): boolean {
  return (TRANSITIONS[`${from}>${to}`] ?? []).includes(action);
}

/** أنواعٌ تحتاجُ فحصَ مزوّدِ KYC قبلَ المراجعة؛ `account` يُراجَعُ مباشرةً (أو يُوثَّقُ بـOTP في TR-10). */
export const PROVIDER_KINDS: readonly CaseKind[] = ["identity", "provider"];

// ── مستوياتُ الثقة ───────────────────────────────────────────────────────────

export const TRUST_LEVELS = ["none", "contact_verified", "identity_verified", "provider_verified"] as const;
export type TrustLevel = (typeof TRUST_LEVELS)[number];

/**
 * القاعدةُ الصريحةُ لكلِّ مستوى: النوعُ الذي يمنحُه، والمستوياتُ التي يشترطُها. لا استنتاجَ:
 * مستوى `provider_verified` لا يقومُ إلّا على قضيّةِ `provider` معتمَدةٍ **وقضيّةِ `identity` معتمَدة**
 * سارِيَتَين؛ إبطالُ الهويّةِ يُسقِطُه.
 */
export const LEVEL_RULES: ReadonlyArray<{ readonly level: TrustLevel; readonly kinds: readonly CaseKind[] }> = Object.freeze([
  { level: "provider_verified", kinds: ["identity", "provider"] },
  { level: "identity_verified", kinds: ["identity"] },
  { level: "contact_verified", kinds: ["account"] },
]);

/** مدّةُ سريانِ الاعتمادِ لكلِّ نوع (قيمٌ غيرُ إنتاجيّةٍ يقرّرُها المالك؛ `docs/VERIFICATION.md` §٥). */
export const APPROVAL_VALIDITY_DAYS: Readonly<Record<CaseKind, number>> = Object.freeze({
  account: 365,
  identity: 365,
  provider: 365,
});

/** مهلةُ ردِّ صاحبِ القضيّةِ على طلبِ معلومات قبلَ أن تنتهيَ القضيّة. */
export const INFORMATION_DEADLINE_DAYS = 14;

/** الاستبقاء: بعدَ القرارِ النهائيِّ بهذه المدّةِ يُمحى الدليلُ (لا القرارُ ولا سجلُّه). */
export const EVIDENCE_RETENTION_DAYS = 90;

export function levelOf(approvedKinds: ReadonlySet<CaseKind>): TrustLevel {
  for (const rule of LEVEL_RULES) {
    if (rule.kinds.every((kind) => approvedKinds.has(kind))) return rule.level;
  }
  return "none";
}

// ── رموزُ الأسبابِ القياسيّة ──────────────────────────────────────────────────

export const REJECT_REASONS = [
  "document_unreadable",
  "document_expired",
  "details_mismatch",
  "provider_failed",
  "suspected_fraud",
  "incomplete",
  "other",
] as const;
export const APPROVE_REASONS = ["evidence_sufficient", "provider_clear_confirmed"] as const;
export const REVOKE_REASONS = ["fraud_confirmed", "document_invalidated", "subject_request", "decision_error"] as const;
export const INFORMATION_REASONS = ["clearer_document", "additional_document", "confirm_details"] as const;
export const ERASURE_REASONS = ["subject_request", "account_closed", "legal_obligation"] as const;

export type RejectReason = (typeof REJECT_REASONS)[number];
export type RevokeReason = (typeof REVOKE_REASONS)[number];

// ── الدليل: الحدُّ الأدنى، بلا رقمِ وثيقةٍ كامل ───────────────────────────────────

export const DOCUMENT_TYPES = ["national_id", "residence_permit", "passport", "business_registration"] as const;
export type DocumentType = (typeof DOCUMENT_TYPES)[number];

/** ما يُحفَظُ من الدليل. رقمُ الوثيقةِ الكاملُ يُمرَّرُ للمزوّدِ مرّةً ولا يُخزَّن؛ تبقى آخرُ أربعِ خاناتٍ للمراجِع. */
export interface Evidence {
  readonly document_type: DocumentType;
  readonly issuing_country: string;
  readonly document_last4: string;
}

// ── سجلُّ القرارات: سلسلةُ تجزئة ───────────────────────────────────────────────

export const GENESIS_HASH = "0".repeat(64);

export interface DecisionEntryInput {
  readonly case_id: string;
  readonly subject_account_id: string;
  readonly actor_account_id: string | null;
  readonly actor_kind: "account" | "system" | "provider";
  readonly action: Action;
  readonly from_status: CaseStatus | null;
  readonly to_status: CaseStatus;
  readonly reason_code: string | null;
  readonly at: string;
}

export interface DecisionEntry extends DecisionEntryInput {
  readonly seq: number;
  readonly prev_hash: string;
  readonly entry_hash: string;
}

/** تجزئةُ مدخلٍ = sha256(السابقةُ | الحقولُ بترتيبٍ ثابت). أيُّ تعديلٍ أو حذفٍ أو إدراجٍ يكسرُ ما بعدَه. */
export function entryHash(prev: string, e: DecisionEntryInput): string {
  const canonical = [
    prev,
    e.case_id,
    e.subject_account_id,
    e.actor_account_id ?? "",
    e.actor_kind,
    e.action,
    e.from_status ?? "",
    e.to_status,
    e.reason_code ?? "",
    new Date(e.at).toISOString(),
  ].join("|");
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

export interface ChainVerdict {
  readonly ok: boolean;
  readonly entries: number;
  /** أوّلُ `seq` لا يطابق، أو `null`. */
  readonly broken_at: number | null;
}

export function verifyChain(entries: readonly DecisionEntry[]): ChainVerdict {
  let prev = GENESIS_HASH;
  let lastSeq = 0;
  for (const e of entries) {
    if (e.seq !== lastSeq + 1 || e.prev_hash !== prev || entryHash(prev, e) !== e.entry_hash) {
      return { ok: false, entries: entries.length, broken_at: e.seq };
    }
    prev = e.entry_hash;
    lastSeq = e.seq;
  }
  return { ok: true, entries: entries.length, broken_at: null };
}

// ── سجلُّ الوصولِ الحسّاس ──────────────────────────────────────────────────────

export const ACCESS_PURPOSES = ["review", "subject_self", "admin_audit", "erasure"] as const;
export type AccessPurpose = (typeof ACCESS_PURPOSES)[number];

export interface AccessEntryInput {
  readonly case_id: string;
  readonly subject_account_id: string;
  readonly actor_account_id: string;
  readonly purpose: AccessPurpose;
  readonly fields: readonly string[];
  readonly at: string;
}

export interface AccessEntry extends AccessEntryInput {
  readonly id: number;
}

// ── القضيّة ────────────────────────────────────────────────────────────────

export interface VerificationCase {
  readonly case_id: string;
  readonly subject_account_id: string;
  readonly kind: CaseKind;
  readonly status: CaseStatus;
  readonly version: number;
  readonly evidence: Evidence | null;
  readonly provider: string | null;
  readonly provider_ref: string | null;
  readonly provider_result: "clear" | "consider" | "failed" | null;
  readonly assigned_reviewer_id: string | null;
  readonly information_reason: string | null;
  readonly information_due_at: string | null;
  readonly decision_reason: string | null;
  readonly decided_by: string | null;
  readonly decided_at: string | null;
  readonly approval_expires_at: string | null;
  readonly revoked_reason: string | null;
  readonly revoked_by: string | null;
  readonly revoked_at: string | null;
  readonly evidence_purged_at: string | null;
  readonly erased_at: string | null;
  readonly opened_at: string;
  readonly updated_at: string;
}

export function isCaseKind(v: unknown): v is CaseKind {
  return typeof v === "string" && (CASE_KINDS as readonly string[]).includes(v);
}
export function isCaseStatus(v: unknown): v is CaseStatus {
  return typeof v === "string" && (CASE_STATUSES as readonly string[]).includes(v);
}

export const DAY_MS = 24 * 60 * 60 * 1000;
