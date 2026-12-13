/**
 * الغرض: مخزنُ التحقّقِ على PostgreSQL (TR-9) — الحكمُ نفسُه الذي يحكمُ به مخزنُ الذاكرة، والقاعدةُ
 *   تُنفِذُ فوقَه الانتقالاتِ والإلحاقيّةَ بمشغّلاتِ `migrations/0006_verification.sql`.
 * الحالة: منفَّذ.
 * ينتمي إلى: verification
 *
 * كلُّ نداءٍ معاملةٌ واحدة. الكتابةُ على قضيّةٍ: `select … for update` ثمَّ مقارنةُ `(status, version)`
 * ثمَّ `update`، فخاسرُ السباقِ يرى الحالةَ الجديدةَ ويعودُ `stale`. سجلُّ القراراتِ يُسلسَلُ بقفلٍ استشاريٍّ
 * واحد (`trust:verification:chain`) يقرأُ آخرَ تجزئةٍ ويُدرِجُ التالية — فلا مدخلانِ بالسابقِ نفسِه
 * (والفهرسُ الفريدُ على `prev_hash` يرفضُه لو حدث).
 */

import { err, ok, type Result } from "../domain/result.js";
import type { PgClient, PgPool } from "../trust/store/db.js";
import {
  GENESIS_HASH,
  entryHash,
  type AccessEntry,
  type CaseKind,
  type CaseStatus,
  type DecisionEntry,
  type DecisionEntryInput,
  type VerificationCase,
} from "./model.js";
import type { OutboxEventInput, VerificationStore, VerificationStoreFailure } from "./store.js";

const FAILED: VerificationStoreFailure = { code: "VERIFICATION_STORE_FAILED" };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const COLUMNS = [
  "case_id",
  "subject_account_id",
  "kind",
  "status",
  "version",
  "evidence",
  "provider",
  "provider_ref",
  "provider_result",
  "assigned_reviewer_id",
  "information_reason",
  "information_due_at",
  "decision_reason",
  "decided_by",
  "decided_at",
  "approval_expires_at",
  "revoked_reason",
  "revoked_by",
  "revoked_at",
  "evidence_purged_at",
  "erased_at",
  "opened_at",
  "updated_at",
] as const;

const TIME_COLUMNS = new Set([
  "information_due_at",
  "decided_at",
  "approval_expires_at",
  "revoked_at",
  "evidence_purged_at",
  "erased_at",
  "opened_at",
  "updated_at",
]);

const SELECT = COLUMNS.map((c) => (c.endsWith("_id") ? `${c}::text as ${c}` : c)).join(", ");

function iso(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  return (v instanceof Date ? v : new Date(String(v))).toISOString();
}

function rowToCase(r: Record<string, unknown>): VerificationCase {
  const out: Record<string, unknown> = {};
  for (const c of COLUMNS) out[c] = TIME_COLUMNS.has(c) ? iso(r[c]) : (r[c] ?? null);
  out.version = Number(r.version);
  return out as unknown as VerificationCase;
}

function params(row: VerificationCase): unknown[] {
  return COLUMNS.map((c) => {
    const v = (row as unknown as Record<string, unknown>)[c];
    if (c === "evidence") return v === null ? null : JSON.stringify(v);
    return v;
  });
}

function rowToDecision(r: Record<string, unknown>): DecisionEntry {
  return {
    seq: Number(r.seq),
    case_id: String(r.case_id),
    subject_account_id: String(r.subject_account_id),
    actor_account_id: r.actor_account_id === null ? null : String(r.actor_account_id),
    actor_kind: r.actor_kind as DecisionEntry["actor_kind"],
    action: r.action as DecisionEntry["action"],
    from_status: (r.from_status ?? null) as CaseStatus | null,
    to_status: r.to_status as CaseStatus,
    reason_code: (r.reason_code ?? null) as string | null,
    at: iso(r.at)!,
    prev_hash: String(r.prev_hash),
    entry_hash: String(r.entry_hash),
  };
}

export interface PgVerificationStoreOptions {
  /**
   * TR-10: يكتبُ أحداثَ الصادرِ في المعاملةِ نفسِها. غيابُه مع وجودِ أحداثٍ عطلٌ — لا حدثَ يُفقَدُ بصمت.
   */
  readonly writeOutbox?: (c: PgClient, events: readonly OutboxEventInput[]) => Promise<void>;
  /** يُبلَّغُ بالعطلِ (الرمزُ والرسالةُ فقط — بلا معاملات) قبلَ إعادةِ `VERIFICATION_STORE_FAILED`. */
  readonly onError?: (error: unknown) => void;
}

export function createPgVerificationStore(pool: PgPool, options: PgVerificationStoreOptions = {}): VerificationStore {
  async function tx<T>(mode: "read" | "write", work: (c: PgClient) => Promise<T>): Promise<Result<T, VerificationStoreFailure>> {
    let client: PgClient;
    try {
      client = await pool.connect();
    } catch {
      return err(FAILED);
    }
    try {
      await client.query(mode === "read" ? "begin isolation level repeatable read read only" : "begin");
      const value = await work(client);
      await client.query("commit");
      client.release();
      return ok(value);
    } catch (error) {
      options.onError?.(error);
      try {
        await client.query("rollback");
        client.release();
      } catch {
        client.release(true);
      }
      return err(FAILED);
    }
  }

  async function append(c: PgClient, log: DecisionEntryInput): Promise<void> {
    await c.query("select pg_advisory_xact_lock(hashtextextended('trust:verification:chain', 0))");
    const { rows } = await c.query<{ seq: string; entry_hash: string }>(
      "select seq::text as seq, entry_hash from trust_verification_decision order by trust_verification_decision.seq desc limit 1",
    );
    const prev = rows[0]?.entry_hash ?? GENESIS_HASH;
    const seq = rows[0] ? Number(rows[0].seq) + 1 : 1;
    await c.query(
      `insert into trust_verification_decision
         (seq, case_id, subject_account_id, actor_account_id, actor_kind, action, from_status, to_status, reason_code, at, prev_hash, entry_hash)
       values ($1, $2::uuid, $3::uuid, $4::uuid, $5, $6, $7, $8, $9, $10::timestamptz, $11, $12)`,
      [
        seq,
        log.case_id,
        log.subject_account_id,
        log.actor_account_id,
        log.actor_kind,
        log.action,
        log.from_status,
        log.to_status,
        log.reason_code,
        log.at,
        prev,
        entryHash(prev, log),
      ],
    );
  }

  const placeholders = COLUMNS.map((c, i) => {
    const n = `$${i + 1}`;
    if (c === "evidence") return `${n}::jsonb`;
    if (c.endsWith("_id")) return `${n}::uuid`;
    if (TIME_COLUMNS.has(c)) return `${n}::timestamptz`;
    return n;
  });

  return {
    insertCase: ({ row, log }) =>
      tx("write", async (c) => {
        await c.query("savepoint insert_case");
        try {
          await c.query(
            `insert into trust_verification_case (${COLUMNS.join(", ")}) values (${placeholders.join(", ")})`,
            params(row),
          );
        } catch (error) {
          if ((error as { code?: string }).code === "23505") {
            await c.query("rollback to savepoint insert_case");
            return "live_case_exists" as const;
          }
          throw error;
        }
        await append(c, log);
        return "inserted" as const;
      }),

    transition: ({ expect, next, log, events }) =>
      tx("write", async (c) => {
        // قفلُ الصاحبِ أوّلاً ثمَّ الصفّ ثمَّ السلسلة — الترتيبُ نفسُه في كلِّ انتقال، فلا جمود.
        await c.query("select pg_advisory_xact_lock(hashtextextended('trust:verification:subject:' || $1, 0))", [
          next.subject_account_id,
        ]);
        const { rows } = await c.query<{ status: string; version: number }>(
          "select status, version from trust_verification_case where case_id = $1::uuid for update",
          [next.case_id],
        );
        const current = rows[0];
        if (current === undefined) return "not_found" as const;
        if (current.status !== expect.status || Number(current.version) !== expect.version) return "stale" as const;
        let outbox: readonly OutboxEventInput[] = [];
        if (events !== undefined) {
          const before = await c.query(
            `select ${SELECT} from trust_verification_case where subject_account_id = $1::uuid order by opened_at desc, case_id desc`,
            [next.subject_account_id],
          );
          outbox = events(before.rows.map(rowToCase));
        }
        const sets = COLUMNS.filter((col) => col !== "case_id").map((col) => `${col} = ${placeholders[COLUMNS.indexOf(col)]}`);
        await c.query(`update trust_verification_case set ${sets.join(", ")} where case_id = $1::uuid`, params(next));
        await append(c, log);
        if (outbox.length > 0) {
          if (options.writeOutbox === undefined) throw new Error("outbox writer not configured");
          await options.writeOutbox(c, outbox);
        }
        return "written" as const;
      }),

    getCase: (caseId) =>
      tx("read", async (c) => {
        if (!UUID.test(caseId)) return null;
        const { rows } = await c.query(`select ${SELECT} from trust_verification_case where case_id = $1::uuid`, [caseId]);
        return rows[0] ? rowToCase(rows[0]) : null;
      }),

    casesOfSubject: (subjectId) =>
      tx("read", async (c) => {
        const { rows } = await c.query(
          `select ${SELECT} from trust_verification_case where subject_account_id = $1::uuid order by opened_at desc, case_id desc`,
          [subjectId],
        );
        return rows.map(rowToCase);
      }),

    queue: ({ statuses, kind, limit }) =>
      tx("read", async (c) => {
        const { rows } = await c.query(
          `select ${SELECT} from trust_verification_case
            where status = any($1::text[]) and ($2::text is null or kind = $2)
            order by updated_at asc, case_id asc limit $3`,
          [statuses, kind, limit],
        );
        return rows.map(rowToCase);
      }),

    dueForMaintenance: ({ at, evidenceBefore, limit }) =>
      tx("read", async (c) => {
        const { rows } = await c.query(
          `select ${SELECT} from trust_verification_case
            where (status = 'approved' and approval_expires_at <= $1::timestamptz)
               or (status = 'awaiting_information' and information_due_at <= $1::timestamptz)
               or (evidence is not null and status in ('rejected', 'withdrawn', 'expired', 'revoked')
                   and updated_at <= $2::timestamptz)
            order by case_id asc limit $3`,
          [at, evidenceBefore, limit],
        );
        return rows.map(rowToCase);
      }),

    appendAccess: (entry) =>
      tx("write", async (c) => {
        await c.query(
          `insert into trust_verification_access (case_id, subject_account_id, actor_account_id, purpose, fields, at)
           values ($1::uuid, $2::uuid, $3::uuid, $4, $5::text[], $6::timestamptz)`,
          [entry.case_id, entry.subject_account_id, entry.actor_account_id, entry.purpose, entry.fields, entry.at],
        );
      }),

    decisionLog: (caseId) =>
      tx("read", async (c) => {
        const { rows } = await c.query(
          `select seq::text as seq, case_id::text as case_id, subject_account_id::text as subject_account_id,
                  actor_account_id::text as actor_account_id, actor_kind, action, from_status, to_status, reason_code,
                  at, prev_hash, entry_hash
             from trust_verification_decision where ($1::uuid is null or case_id = $1::uuid) order by trust_verification_decision.seq asc`,
          [caseId],
        );
        return rows.map(rowToDecision);
      }),

    accessLog: ({ caseId, subjectId }) =>
      tx("read", async (c) => {
        const { rows } = await c.query<Record<string, unknown>>(
          `select id::text as id, case_id::text as case_id, subject_account_id::text as subject_account_id,
                  actor_account_id::text as actor_account_id, purpose, fields, at
             from trust_verification_access
            where ($1::uuid is null or case_id = $1::uuid) and ($2::uuid is null or subject_account_id = $2::uuid)
            order by trust_verification_access.id asc`,
          [caseId, subjectId],
        );
        return rows.map(
          (r): AccessEntry => ({
            id: Number(r.id),
            case_id: String(r.case_id),
            subject_account_id: String(r.subject_account_id),
            actor_account_id: String(r.actor_account_id),
            purpose: r.purpose as AccessEntry["purpose"],
            fields: r.fields as string[],
            at: iso(r.at)!,
          }),
        );
      }),

    report: () =>
      tx("read", async (c) => {
        const { rows } = await c.query<{ kind: string; status: string; count: string }>(
          `select kind, status, count(*)::text as count from trust_verification_case
            group by kind, status order by kind || '|' || status collate "C"`,
        );
        return rows.map((r) => ({ kind: r.kind as CaseKind, status: r.status as CaseStatus, count: Number(r.count) }));
      }),
  };
}
