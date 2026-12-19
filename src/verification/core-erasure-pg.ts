/**
 * Purpose: PostgreSQL store for Trust's Core-erasure ledger (migrations/0013_core_erasure_ledger.sql).
 * Status: implemented, tested on PostgreSQL (tests/pg/core-erasure.test.ts).
 * Belongs to: verification
 *
 * Each write is one transaction under a row lock (`for update`). `record` re-reads the row and
 * refuses to leave `complete`, so a late or concurrent attempt never downgrades a finished erasure.
 * `claimDue` leases rows (moves next_attempt_at forward) under `for update skip locked`: the lease and
 * the row lock keep two workers off the same row; skip locked only stops one waiting on the other.
 */

import { err, ok, type Result } from "../domain/result.js";
import type { PgClient, PgPool } from "../trust/store/db.js";
import type { CoreErasureEvent, CoreErasureRecord, CoreErasureStore, CoreErasureStoreFailure } from "./core-erasure.js";
import { initialRecord } from "./core-erasure.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FAILED: CoreErasureStoreFailure = { code: "CORE_ERASURE_STORE_FAILED" };
const iso = (v: unknown): string | null => (v === null || v === undefined ? null : (v instanceof Date ? v : new Date(String(v))).toISOString());

const COLUMNS = `account_id::text as account_id, state, attempts, requested_at, updated_at, next_attempt_at, completed_at,
  last_error, link_ended, erased_account_links, erased_review_cases, erased_identity_links, retained`;

function toRecord(r: Record<string, unknown>): CoreErasureRecord {
  return {
    account_id: String(r.account_id),
    state: r.state as CoreErasureRecord["state"],
    attempts: Number(r.attempts),
    requested_at: iso(r.requested_at)!,
    updated_at: iso(r.updated_at)!,
    next_attempt_at: iso(r.next_attempt_at),
    completed_at: iso(r.completed_at),
    last_error: (r.last_error ?? null) as CoreErasureRecord["last_error"],
    link_ended: r.link_ended === true,
    erased_account_links: Number(r.erased_account_links),
    erased_review_cases: Number(r.erased_review_cases),
    erased_identity_links: Number(r.erased_identity_links),
    retained: (r.retained ?? []) as CoreErasureRecord["retained"],
  };
}

async function inTx<T>(pool: PgPool, work: (c: PgClient) => Promise<T>, onError?: (e: unknown) => void): Promise<Result<T, CoreErasureStoreFailure>> {
  let client: PgClient;
  try {
    client = await pool.connect();
  } catch {
    return err(FAILED);
  }
  try {
    await client.query("begin");
    const value = await work(client);
    await client.query("commit");
    client.release();
    return ok(value);
  } catch (error) {
    onError?.(error);
    try {
      await client.query("rollback");
      client.release();
    } catch {
      client.release(true);
    }
    return err(FAILED);
  }
}

async function appendEvent(c: PgClient, e: CoreErasureEvent & { account_id: string }): Promise<void> {
  await c.query(
    `insert into trust_core_erasure_event (account_id, from_state, to_state, attempt, error, retained, at)
     values ($1::uuid, $2, $3, $4, $5, $6, $7::timestamptz)`,
    [e.account_id, e.from_state, e.to_state, e.attempt, e.error, e.retained, e.at],
  );
}

export function createPgCoreErasureStore(pool: PgPool, options: { onError?: (e: unknown) => void } = {}): CoreErasureStore {
  const tx = <T>(work: (c: PgClient) => Promise<T>) => inTx(pool, work, options.onError);
  return {
    get: (accountId) =>
      tx(async (c) => {
        if (!UUID.test(accountId)) return null;
        const { rows } = await c.query<Record<string, unknown>>(`select ${COLUMNS} from trust_core_erasure where account_id = $1::uuid`, [accountId]);
        return rows[0] ? toRecord(rows[0]) : null;
      }),
    open: (accountId, at) =>
      tx(async (c) => {
        const r = initialRecord(accountId, at);
        const inserted = await c.query<Record<string, unknown>>(
          `insert into trust_core_erasure (account_id, state, attempts, requested_at, updated_at, next_attempt_at)
           values ($1::uuid, 'pending', 0, $2::timestamptz, $2::timestamptz, $2::timestamptz)
           on conflict (account_id) do nothing
           returning ${COLUMNS}`,
          [accountId, at],
        );
        if (inserted.rows[0]) {
          await appendEvent(c, { account_id: accountId, from_state: null, to_state: "pending", attempt: 0, error: null, retained: 0, at: r.requested_at });
          return toRecord(inserted.rows[0]);
        }
        const { rows } = await c.query<Record<string, unknown>>(`select ${COLUMNS} from trust_core_erasure where account_id = $1::uuid`, [accountId]);
        return toRecord(rows[0]!);
      }),
    record: (next, from) =>
      tx(async (c) => {
        const { rows } = await c.query<Record<string, unknown>>(`select ${COLUMNS} from trust_core_erasure where account_id = $1::uuid for update`, [next.account_id]);
        const cur = rows[0] ? toRecord(rows[0]) : null;
        if (cur === null) throw new Error("core erasure row missing");
        if (cur.state === "complete") return cur;
        // Attempts only move forward: a slower concurrent attempt keeps the higher count.
        const attempts = Math.max(cur.attempts, next.attempts);
        const updated = await c.query<Record<string, unknown>>(
          `update trust_core_erasure
              set state = $2, attempts = $3, updated_at = $4::timestamptz, next_attempt_at = $5::timestamptz,
                  completed_at = $6::timestamptz, last_error = $7, link_ended = $8, erased_account_links = $9,
                  erased_review_cases = $10, erased_identity_links = $11, retained = $12::jsonb
            where account_id = $1::uuid
            returning ${COLUMNS}`,
          [
            next.account_id,
            next.state,
            attempts,
            next.updated_at,
            next.next_attempt_at,
            next.completed_at,
            next.last_error,
            next.link_ended,
            next.erased_account_links,
            next.erased_review_cases,
            next.erased_identity_links,
            JSON.stringify(next.retained),
          ],
        );
        await appendEvent(c, {
          account_id: next.account_id,
          from_state: from,
          to_state: next.state,
          attempt: attempts,
          error: next.last_error,
          retained: next.retained.length,
          at: next.updated_at,
        });
        return toRecord(updated.rows[0]!);
      }),
    claimDue: (at, limit, leaseMs) =>
      tx(async (c) => {
        const { rows } = await c.query<Record<string, unknown>>(
          `with due as (
             select account_id from trust_core_erasure
              where state <> 'complete' and next_attempt_at <= $1::timestamptz
              order by next_attempt_at
              limit $2
              for update skip locked)
           update trust_core_erasure e
              set next_attempt_at = $1::timestamptz + ($3::text || ' milliseconds')::interval
             from due where e.account_id = due.account_id
           returning e.account_id::text as account_id, e.state, e.attempts, e.requested_at, e.updated_at,
                     $1::timestamptz as next_attempt_at, e.completed_at, e.last_error, e.link_ended,
                     e.erased_account_links, e.erased_review_cases, e.erased_identity_links, e.retained`,
          [at, Math.max(1, Math.min(limit, 500)), String(leaseMs)],
        );
        return rows.map(toRecord);
      }),
    events: (accountId) =>
      tx(async (c) => {
        if (!UUID.test(accountId)) return [];
        const { rows } = await c.query<Record<string, unknown>>(
          `select from_state, to_state, attempt, error, retained, at from trust_core_erasure_event where account_id = $1::uuid order by id`,
          [accountId],
        );
        return rows.map((r) => ({
          from_state: (r.from_state ?? null) as CoreErasureEvent["from_state"],
          to_state: r.to_state as CoreErasureEvent["to_state"],
          attempt: Number(r.attempt),
          error: (r.error ?? null) as CoreErasureEvent["error"],
          retained: Number(r.retained),
          at: iso(r.at)!,
        }));
      }),
  };
}
