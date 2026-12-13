/**
 * الغرض: منفذُ مخزنِ التحقّق (TR-9) — ما تحتاجُه الخدمةُ من القاعدة ولا شيءَ غيرُه — وتنفيذُ الذاكرة.
 * الحالة: منفَّذ. تنفيذُ PostgreSQL في `store-pg.ts`؛ مجموعةُ المطابقةِ في
 *   `tests/conformance/verification*.test.ts` تُشغَّلُ على الاثنين.
 * ينتمي إلى: verification
 *
 * ## التزامن
 *
 * كلُّ كتابةٍ على قضيّةٍ قائمةٍ **مقارنةٌ-ثمّ-كتابة** على `(status, version)`: الخدمةُ تقرأ، تحكم،
 * ثمَّ تطلبُ الكتابةَ بشرطِ أنّ القضيّةَ لم تتغيّر. خاسرُ السباقِ يعودُ `stale` ولا يكتبُ شيئاً — ولا
 * سطرَ في سجلِّ القرارات. وفتحُ قضيّةٍ ثانيةٍ حيّةٍ من النوعِ نفسِه يعودُ `live_case_exists`.
 *
 * ## سجلُّ القرارات
 *
 * كلُّ كتابةٍ تُلحِقُ مدخلاً واحداً في المعاملةِ نفسِها، والمخزنُ يحسبُ `prev_hash`/`entry_hash` تحتَ
 * قفلٍ يُسلسلُ السلسلة؛ فلا مدخلانِ بالسابقِ نفسِه.
 */

import { ok, type Result } from "../domain/result.js";
import {
  GENESIS_HASH,
  LIVE_STATUSES,
  TERMINAL_STATUSES,
  entryHash,
  type AccessEntry,
  type AccessEntryInput,
  type CaseKind,
  type CaseStatus,
  type DecisionEntry,
  type DecisionEntryInput,
  type VerificationCase,
} from "./model.js";

export interface VerificationStoreFailure {
  readonly code: "VERIFICATION_STORE_FAILED";
}

/** حدثٌ صادرٌ يُكتَبُ في صندوقِ الصادرِ بالمعاملةِ نفسِها (TR-10). */
export interface OutboxEventInput {
  readonly event_id: string;
  readonly event_type: string;
  readonly version: number;
  readonly entity_id: string;
  readonly occurred_at: string;
  readonly envelope: unknown;
}

export interface QueueFilter {
  readonly statuses: readonly CaseStatus[];
  readonly kind: CaseKind | null;
  readonly limit: number;
}

export interface ReportRow {
  readonly kind: CaseKind;
  readonly status: CaseStatus;
  readonly count: number;
}

export interface VerificationStore {
  insertCase(input: {
    readonly row: VerificationCase;
    readonly log: DecisionEntryInput;
  }): Promise<Result<"inserted" | "live_case_exists", VerificationStoreFailure>>;
  /**
   * يكتبُ `next` فقط إن كانت القضيّةُ ما زالت على `expect` (الحالةُ والإصدار)، ويُلحِقُ `log` في المعاملةِ
   * نفسِها. `stale` حينَ سبقَ أحد؛ `not_found` حينَ لا قضيّة.
   *
   * `events` يُستدعى **داخلَ المعاملة** بعدَ نجاحِ المقارنة، بقضايا الصاحبِ كما هي قبلَ الكتابة، وتحتَ
   * قفلٍ يُسلسلُ كلَّ انتقالاتِ الصاحبِ الواحد؛ وما يعيدُه يُكتَبُ في الصادرِ بالمعاملةِ نفسِها. فالمستوى
   * «قبلُ» و«بعدُ» يُحسَبانِ من حالةٍ لا يغيّرُها انتقالٌ متزامنٌ على قضيّةٍ أخرى للصاحبِ نفسِه (تدقيقُ TR-9،
   * 2026-12-13: حسابُهما خارجَ المعاملةِ كان يُضيِّعُ حدثاً أو يكرّرُه).
   */
  transition(input: {
    readonly expect: { readonly status: CaseStatus; readonly version: number };
    readonly next: VerificationCase;
    readonly log: DecisionEntryInput;
    readonly events?: (subjectCasesBefore: readonly VerificationCase[]) => readonly OutboxEventInput[];
  }): Promise<Result<"written" | "stale" | "not_found", VerificationStoreFailure>>;
  getCase(caseId: string): Promise<Result<VerificationCase | null, VerificationStoreFailure>>;
  casesOfSubject(subjectId: string): Promise<Result<readonly VerificationCase[], VerificationStoreFailure>>;
  queue(filter: QueueFilter): Promise<Result<readonly VerificationCase[], VerificationStoreFailure>>;
  /** قضايا تحتاجُ عملَ النظام: موافقاتٌ انتهت، وطلباتُ معلوماتٍ فاتت مهلتُها، وأدلّةٌ فاتَ استبقاؤها. */
  dueForMaintenance(input: {
    readonly at: string;
    readonly evidenceBefore: string;
    readonly limit: number;
  }): Promise<Result<readonly VerificationCase[], VerificationStoreFailure>>;
  appendAccess(entry: AccessEntryInput): Promise<Result<void, VerificationStoreFailure>>;
  decisionLog(caseId: string | null): Promise<Result<readonly DecisionEntry[], VerificationStoreFailure>>;
  accessLog(input: { readonly caseId: string | null; readonly subjectId: string | null }): Promise<
    Result<readonly AccessEntry[], VerificationStoreFailure>
  >;
  report(): Promise<Result<readonly ReportRow[], VerificationStoreFailure>>;
}

const clone = <T>(v: T): T => (v === null || v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T));

export interface MemoryVerificationStore extends VerificationStore {
  /** للاختبار: صندوقُ الصادرِ كما كُتِب. */
  readonly outbox: readonly OutboxEventInput[];
}

export function createMemoryVerificationStore(): MemoryVerificationStore {
  const cases = new Map<string, VerificationCase>();
  const decisions: DecisionEntry[] = [];
  const access: AccessEntry[] = [];
  const outbox: OutboxEventInput[] = [];

  function append(log: DecisionEntryInput): void {
    const prev = decisions.length === 0 ? GENESIS_HASH : decisions[decisions.length - 1]!.entry_hash;
    decisions.push({ ...log, seq: decisions.length + 1, prev_hash: prev, entry_hash: entryHash(prev, log) });
  }

  const blocking = (c: VerificationCase): boolean => LIVE_STATUSES.includes(c.status) || c.status === "approved";

  return {
    outbox,
    async insertCase({ row, log }) {
      for (const c of cases.values()) {
        if (c.subject_account_id === row.subject_account_id && c.kind === row.kind && blocking(c)) {
          return ok("live_case_exists");
        }
      }
      cases.set(row.case_id, clone(row));
      append(log);
      return ok("inserted");
    },
    async transition({ expect, next, log, events }) {
      // بلا `await` بينَ القراءةِ والكتابة: الذاكرةُ ذرّيّةٌ في حلقةِ الأحداثِ الواحدة.
      const current = cases.get(next.case_id);
      if (current === undefined) return ok("not_found");
      if (current.status !== expect.status || current.version !== expect.version) return ok("stale");
      const before = [...cases.values()].filter((c) => c.subject_account_id === next.subject_account_id).map(clone);
      const produced = events === undefined ? [] : events(before);
      cases.set(next.case_id, clone(next));
      append(log);
      for (const e of produced) outbox.push(clone(e));
      return ok("written");
    },
    async getCase(caseId) {
      return ok(clone(cases.get(caseId) ?? null));
    },
    async casesOfSubject(subjectId) {
      return ok(
        [...cases.values()]
          .filter((c) => c.subject_account_id === subjectId)
          .sort((a, b) => (a.opened_at < b.opened_at ? 1 : a.opened_at > b.opened_at ? -1 : a.case_id < b.case_id ? 1 : -1))
          .map(clone),
      );
    },
    async queue({ statuses, kind, limit }) {
      return ok(
        [...cases.values()]
          .filter((c) => statuses.includes(c.status) && (kind === null || c.kind === kind))
          .sort((a, b) => (a.updated_at < b.updated_at ? -1 : a.updated_at > b.updated_at ? 1 : a.case_id < b.case_id ? -1 : 1))
          .slice(0, limit)
          .map(clone),
      );
    },
    async dueForMaintenance({ at, evidenceBefore, limit }) {
      return ok(
        [...cases.values()]
          .filter(
            (c) =>
              (c.status === "approved" && c.approval_expires_at !== null && c.approval_expires_at <= at) ||
              (c.status === "awaiting_information" && c.information_due_at !== null && c.information_due_at <= at) ||
              (c.evidence !== null && TERMINAL_STATUSES.includes(c.status) && c.updated_at <= evidenceBefore),
          )
          .sort((a, b) => (a.case_id < b.case_id ? -1 : 1))
          .slice(0, limit)
          .map(clone),
      );
    },
    async appendAccess(entry) {
      access.push({ ...clone(entry), id: access.length + 1 });
      return ok(undefined);
    },
    async decisionLog(caseId) {
      return ok(decisions.filter((d) => caseId === null || d.case_id === caseId).map(clone));
    },
    async accessLog({ caseId, subjectId }) {
      return ok(
        access
          .filter((a) => (caseId === null || a.case_id === caseId) && (subjectId === null || a.subject_account_id === subjectId))
          .map(clone),
      );
    },
    async report() {
      const counts = new Map<string, number>();
      for (const c of cases.values()) {
        const key = `${c.kind}|${c.status}`;
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
      return ok(
        [...counts.entries()]
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .map(([key, count]) => {
            const [kind, status] = key.split("|") as [CaseKind, CaseStatus];
            return { kind, status, count };
          }),
      );
    },
  };
}
