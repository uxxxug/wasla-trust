/**
 * الغرض: مخزنُ الناقلِ على PostgreSQL (`trust_outbox` + `trust_outbox_delivery`، هجرةُ `0008`).
 * الحالة: منفَّذ.
 * ينتمي إلى: events
 *
 * - القفلُ: `pg_try_advisory_lock` بالجلسةِ (مفتاحُه `trust:outbox-relay:<current_schema>`، فناقلٌ واحدٌ لكلِّ مخطّط) على اتّصالٍ واحدٍ يحملُه الدورُ كلَّه، ويُفَكُّ في `finally`. لا معاملةَ
 *   مفتوحةً أثناءَ نداءِ Core: كلُّ تسجيلِ محاولةٍ معاملةٌ قصيرةٌ مستقلّة.
 * - رأسُ الكيان: حدثٌ مستحقٌّ لا يسبقُه (بـ`seq`) حدثٌ غيرُ منشورٍ للكيانِ نفسِه — ميّتاً كانَ أو مؤجَّلاً.
 * - التسليمُ يختمُ `trust_outbox.published_at` في معاملةِ التسجيلِ نفسِها (المشغِّلُ يسمحُ بختمِه مرّةً).
 */

import { err, ok } from "../domain/result.js";
import type { PgClient, PgPool } from "../trust/store/db.js";
import type { DeliveryRecord, OutboxRelayStore, PendingEvent, RelaySession, RelayStoreFailure } from "./outbox-relay.js";

const FAILED: RelayStoreFailure = { code: "OUTBOX_STORE_FAILED" };
const LOCK_KEY = "trust:outbox-relay";

function session(c: PgClient): RelaySession {
  return {
    async due(now, limit) {
      const { rows } = await c.query<Record<string, unknown>>(
        `select o.seq, o.event_id, o.event_type, o.entity_id, o.envelope, coalesce(d.attempts, 0) as attempts
           from trust_outbox o
           left join trust_outbox_delivery d on d.event_id = o.event_id
          where o.published_at is null
            and (d.event_id is null or (d.dead_at is null and d.next_attempt_at <= $1::timestamptz))
            and not exists (
              select 1 from trust_outbox p
               where p.entity_id = o.entity_id and p.seq < o.seq and p.published_at is null)
          order by o.seq
          limit $2`,
        [now.toISOString(), limit],
      );
      return rows.map(
        (r): PendingEvent => ({
          seq: Number(r.seq),
          event_id: String(r.event_id),
          event_type: String(r.event_type),
          entity_id: String(r.entity_id),
          envelope: r.envelope,
          attempts: Number(r.attempts),
        }),
      );
    },
    async record(record: DeliveryRecord) {
      await c.query("begin");
      try {
        await c.query(
          `insert into trust_outbox_delivery (event_id, attempts, last_attempt_at, next_attempt_at, last_outcome, last_status, dead_at)
           values ($1::uuid, 1, $2::timestamptz, $3::timestamptz, $4, $5, $6::timestamptz)
           on conflict (event_id) do update set
             attempts = trust_outbox_delivery.attempts + 1,
             last_attempt_at = excluded.last_attempt_at,
             next_attempt_at = excluded.next_attempt_at,
             last_outcome = excluded.last_outcome,
             last_status = excluded.last_status,
             dead_at = excluded.dead_at`,
          [record.event_id, record.at.toISOString(), record.next_attempt_at?.toISOString() ?? null, record.outcome, record.status, record.dead ? record.at.toISOString() : null],
        );
        if (record.outcome === "delivered") {
          await c.query("update trust_outbox set published_at = $2::timestamptz where event_id = $1::uuid and published_at is null", [record.event_id, record.at.toISOString()]);
        }
        await c.query("commit");
      } catch (error) {
        await c.query("rollback").catch(() => undefined);
        throw error;
      }
    },
  };
}

export function createPgOutboxRelayStore(pool: PgPool, options: { onError?: (e: unknown) => void } = {}): OutboxRelayStore {
  return {
    async withRelayLock(work) {
      let c: PgClient;
      try {
        c = await pool.connect();
      } catch (error) {
        options.onError?.(error);
        return err(FAILED);
      }
      let locked = false;
      try {
        const { rows } = await c.query<{ locked: boolean }>("select pg_try_advisory_lock(hashtextextended($1 || ':' || current_schema(), 0)) as locked", [LOCK_KEY]);
        locked = rows[0]?.locked === true;
        if (!locked) {
          c.release();
          return ok({ ran: false as const });
        }
        const value = await work(session(c));
        await c.query("select pg_advisory_unlock(hashtextextended($1 || ':' || current_schema(), 0))", [LOCK_KEY]);
        locked = false;
        c.release();
        return ok({ ran: true as const, value });
      } catch (error) {
        options.onError?.(error);
        // اتّصالٌ قد يحملُ القفلَ أو معاملةً معطوبة: يُتلَفُ ولا يعودُ إلى الحوض (فيسقطُ القفلُ بإغلاقِ الجلسة).
        c.release(true);
        return err(FAILED);
      }
    },
  };
}
