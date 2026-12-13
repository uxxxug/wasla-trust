/**
 * الغرض: مخزنُ الناقلِ على PostgreSQL (`trust_outbox` + `trust_outbox_delivery`، هجرةُ `0008`).
 * الحالة: منفَّذ.
 * ينتمي إلى: events
 *
 * - القفلُ: `pg_try_advisory_lock` بالجلسةِ (مفتاحُه `trust:outbox-relay:<current_schema>`، فناقلٌ واحدٌ لكلِّ مخطّط) على اتّصالٍ واحدٍ يحملُه الدورُ كلَّه، ويُفَكُّ في `finally`. لا معاملةَ
 *   مفتوحةً أثناءَ نداءِ Core: كلُّ تسجيلِ محاولةٍ معاملةٌ قصيرةٌ مستقلّة.
 * - رأسُ الكيان: حدثٌ مستحقٌّ لا يسبقُه (بـ`seq`) حدثٌ غيرُ منشورٍ للكيانِ نفسِه — ميّتاً كانَ أو مؤجَّلاً. والميّتُ مستحقٌّ
 *   فقط إن كانَ له طلبُ إعادةٍ أحدثُ من موتِه (`trust_outbox_requeue`، `0009`)؛ ومحاولاتُه تُعَدُّ من ذلك الطلب.
 * - التسليمُ يختمُ `trust_outbox.published_at` في معاملةِ التسجيلِ نفسِها (المشغِّلُ يسمحُ بختمِه مرّةً).
 */

import { err, ok } from "../domain/result.js";
import type { PgClient, PgPool } from "../trust/store/db.js";
import type { DeliveryRecord, OutboxRelayStore, PendingEvent, RelaySession, RelayStoreFailure } from "./outbox-relay.js";
import { requeueRequestProblem, type OutboxOpsStore, type RequeueRefusal } from "./outbox-ops.js";

const FAILED: RelayStoreFailure = { code: "OUTBOX_STORE_FAILED" };
const LOCK_KEY = "trust:outbox-relay";

function session(c: PgClient): RelaySession {
  return {
    async due(now, limit) {
      const { rows } = await c.query<Record<string, unknown>>(
        `select o.seq, o.event_id, o.event_type, o.entity_id, o.envelope,
                coalesce(d.attempts, 0) - coalesce(rq.attempts_at_requeue, 0) as attempts
           from trust_outbox o
           left join trust_outbox_delivery d on d.event_id = o.event_id
           left join lateral (
             select r.attempts_at_requeue, r.requested_at from trust_outbox_requeue r
              where r.event_id = o.event_id order by r.requested_at desc limit 1) rq on true
          where o.published_at is null
            and (d.event_id is null
                 or (d.dead_at is null and d.next_attempt_at <= $1::timestamptz)
                 or (d.dead_at is not null and rq.requested_at > d.dead_at))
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

// ── التشغيل: الحالةُ وإعادةُ الجدولة (`src/events/outbox-ops.ts`) ─────────────

const iso = (v: unknown): string | null => (v === null || v === undefined ? null : new Date(v as string | Date).toISOString());

/**
 * - الحالة: قراءةٌ واحدةٌ بلا قفل (لا تنتظرُ دوراً جارياً)؛ «الميّتُ» هنا ما لا طلبَ إعادةٍ أحدثَ من موتِه.
 * - إعادةُ الجدولة: إدراجٌ في `trust_outbox_requeue`؛ مشغّلُ `0009` يرفضُ ما ليسَ ميّتاً أو له طلبٌ معلَّق، فيُفحَصُ هنا
 *   أوّلاً لردٍّ واضح، والقاعدةُ هي الحَكَمُ الأخير (سباقان متزامنان: أحدُهما يُرفَض).
 */
export function createPgOutboxOps(pool: PgPool, options: { onError?: (e: unknown) => void } = {}): OutboxOpsStore {
  return {
    async status(now) {
      let c: PgClient | null = null;
      try {
        c = await pool.connect();
        const { rows } = await c.query<Record<string, unknown>>(
          `with x as (
             select o.seq, o.entity_id, o.occurred_at, d.event_id as tried, d.dead_at, d.next_attempt_at, d.last_outcome,
                    (d.dead_at is not null and rq.requested_at > d.dead_at) as requeued,
                    (d.dead_at is not null and (rq.requested_at is null or rq.requested_at <= d.dead_at)) as dead
               from trust_outbox o
               left join trust_outbox_delivery d on d.event_id = o.event_id
               left join lateral (
                 select r.requested_at from trust_outbox_requeue r where r.event_id = o.event_id order by r.requested_at desc limit 1) rq on true
              where o.published_at is null)
           select count(*)::int as pending,
                  count(*) filter (where not exists (select 1 from x p where p.entity_id = x.entity_id and p.seq < x.seq)
                                     and (tried is null or requeued or (dead_at is null and next_attempt_at <= $1::timestamptz)))::int as due,
                  count(*) filter (where tried is not null and dead_at is null)::int as retrying,
                  count(*) filter (where tried is not null and dead_at is null and last_outcome = 'refused')::int as refused,
                  count(*) filter (where dead)::int as dead,
                  count(*) filter (where requeued)::int as requeued,
                  count(*) filter (where exists (select 1 from x p where p.entity_id = x.entity_id and p.seq < x.seq and p.dead))::int as blocked_behind_dead,
                  min(occurred_at) as oldest_pending_at,
                  (select max(last_attempt_at) from trust_outbox_delivery where last_outcome = 'delivered') as last_delivered_at,
                  (select max(last_attempt_at) from trust_outbox_delivery) as last_attempt_at
             from x`,
          [now.toISOString()],
        );
        c.release();
        c = null;
        const r = rows[0]!;
        return ok({
          pending: Number(r.pending),
          due: Number(r.due),
          retrying: Number(r.retrying),
          refused: Number(r.refused),
          dead: Number(r.dead),
          requeued: Number(r.requeued),
          blocked_behind_dead: Number(r.blocked_behind_dead),
          oldest_pending_at: iso(r.oldest_pending_at),
          last_delivered_at: iso(r.last_delivered_at),
          last_attempt_at: iso(r.last_attempt_at),
        });
      } catch (error) {
        c?.release(true);
        options.onError?.(error);
        return err(FAILED);
      }
    },
    async requeue(request) {
      const problem = requeueRequestProblem(request);
      if (problem !== null) return err({ code: "REQUEUE_INVALID", detail: problem });
      let c: PgClient;
      try {
        c = await pool.connect();
      } catch (error) {
        options.onError?.(error);
        return err(FAILED);
      }
      try {
        await c.query("begin");
        const known = await c.query("select 1 from trust_outbox where event_id = $1::uuid", [request.event_id]);
        const { rows } = await c.query<Record<string, unknown>>(
          `select d.attempts, d.dead_at,
                  exists (select 1 from trust_outbox_requeue r where r.event_id = d.event_id and r.requested_at > d.dead_at) as pending
             from trust_outbox_delivery d where d.event_id = $1::uuid for update`,
          [request.event_id],
        );
        const refuse = async (refusal: RequeueRefusal) => {
          await c.query("rollback");
          return err(refusal);
        };
        if (known.rowCount === 0) return await refuse({ code: "REQUEUE_UNKNOWN_EVENT" });
        const d = rows[0];
        if (d === undefined || d.dead_at === null) return await refuse({ code: "REQUEUE_NOT_DEAD" });
        if (d.pending === true) return await refuse({ code: "REQUEUE_ALREADY_PENDING" });
        if (request.at.getTime() <= new Date(d.dead_at as Date).getTime()) return await refuse({ code: "REQUEUE_INVALID", detail: "requested_at must follow dead_at" });
        const inserted = await c.query<Record<string, unknown>>(
          `insert into trust_outbox_requeue (event_id, requested_at, actor, reason, attempts_at_requeue, dead_at_requeue)
           values ($1::uuid, $2::timestamptz, $3, $4, $5, $6::timestamptz)
           returning event_id, requested_at, actor, reason, attempts_at_requeue, dead_at_requeue`,
          [request.event_id, request.at.toISOString(), request.actor.trim(), request.reason.trim(), Number(d.attempts), (d.dead_at as Date).toISOString()],
        );
        await c.query("commit");
        const r = inserted.rows[0]!;
        return ok({
          event_id: String(r.event_id),
          requested_at: iso(r.requested_at)!,
          actor: String(r.actor),
          reason: String(r.reason),
          attempts_at_requeue: Number(r.attempts_at_requeue),
          dead_at_requeue: iso(r.dead_at_requeue)!,
        });
      } catch (error) {
        await c.query("rollback").catch(() => undefined);
        options.onError?.(error);
        return err(FAILED);
      } finally {
        c.release();
      }
    },
  };
}
