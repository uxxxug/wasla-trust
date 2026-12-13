/**
 * الغرض: حالاتُ استخدامِ التحقّق (TR-9): فتحُ قضيّةٍ وتقديمُها وفحصُ المزوّدِ والمراجعةُ والقرارُ
 *   والإبطالُ والانتهاءُ والاستبقاءُ والمحو، ومستوى الثقة، وسجلّا القراراتِ والوصول، والتقارير.
 * الحالة: منفَّذ. بلا HTTP ولا قاعدة: المخزنُ (`store.ts`) والمزوّدُ (`kyc.ts`) منفذانِ يُحقَنان.
 * ينتمي إلى: verification
 *
 * ## الصلاحيّات (أدوارُ Trust الداخليّة من TR-8)
 *
 * | الفاعل | يستطيع |
 * | --- | --- |
 * | صاحبُ القضيّة (`member`+) | فتحُ قضيّتِه وتقديمُها وسحبُها والردُّ على طلبِ المعلومات وقراءتُها |
 * | `reviewer` | الطابور (بلا دليل)، إسنادُ قضيّةٍ غيرِ مُسندةٍ لنفسِه، وللمُسنَدِ وحدَه: قراءةُ الدليلِ وطلبُ المعلوماتِ والقرار |
 * | `admin` | ما سبق، وإعادةُ الإسنادِ لغيرِه، والإبطال، والسجلّات، والتقارير، والاستبقاء، والمحو |
 *
 * لا يراجعُ أحدٌ قضيّتَه (والقاعدةُ ترفضُه بقيد). قضيّةُ غيرِك تعودُ `NOT_FOUND` كقضيّةٍ غيرِ موجودة.
 * كلُّ قراءةٍ للدليلِ تُسجَّلُ في سجلِّ الوصولِ الحسّاس **قبلَ** إعادتِه؛ تعذّرُ التسجيلِ يمنعُ القراءة.
 */

import { randomUUID } from "node:crypto";
import { err, ok, type Result } from "../domain/result.js";
import {
  APPROVAL_VALIDITY_DAYS,
  APPROVE_REASONS,
  CASE_STATUSES,
  DAY_MS,
  DOCUMENT_TYPES,
  ERASURE_REASONS,
  EVIDENCE_RETENTION_DAYS,
  INFORMATION_DEADLINE_DAYS,
  INFORMATION_REASONS,
  LIVE_STATUSES,
  PROVIDER_KINDS,
  REJECT_REASONS,
  REVOKE_REASONS,
  TERMINAL_STATUSES,
  isCaseKind,
  isCaseStatus,
  levelOf,
  transitionAllowed,
  verifyChain,
  type AccessEntry,
  type AccessPurpose,
  type Action,
  type CaseKind,
  type CaseStatus,
  type ChainVerdict,
  type DecisionEntry,
  type DecisionEntryInput,
  type DocumentType,
  type TrustLevel,
  type VerificationCase,
} from "./model.js";
import type { KycProvider } from "./kyc.js";
import type { OutboxEventInput, ReportRow, VerificationStore } from "./store.js";

export type Role = "member" | "reviewer" | "admin";

export interface Principal {
  readonly account_id: string;
  readonly role: Role;
}

export type VerificationErrorCode =
  | "INVALID_REQUEST"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "LIVE_CASE_EXISTS"
  | "INVALID_TRANSITION"
  | "STALE"
  | "NOT_ASSIGNED"
  | "PREREQUISITE_MISSING"
  | "PROVIDER_UNAVAILABLE"
  | "PROVIDER_REJECTED_INPUT"
  | "PROVIDER_FAILED"
  | "EVIDENCE_MISMATCH"
  | "VERIFICATION_STORE_UNAVAILABLE";

/** ما يراه صاحبُ القضيّة: بلا هويّةِ المراجعِ ولا مرجعِ المزوّد. */
export interface SubjectCaseView {
  readonly case_id: string;
  readonly kind: CaseKind;
  readonly status: CaseStatus;
  readonly version: number;
  readonly evidence: VerificationCase["evidence"];
  readonly information_reason: string | null;
  readonly information_due_at: string | null;
  readonly decision_reason: string | null;
  readonly decided_at: string | null;
  readonly approval_expires_at: string | null;
  readonly revoked_reason: string | null;
  readonly revoked_at: string | null;
  readonly opened_at: string;
  readonly updated_at: string;
}

/** ما يراه المراجعُ في الطابور: بلا دليل. */
export type QueueCaseView = Omit<VerificationCase, "evidence"> & { readonly has_evidence: boolean };

export interface LevelView {
  readonly account_id: string;
  readonly level: TrustLevel;
  readonly basis: readonly { readonly kind: CaseKind; readonly case_id: string; readonly approval_expires_at: string }[];
  /** قرارُ المالك: التحقّقُ لا يمنحُ أيَّ صلاحيّةٍ في Trust ولا في غيرِه. */
  readonly grants_permissions: false;
}

export interface LevelChange {
  readonly account_id: string;
  readonly previous: TrustLevel;
  readonly level: TrustLevel;
  readonly cause: { readonly case_id: string; readonly kind: CaseKind; readonly action: Action };
  readonly at: string;
}

export interface VerificationServiceOptions {
  readonly store: VerificationStore;
  readonly provider: KycProvider | null;
  /** دورُ حسابٍ وحالتُه — للإسنادِ إلى غيرِ النفس (حسابُ Trust من TR-8). */
  readonly accountRole: (accountId: string) => Promise<{ readonly role: Role; readonly active: boolean } | null>;
  readonly now?: () => Date;
  readonly newId?: () => string;
  /** TR-10: أحداثٌ تُكتَبُ في الصادرِ بالمعاملةِ نفسِها حينَ يتغيّرُ المستوى. */
  readonly onLevelChange?: (change: LevelChange) => readonly OutboxEventInput[];
  /**
   * مددُ السياسة. الافتراضيّاتُ (365/14/90 يوماً) **قيمٌ هندسيّةٌ غيرُ إنتاجيّة**: المددُ الفعليّةُ قرارُ
   * المالكِ/المستشار (`docs/DATA_INVENTORY.md`) ولا تُدَّعى متطلّباً قانونيّاً.
   */
  readonly policy?: Partial<VerificationPolicy>;
}

export interface VerificationPolicy {
  readonly approvalValidityDays: Readonly<Record<CaseKind, number>>;
  readonly informationDeadlineDays: number;
  readonly evidenceRetentionDays: number;
}

export const DEFAULT_VERIFICATION_POLICY: VerificationPolicy = Object.freeze({
  approvalValidityDays: APPROVAL_VALIDITY_DAYS,
  informationDeadlineDays: INFORMATION_DEADLINE_DAYS,
  evidenceRetentionDays: EVIDENCE_RETENTION_DAYS,
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COUNTRY = /^[A-Z]{2}$/;
const DOC_NUMBER = /^[A-Za-z0-9]{4,32}$/;

function record(body: unknown): Record<string, unknown> | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  return body as Record<string, unknown>;
}
function onlyKeys(body: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(body).every((k) => allowed.includes(k));
}
function oneOf<T extends string>(list: readonly T[], v: unknown): v is T {
  return typeof v === "string" && (list as readonly string[]).includes(v);
}
const isStaff = (p: Principal): boolean => p.role === "reviewer" || p.role === "admin";

export function subjectView(c: VerificationCase): SubjectCaseView {
  return {
    case_id: c.case_id,
    kind: c.kind,
    status: c.status,
    version: c.version,
    evidence: c.evidence,
    information_reason: c.information_reason,
    information_due_at: c.information_due_at,
    decision_reason: c.decision_reason,
    decided_at: c.decided_at,
    approval_expires_at: c.approval_expires_at,
    revoked_reason: c.revoked_reason,
    revoked_at: c.revoked_at,
    opened_at: c.opened_at,
    updated_at: c.updated_at,
  };
}

export function queueView(c: VerificationCase): QueueCaseView {
  const { evidence, ...rest } = c;
  return { ...rest, has_evidence: evidence !== null };
}

export interface VerificationService {
  open(p: Principal, body: unknown): Promise<Result<SubjectCaseView, VerificationErrorCode>>;
  submit(p: Principal, caseId: string, body: unknown): Promise<Result<SubjectCaseView, VerificationErrorCode>>;
  withdraw(p: Principal, caseId: string): Promise<Result<SubjectCaseView, VerificationErrorCode>>;
  respond(p: Principal, caseId: string, body: unknown): Promise<Result<SubjectCaseView, VerificationErrorCode>>;
  mine(p: Principal): Promise<Result<{ readonly cases: readonly SubjectCaseView[]; readonly level: LevelView }, VerificationErrorCode>>;
  readOwn(p: Principal, caseId: string): Promise<Result<SubjectCaseView, VerificationErrorCode>>;
  level(accountId: string): Promise<Result<LevelView, VerificationErrorCode>>;

  queue(p: Principal, query: { status?: string | null; kind?: string | null; limit?: string | null }): Promise<
    Result<readonly QueueCaseView[], VerificationErrorCode>
  >;
  readForStaff(p: Principal, caseId: string, purpose: unknown): Promise<Result<VerificationCase, VerificationErrorCode>>;
  collectProviderResult(p: Principal | "system", caseId: string): Promise<Result<QueueCaseView | "pending", VerificationErrorCode>>;
  assign(p: Principal, caseId: string, body: unknown): Promise<Result<QueueCaseView, VerificationErrorCode>>;
  requestInformation(p: Principal, caseId: string, body: unknown): Promise<Result<QueueCaseView, VerificationErrorCode>>;
  decide(p: Principal, caseId: string, body: unknown): Promise<Result<QueueCaseView, VerificationErrorCode>>;
  revoke(p: Principal, caseId: string, body: unknown): Promise<Result<QueueCaseView, VerificationErrorCode>>;
  /** موافقةُ حسابٍ آليّةٌ بقناةٍ موثَّقة (TR-10: OTP). الفاعلُ النظام، والسببُ `channel_verified`. */
  approveContactBySystem(accountId: string, channel: string): Promise<Result<SubjectCaseView, VerificationErrorCode>>;

  maintenance(p: Principal | "system"): Promise<Result<{ expired: number; information_expired: number; evidence_purged: number }, VerificationErrorCode>>;
  erase(p: Principal, subjectId: string, body: unknown): Promise<Result<{ cases: number }, VerificationErrorCode>>;
  decisionLog(p: Principal, caseId: string | null): Promise<Result<readonly DecisionEntry[], VerificationErrorCode>>;
  verifyDecisionChain(p: Principal): Promise<Result<ChainVerdict, VerificationErrorCode>>;
  accessLog(p: Principal, query: { case_id?: string | null; subject?: string | null }): Promise<Result<readonly AccessEntry[], VerificationErrorCode>>;
  report(p: Principal): Promise<
    Result<
      {
        readonly counts: readonly ReportRow[];
        readonly backlog: { readonly waiting: number; readonly oldest_waiting_since: string | null };
        readonly chain: ChainVerdict;
        readonly grants_permissions: false;
      },
      VerificationErrorCode
    >
  >;
}

export function createVerificationService(options: VerificationServiceOptions): VerificationService {
  const store = options.store;
  const now = options.now ?? (() => new Date());
  const newId = options.newId ?? (() => randomUUID());
  const policy: VerificationPolicy = { ...DEFAULT_VERIFICATION_POLICY, ...(options.policy ?? {}) };
  for (const days of [...Object.values(policy.approvalValidityDays), policy.informationDeadlineDays, policy.evidenceRetentionDays]) {
    if (!Number.isInteger(days) || days < 1 || days > 3650) throw new RangeError("verification policy days must be integers in 1..3650");
  }

  const STORE = err("VERIFICATION_STORE_UNAVAILABLE" as const);

  async function load(caseId: string): Promise<Result<VerificationCase, VerificationErrorCode>> {
    if (!UUID.test(caseId)) return err("NOT_FOUND");
    const found = await store.getCase(caseId.toLowerCase());
    if (!found.ok) return STORE;
    if (found.value === null) return err("NOT_FOUND");
    return ok(found.value);
  }

  /** قضيّةُ الصاحبِ وحدَه؛ قضيّةُ غيرِه = غيرُ موجودة. */
  async function loadOwn(p: Principal, caseId: string): Promise<Result<VerificationCase, VerificationErrorCode>> {
    const c = await load(caseId);
    if (!c.ok) return c;
    if (c.value.subject_account_id !== p.account_id) return err("NOT_FOUND");
    return c;
  }

  function approvedKindsAt(cases: readonly VerificationCase[], at: string, except?: VerificationCase): Map<CaseKind, VerificationCase> {
    const out = new Map<CaseKind, VerificationCase>();
    for (const c of cases) {
      const row = except !== undefined && c.case_id === except.case_id ? except : c;
      if (row.status === "approved" && row.approval_expires_at !== null && row.approval_expires_at > at) out.set(row.kind, row);
    }
    return out;
  }

  async function computeLevel(accountId: string, at: string, override?: VerificationCase): Promise<Result<LevelView, VerificationErrorCode>> {
    const cases = await store.casesOfSubject(accountId);
    if (!cases.ok) return STORE;
    const approved = approvedKindsAt(cases.value, at, override);
    const level = levelOf(new Set(approved.keys()));
    return ok({
      account_id: accountId,
      level,
      basis: [...approved.values()]
        .sort((a, b) => (a.kind < b.kind ? -1 : 1))
        .map((c) => ({ kind: c.kind, case_id: c.case_id, approval_expires_at: c.approval_expires_at! })),
      grants_permissions: false,
    });
  }

  function logOf(
    c: VerificationCase,
    next: CaseStatus,
    action: Action,
    actor: Principal | "system" | "provider",
    reason: string | null,
    at: string,
  ): DecisionEntryInput {
    return {
      case_id: c.case_id,
      subject_account_id: c.subject_account_id,
      actor_account_id: typeof actor === "string" ? null : actor.account_id,
      actor_kind: actor === "system" ? "system" : actor === "provider" ? "provider" : "account",
      action,
      from_status: c.status,
      to_status: next,
      reason_code: reason,
      at,
    };
  }

  /** الكتابةُ الوحيدة: تفحصُ الجدولَ، ثمَّ تحسبُ تغيّرَ المستوى، ثمَّ مقارنةٌ-ثمَّ-كتابة. */
  async function move(
    c: VerificationCase,
    action: Action,
    actor: Principal | "system" | "provider",
    patch: Partial<VerificationCase> & { status: CaseStatus },
    reason: string | null,
  ): Promise<Result<VerificationCase, VerificationErrorCode>> {
    const at = now().toISOString();
    const sameStatusMaintenance = (action === "evidence_purged" || action === "erased") && patch.status === c.status;
    if (!sameStatusMaintenance && !transitionAllowed(c.status, patch.status, action)) return err("INVALID_TRANSITION");
    const next: VerificationCase = { ...c, ...patch, version: c.version + 1, updated_at: at };
    const touchesLevel = c.status === "approved" || next.status === "approved";
    const onLevelChange = options.onLevelChange;
    // المستوى «قبلُ» و«بعدُ» يُحسَبانِ داخلَ معاملةِ الكتابةِ من قضايا الصاحبِ تحتَ قفلِه (`store.transition`).
    const events =
      touchesLevel && onLevelChange !== undefined
        ? (subjectCases: readonly VerificationCase[]): readonly OutboxEventInput[] => {
            // «قبلُ» يعدُّ القضيّةَ المنتقلةَ على حالِها المخزَّنة: موافقةٌ تنتهي الآنَ كانت سارية — وإلّا لما
            // رأى الانتهاءُ تغيّراً، فيضيعُ الحدث.
            const before = levelOf(
              new Set(
                approvedKindsAt(subjectCases, at, c.status === "approved" ? { ...c, approval_expires_at: "9999-12-31T23:59:59.999Z" } : undefined).keys(),
              ),
            );
            const after = levelOf(new Set(approvedKindsAt(subjectCases, at, next).keys()));
            if (before === after) return [];
            return onLevelChange({
              account_id: c.subject_account_id,
              previous: before,
              level: after,
              cause: { case_id: c.case_id, kind: c.kind, action },
              at,
            });
          }
        : undefined;
    const written = await store.transition({
      expect: { status: c.status, version: c.version },
      next,
      log: logOf(c, next.status, action, actor, reason, at),
      ...(events ? { events } : {}),
    });
    if (!written.ok) return STORE;
    if (written.value === "stale") return err("STALE");
    if (written.value === "not_found") return err("NOT_FOUND");
    return ok(next);
  }

  function expectedVersion(input: Record<string, unknown>, c: VerificationCase): VerificationErrorCode | null {
    if (input.expected_version === undefined) return null;
    if (typeof input.expected_version !== "number" || !Number.isInteger(input.expected_version)) return "INVALID_REQUEST";
    return input.expected_version === c.version ? null : "STALE";
  }

  async function logAccess(p: Principal, c: VerificationCase, purpose: AccessPurpose, fields: readonly string[]): Promise<boolean> {
    const logged = await store.appendAccess({
      case_id: c.case_id,
      subject_account_id: c.subject_account_id,
      actor_account_id: p.account_id,
      purpose,
      fields,
      at: now().toISOString(),
    });
    return logged.ok;
  }

  async function readSubjectWithLog(p: Principal, c: VerificationCase): Promise<Result<SubjectCaseView, VerificationErrorCode>> {
    if (c.evidence !== null && !(await logAccess(p, c, "subject_self", ["evidence"]))) return STORE;
    return ok(subjectView(c));
  }

  return {
    async open(p, body) {
      const input = record(body);
      if (input === null || !onlyKeys(input, ["kind", "evidence"]) || !isCaseKind(input.kind)) return err("INVALID_REQUEST");
      const kind = input.kind;
      let evidence: VerificationCase["evidence"] = null;
      if (PROVIDER_KINDS.includes(kind)) {
        const e = record(input.evidence);
        if (
          e === null ||
          !onlyKeys(e, ["document_type", "issuing_country", "document_last4"]) ||
          !oneOf<DocumentType>(DOCUMENT_TYPES, e.document_type) ||
          typeof e.issuing_country !== "string" ||
          !COUNTRY.test(e.issuing_country) ||
          typeof e.document_last4 !== "string" ||
          !/^[A-Za-z0-9]{4}$/.test(e.document_last4)
        ) {
          return err("INVALID_REQUEST");
        }
        if (kind === "provider" && e.document_type !== "business_registration") return err("INVALID_REQUEST");
        if (kind === "identity" && e.document_type === "business_registration") return err("INVALID_REQUEST");
        evidence = { document_type: e.document_type, issuing_country: e.issuing_country, document_last4: e.document_last4 };
      } else if (input.evidence !== undefined) {
        return err("INVALID_REQUEST");
      }
      const at = now().toISOString();
      if (kind === "provider") {
        const level = await computeLevel(p.account_id, at);
        if (!level.ok) return level;
        if (level.value.level !== "identity_verified" && level.value.level !== "provider_verified") {
          return err("PREREQUISITE_MISSING");
        }
      }
      const row: VerificationCase = {
        case_id: newId(),
        subject_account_id: p.account_id,
        kind,
        status: "open",
        version: 1,
        evidence,
        provider: null,
        provider_ref: null,
        provider_result: null,
        assigned_reviewer_id: null,
        information_reason: null,
        information_due_at: null,
        decision_reason: null,
        decided_by: null,
        decided_at: null,
        approval_expires_at: null,
        revoked_reason: null,
        revoked_by: null,
        revoked_at: null,
        evidence_purged_at: null,
        erased_at: null,
        opened_at: at,
        updated_at: at,
      };
      const inserted = await store.insertCase({
        row,
        log: {
          case_id: row.case_id,
          subject_account_id: p.account_id,
          actor_account_id: p.account_id,
          actor_kind: "account",
          action: "open",
          from_status: null,
          to_status: "open",
          reason_code: null,
          at,
        },
      });
      if (!inserted.ok) return STORE;
      if (inserted.value === "live_case_exists") return err("LIVE_CASE_EXISTS");
      return ok(subjectView(row));
    },

    async submit(p, caseId, body) {
      const c = await loadOwn(p, caseId);
      if (!c.ok) return c;
      const input = record(body ?? {});
      if (input === null || !onlyKeys(input, ["document_number"])) return err("INVALID_REQUEST");
      if (c.value.status !== "open") return err("INVALID_TRANSITION");
      if (!PROVIDER_KINDS.includes(c.value.kind)) {
        if (input.document_number !== undefined) return err("INVALID_REQUEST");
        const moved = await move(c.value, "submit", p, { status: "pending_review" }, null);
        return moved.ok ? ok(subjectView(moved.value)) : moved;
      }
      if (typeof input.document_number !== "string" || !DOC_NUMBER.test(input.document_number)) return err("INVALID_REQUEST");
      const evidence = c.value.evidence;
      if (evidence === null) return err("INVALID_TRANSITION");
      if (input.document_number.slice(-4) !== evidence.document_last4) return err("EVIDENCE_MISMATCH");
      if (options.provider === null) return err("PROVIDER_UNAVAILABLE");
      const submitted = await options.provider.submit({
        reference: c.value.case_id,
        kind: c.value.kind,
        document_type: evidence.document_type,
        issuing_country: evidence.issuing_country,
        document_number: input.document_number,
      });
      if (!submitted.ok) return err(submitted.error === "invalid_input" ? "PROVIDER_REJECTED_INPUT" : "PROVIDER_UNAVAILABLE");
      const moved = await move(
        c.value,
        "submit",
        p,
        { status: "awaiting_provider", provider: options.provider.name, provider_ref: submitted.value.provider_ref },
        null,
      );
      return moved.ok ? ok(subjectView(moved.value)) : moved;
    },

    async withdraw(p, caseId) {
      const c = await loadOwn(p, caseId);
      if (!c.ok) return c;
      const moved = await move(c.value, "withdraw", p, { status: "withdrawn" }, "subject_request");
      return moved.ok ? ok(subjectView(moved.value)) : moved;
    },

    async respond(p, caseId, body) {
      const c = await loadOwn(p, caseId);
      if (!c.ok) return c;
      const input = record(body);
      if (input === null || !onlyKeys(input, ["confirmation"]) || input.confirmation !== true) return err("INVALID_REQUEST");
      const moved = await move(c.value, "respond", p, { status: "in_review", information_due_at: null }, c.value.information_reason);
      return moved.ok ? ok(subjectView(moved.value)) : moved;
    },

    async mine(p) {
      const cases = await store.casesOfSubject(p.account_id);
      if (!cases.ok) return STORE;
      // كلُّ قراءةٍ للدليلِ مسجَّلة — حتّى قراءةُ صاحبِه.
      for (const c of cases.value) {
        if (c.evidence !== null && !(await logAccess(p, c, "subject_self", ["evidence"]))) return STORE;
      }
      const level = await computeLevel(p.account_id, now().toISOString());
      if (!level.ok) return level;
      return ok({ cases: cases.value.map(subjectView), level: level.value });
    },

    async readOwn(p, caseId) {
      const c = await loadOwn(p, caseId);
      if (!c.ok) return c;
      return readSubjectWithLog(p, c.value);
    },

    level(accountId) {
      return computeLevel(accountId, now().toISOString());
    },

    async queue(p, query) {
      if (!isStaff(p)) return err("FORBIDDEN");
      let statuses: readonly CaseStatus[] = ["pending_review", "in_review", "awaiting_information", "awaiting_provider"];
      if (query.status !== undefined && query.status !== null) {
        if (!isCaseStatus(query.status)) return err("INVALID_REQUEST");
        statuses = [query.status];
      }
      let kind: CaseKind | null = null;
      if (query.kind !== undefined && query.kind !== null) {
        if (!isCaseKind(query.kind)) return err("INVALID_REQUEST");
        kind = query.kind;
      }
      let limit = 50;
      if (query.limit !== undefined && query.limit !== null) {
        if (!/^[0-9]{1,3}$/.test(query.limit)) return err("INVALID_REQUEST");
        limit = Number(query.limit);
        if (limit < 1 || limit > 200) return err("INVALID_REQUEST");
      }
      const rows = await store.queue({ statuses, kind, limit });
      if (!rows.ok) return STORE;
      return ok(rows.value.filter((c) => c.subject_account_id !== p.account_id).map(queueView));
    },

    async readForStaff(p, caseId, purpose) {
      if (!isStaff(p)) return err("FORBIDDEN");
      if (purpose !== "review" && purpose !== "admin_audit") return err("INVALID_REQUEST");
      const c = await load(caseId);
      if (!c.ok) return c;
      if (c.value.subject_account_id === p.account_id) return err("FORBIDDEN");
      if (purpose === "admin_audit" && p.role !== "admin") return err("FORBIDDEN");
      if (purpose === "review" && c.value.assigned_reviewer_id !== p.account_id) return err("NOT_ASSIGNED");
      if (!(await logAccess(p, c.value, purpose, ["evidence", "provider_ref", "provider_result"]))) return STORE;
      return ok(c.value);
    },

    async collectProviderResult(p, caseId) {
      if (p !== "system" && !isStaff(p)) return err("FORBIDDEN");
      const c = await load(caseId);
      if (!c.ok) return c;
      if (c.value.status !== "awaiting_provider" || c.value.provider_ref === null) return err("INVALID_TRANSITION");
      if (options.provider === null || options.provider.name !== c.value.provider) return err("PROVIDER_UNAVAILABLE");
      const result = await options.provider.result(c.value.provider_ref);
      if (!result.ok) return err("PROVIDER_UNAVAILABLE");
      if (result.value.outcome === "pending") return ok("pending");
      const moved = await move(c.value, "provider_result", "provider", { status: "pending_review", provider_result: result.value.outcome }, result.value.outcome);
      return moved.ok ? ok(queueView(moved.value)) : moved;
    },

    async assign(p, caseId, body) {
      if (!isStaff(p)) return err("FORBIDDEN");
      const input = record(body ?? {});
      if (input === null || !onlyKeys(input, ["assignee_account_id", "expected_version"])) return err("INVALID_REQUEST");
      const c = await load(caseId);
      if (!c.ok) return c;
      const stale = expectedVersion(input, c.value);
      if (stale !== null) return err(stale);
      let assignee = p.account_id;
      if (input.assignee_account_id !== undefined) {
        if (typeof input.assignee_account_id !== "string" || !UUID.test(input.assignee_account_id)) return err("INVALID_REQUEST");
        assignee = input.assignee_account_id.toLowerCase();
      }
      if (assignee !== p.account_id && p.role !== "admin") return err("FORBIDDEN");
      if (c.value.subject_account_id === assignee) return err("FORBIDDEN");
      if (c.value.status === "in_review" && p.role !== "admin") return err("FORBIDDEN");
      if (c.value.status === "in_review" && c.value.assigned_reviewer_id === assignee) return err("INVALID_TRANSITION");
      if (assignee !== p.account_id) {
        const role = await options.accountRole(assignee);
        if (role === null || !role.active || (role.role !== "reviewer" && role.role !== "admin")) return err("INVALID_REQUEST");
      }
      const moved = await move(c.value, "assign", p, { status: "in_review", assigned_reviewer_id: assignee }, null);
      return moved.ok ? ok(queueView(moved.value)) : moved;
    },

    async requestInformation(p, caseId, body) {
      if (!isStaff(p)) return err("FORBIDDEN");
      const input = record(body);
      if (input === null || !onlyKeys(input, ["reason_code", "expected_version"]) || !oneOf(INFORMATION_REASONS, input.reason_code)) {
        return err("INVALID_REQUEST");
      }
      const c = await load(caseId);
      if (!c.ok) return c;
      if (c.value.assigned_reviewer_id !== p.account_id) return err("NOT_ASSIGNED");
      const stale = expectedVersion(input, c.value);
      if (stale !== null) return err(stale);
      const due = new Date(now().getTime() + policy.informationDeadlineDays * DAY_MS).toISOString();
      const moved = await move(
        c.value,
        "request_information",
        p,
        { status: "awaiting_information", information_reason: input.reason_code, information_due_at: due },
        input.reason_code,
      );
      return moved.ok ? ok(queueView(moved.value)) : moved;
    },

    async decide(p, caseId, body) {
      if (!isStaff(p)) return err("FORBIDDEN");
      const input = record(body);
      if (input === null || !onlyKeys(input, ["decision", "reason_code", "expected_version"])) return err("INVALID_REQUEST");
      const approve = input.decision === "approved";
      if (!approve && input.decision !== "rejected") return err("INVALID_REQUEST");
      if (approve ? !oneOf(APPROVE_REASONS, input.reason_code) : !oneOf(REJECT_REASONS, input.reason_code)) return err("INVALID_REQUEST");
      const c = await load(caseId);
      if (!c.ok) return c;
      if (c.value.subject_account_id === p.account_id) return err("FORBIDDEN");
      if (c.value.assigned_reviewer_id !== p.account_id) return err("NOT_ASSIGNED");
      const stale = expectedVersion(input, c.value);
      if (stale !== null) return err(stale);
      if (approve && PROVIDER_KINDS.includes(c.value.kind)) {
        if (c.value.provider_result === null) return err("INVALID_TRANSITION");
        if (c.value.provider_result === "failed") return err("PROVIDER_FAILED");
        if (input.reason_code === "provider_clear_confirmed" && c.value.provider_result !== "clear") return err("INVALID_REQUEST");
      }
      if (approve && input.reason_code === "provider_clear_confirmed" && !PROVIDER_KINDS.includes(c.value.kind)) return err("INVALID_REQUEST");
      const at = now();
      const patch: Partial<VerificationCase> & { status: CaseStatus } = approve
        ? {
            status: "approved",
            decided_by: p.account_id,
            decided_at: at.toISOString(),
            decision_reason: input.reason_code as string,
            approval_expires_at: new Date(at.getTime() + policy.approvalValidityDays[c.value.kind] * DAY_MS).toISOString(),
          }
        : { status: "rejected", decided_by: p.account_id, decided_at: at.toISOString(), decision_reason: input.reason_code as string };
      const moved = await move(c.value, approve ? "approve" : "reject", p, patch, input.reason_code as string);
      return moved.ok ? ok(queueView(moved.value)) : moved;
    },

    async revoke(p, caseId, body) {
      if (p.role !== "admin") return err("FORBIDDEN");
      const input = record(body);
      if (input === null || !onlyKeys(input, ["reason_code", "expected_version"]) || !oneOf(REVOKE_REASONS, input.reason_code)) {
        return err("INVALID_REQUEST");
      }
      const c = await load(caseId);
      if (!c.ok) return c;
      if (c.value.subject_account_id === p.account_id) return err("FORBIDDEN");
      const stale = expectedVersion(input, c.value);
      if (stale !== null) return err(stale);
      const moved = await move(
        c.value,
        "revoke",
        p,
        { status: "revoked", revoked_by: p.account_id, revoked_at: now().toISOString(), revoked_reason: input.reason_code },
        input.reason_code,
      );
      return moved.ok ? ok(queueView(moved.value)) : moved;
    },

    async approveContactBySystem(accountId, channel) {
      if (!UUID.test(accountId) || !/^[a-z_]{1,32}$/.test(channel)) return err("INVALID_REQUEST");
      const subject: Principal = { account_id: accountId.toLowerCase(), role: "member" };
      let opened = await this.open(subject, { kind: "account" });
      if (!opened.ok) {
        if (opened.error !== "LIVE_CASE_EXISTS") return opened;
        const all = await store.casesOfSubject(subject.account_id);
        if (!all.ok) return STORE;
        const live = all.value.find((c) => c.kind === "account" && (LIVE_STATUSES.includes(c.status) || c.status === "approved"));
        if (live === undefined) return err("STALE");
        if (live.status === "approved") return ok(subjectView(live));
        if (live.status !== "open") return err("INVALID_TRANSITION");
        opened = ok(subjectView(live));
      }
      const c = await load(opened.value.case_id);
      if (!c.ok) return c;
      // النظامُ يمرُّ بالجدولِ نفسِه: open → pending_review → in_review → approved، كلُّ خطوةٍ في السجلّ.
      const submitted = await move(c.value, "submit", "system", { status: "pending_review" }, `${channel}_verified`.slice(0, 64));
      if (!submitted.ok) return submitted;
      const reviewing = await move(submitted.value, "assign", "system", { status: "in_review", assigned_reviewer_id: null }, null);
      if (!reviewing.ok) return reviewing;
      const at = now();
      const approved = await move(
        reviewing.value,
        "approve",
        "system",
        {
          status: "approved",
          decided_by: null,
          decided_at: at.toISOString(),
          decision_reason: "channel_verified",
          approval_expires_at: new Date(at.getTime() + policy.approvalValidityDays.account * DAY_MS).toISOString(),
        },
        "channel_verified",
      );
      return approved.ok ? ok(subjectView(approved.value)) : approved;
    },

    async maintenance(p) {
      if (p !== "system" && p.role !== "admin") return err("FORBIDDEN");
      const at = now();
      const evidenceBefore = new Date(at.getTime() - policy.evidenceRetentionDays * DAY_MS).toISOString();
      const due = await store.dueForMaintenance({ at: at.toISOString(), evidenceBefore, limit: 500 });
      if (!due.ok) return STORE;
      const counts = { expired: 0, information_expired: 0, evidence_purged: 0 };
      const actor = p === "system" ? "system" : p;
      for (const c of due.value) {
        let row = c;
        if (row.status === "approved" && row.approval_expires_at !== null && row.approval_expires_at <= at.toISOString()) {
          const moved = await move(row, "expire", actor, { status: "expired" }, "approval_expired");
          if (!moved.ok) {
            if (moved.error === "STALE") continue;
            return moved;
          }
          counts.expired += 1;
          continue;
        }
        if (row.status === "awaiting_information" && row.information_due_at !== null && row.information_due_at <= at.toISOString()) {
          const moved = await move(row, "expire", actor, { status: "expired" }, "information_deadline");
          if (!moved.ok) {
            if (moved.error === "STALE") continue;
            return moved;
          }
          counts.information_expired += 1;
          continue;
        }
        if (row.evidence !== null && TERMINAL_STATUSES.includes(row.status) && row.updated_at <= evidenceBefore) {
          const moved = await move(row, "evidence_purged", actor, { status: row.status, evidence: null, evidence_purged_at: at.toISOString() }, "retention");
          if (!moved.ok) {
            if (moved.error === "STALE") continue;
            return moved;
          }
          row = moved.value;
          counts.evidence_purged += 1;
        }
      }
      return ok(counts);
    },

    async erase(p, subjectId, body) {
      if (p.role !== "admin") return err("FORBIDDEN");
      const input = record(body);
      if (input === null || !onlyKeys(input, ["reason_code"]) || !oneOf(ERASURE_REASONS, input.reason_code)) return err("INVALID_REQUEST");
      if (!UUID.test(subjectId)) return err("INVALID_REQUEST");
      if (subjectId.toLowerCase() === p.account_id) return err("FORBIDDEN");
      const cases = await store.casesOfSubject(subjectId.toLowerCase());
      if (!cases.ok) return STORE;
      let count = 0;
      for (const original of cases.value) {
        let c = original;
        if (LIVE_STATUSES.includes(c.status)) {
          const moved = await move(c, "withdraw", p, { status: "withdrawn" }, input.reason_code);
          if (!moved.ok) return moved;
          c = moved.value;
        } else if (c.status === "approved") {
          const moved = await move(
            c,
            "revoke",
            p,
            { status: "revoked", revoked_by: p.account_id, revoked_at: now().toISOString(), revoked_reason: "subject_request" },
            input.reason_code,
          );
          if (!moved.ok) return moved;
          c = moved.value;
        }
        if (c.evidence !== null || c.erased_at === null) {
          if (c.evidence !== null && !(await logAccess(p, c, "erasure", ["evidence"]))) return STORE;
          const at = now().toISOString();
          const moved = await move(
            c,
            "erased",
            p,
            { status: c.status, evidence: null, evidence_purged_at: c.evidence_purged_at ?? at, erased_at: at },
            input.reason_code,
          );
          if (!moved.ok) return moved;
          count += 1;
        }
      }
      return ok({ cases: count });
    },

    async decisionLog(p, caseId) {
      if (p.role !== "admin") return err("FORBIDDEN");
      if (caseId !== null && !UUID.test(caseId)) return err("INVALID_REQUEST");
      const rows = await store.decisionLog(caseId === null ? null : caseId.toLowerCase());
      return rows.ok ? ok(rows.value) : STORE;
    },

    async verifyDecisionChain(p) {
      if (p.role !== "admin") return err("FORBIDDEN");
      const rows = await store.decisionLog(null);
      return rows.ok ? ok(verifyChain(rows.value)) : STORE;
    },

    async accessLog(p, query) {
      if (p.role !== "admin") return err("FORBIDDEN");
      const caseId = query.case_id ?? null;
      const subject = query.subject ?? null;
      if ((caseId !== null && !UUID.test(caseId)) || (subject !== null && !UUID.test(subject))) return err("INVALID_REQUEST");
      const rows = await store.accessLog({ caseId: caseId?.toLowerCase() ?? null, subjectId: subject?.toLowerCase() ?? null });
      return rows.ok ? ok(rows.value) : STORE;
    },

    async report(p) {
      if (p.role !== "admin") return err("FORBIDDEN");
      const counts = await store.report();
      if (!counts.ok) return STORE;
      const waiting = await store.queue({ statuses: ["pending_review"], kind: null, limit: 200 });
      if (!waiting.ok) return STORE;
      const log = await store.decisionLog(null);
      if (!log.ok) return STORE;
      const waitingCount = counts.value.filter((r) => r.status === "pending_review").reduce((a, r) => a + r.count, 0);
      return ok({
        counts: counts.value,
        backlog: { waiting: waitingCount, oldest_waiting_since: waiting.value[0]?.updated_at ?? null },
        chain: verifyChain(log.value),
        grants_permissions: false,
      });
    },
  };
}

export { CASE_STATUSES };
