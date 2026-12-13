/**
 * الغرض: تشغيلُ ناقلِ الصادرِ بعدَ أن صارَ يعمل: **العاملُ المستمرّ** (حلقةٌ بفاصلٍ وتراجعٍ وإيقافٍ لطيف)، و**سطحُ الحالة**
 *   (ما ينتظرُ وما يُعادُ وما ماتَ وما يحجبُه الميّت، وأقدمُ المنتظِر، وآخرُ تسليمٍ وآخرُ محاولة، والحكمُ ok/degraded/failing)،
 *   و**إعادةُ جدولةِ الميّت** بطلبِ مشغّلٍ مسمّى وسببٍ مكتوبٍ في سجلٍّ إلحاقيّ (`trust_outbox_requeue`، هجرةُ `0009`).
 * الحالة: منفَّذٌ على الذاكرةِ وPostgreSQL (`outbox-relay-pg.ts`)؛ الأوامرُ في `src/ops/outbox-*.ts`. لم يُنشَر.
 * ينتمي إلى: events
 *
 * ## القرارات
 *
 * - **لا تخطّي.** المخرجُ الوحيدُ من الموت إعادةُ المحاولة؛ «قبولُ الثقب» (نشرُ ما بعدَ الميّت) قرارُ مالكٍ لم يُتَّخذ.
 * - **الإعادةُ لا تمحو التاريخ.** `attempts` لا يُصفَّر؛ ميزانيّةُ المحاولاتِ الجديدةِ تُعَدُّ من `attempts_at_requeue`.
 * - **الحكم:** `failing` إن وُجِدَ ميّتٌ غيرُ مُعاد، أو حدثٌ آخرُ ردٍّ عليه `401/403` (الاعتمادُ مرفوض)؛ `degraded` إن
 *   وُجِدَ ما يُعادُ أو كانَ أقدمُ منتظِرٍ أقدمَ من `staleAfterMs` (افتراضيُّه 15 دقيقة)؛ وإلّا `ok`.
 * - **العامل:** دورٌ فدورٌ تحتَ القفلِ نفسِه (`runOnce`)؛ بلا انتظارٍ إن امتلأَ الدور (`maxEventsPerRun`)؛ وعندَ تعذّرِ
 *   القاعدةِ أو توقّفِ الدورِ برفضِ الاعتمادِ يتضاعفُ الانتظارُ حتّى `maxBackoffMs` كي لا يُغرَقَ Core أو القاعدة.
 *   `signal` يوقفُه بينَ الأدوار، ولا يقطعُ دوراً جارياً (فلا تُتركُ محاولةٌ نصفَ مسجَّلة).
 */

import { err, ok, type Result } from "../domain/result.js";
import {
  isRequeued,
  latestRequeue,
  RELAY_LIMITS,
  type createMemoryOutboxRelayStore,
  type RelayRunSummary,
  type RelayStoreFailure,
} from "./outbox-relay.js";

// ── الحالة ───────────────────────────────────────────────────────────────────

export interface OutboxStatus {
  /** كلُّ حدثٍ غيرِ منشور. */
  readonly pending: number;
  /** رؤوسُ الكياناتِ المستحقّةُ الآن (ما يرسلُه الدورُ التالي). */
  readonly due: number;
  /** غيرُ منشورٍ جُرِّبَ وينتظرُ محاولةً أخرى (`retry` أو `refused`). */
  readonly retrying: number;
  /** منها ما آخرُ ردٍّ عليه `401/403`. */
  readonly refused: number;
  /** ميّتٌ بلا طلبِ إعادةٍ معلَّق. */
  readonly dead: number;
  /** ميّتٌ له طلبُ إعادةٍ معلَّق (مستحقٌّ). */
  readonly requeued: number;
  /** غيرُ منشورٍ يسبقُه في كيانِه حدثٌ ميّت (غيرُ مُعاد). */
  readonly blocked_behind_dead: number;
  /** أقدمُ `occurred_at` بينَ غيرِ المنشور. */
  readonly oldest_pending_at: string | null;
  readonly last_delivered_at: string | null;
  readonly last_attempt_at: string | null;
}

export type OutboxHealthLevel = "ok" | "degraded" | "failing";

export interface OutboxHealth {
  readonly health: OutboxHealthLevel;
  readonly reasons: readonly string[];
  readonly oldest_pending_age_ms: number | null;
}

export const DEFAULT_STALE_AFTER_MS = 15 * 60 * 1000;

export function evaluateOutboxHealth(status: OutboxStatus, now: Date, staleAfterMs: number = DEFAULT_STALE_AFTER_MS): OutboxHealth {
  const reasons: string[] = [];
  let health: OutboxHealthLevel = "ok";
  const age = status.oldest_pending_at === null ? null : Math.max(0, now.getTime() - Date.parse(status.oldest_pending_at));
  if (status.dead > 0) reasons.push(`dead_events:${status.dead}`);
  if (status.refused > 0) reasons.push(`credential_refused:${status.refused}`);
  if (reasons.length > 0) health = "failing";
  const soft: string[] = [];
  if (status.retrying - status.refused > 0) soft.push(`retrying:${status.retrying - status.refused}`);
  if (age !== null && age > staleAfterMs) soft.push(`oldest_pending_age_ms:${age}`);
  if (soft.length > 0 && health === "ok") health = "degraded";
  return { health, reasons: [...reasons, ...soft], oldest_pending_age_ms: age };
}

// ── إعادةُ الجدولة ───────────────────────────────────────────────────────────

export interface RequeueRequest {
  readonly event_id: string;
  readonly actor: string;
  readonly reason: string;
  readonly at: Date;
}

export interface RequeueRecord {
  readonly event_id: string;
  readonly requested_at: string;
  readonly actor: string;
  readonly reason: string;
  readonly attempts_at_requeue: number;
  readonly dead_at_requeue: string;
}

export type RequeueRefusal =
  | { readonly code: "REQUEUE_INVALID"; readonly detail: string }
  | { readonly code: "REQUEUE_UNKNOWN_EVENT" }
  | { readonly code: "REQUEUE_NOT_DEAD" }
  | { readonly code: "REQUEUE_ALREADY_PENDING" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** فحصُ الطلبِ قبلَ القاعدة (والقاعدةُ تفحصُه ثانيةً). */
export function requeueRequestProblem(r: RequeueRequest): string | null {
  if (!UUID.test(r.event_id)) return "event_id must be a lowercase UUID";
  const actor = r.actor.trim();
  if (actor.length < 1 || actor.length > 200) return "actor must be 1-200 characters";
  const reason = r.reason.trim();
  if (reason.length < 8 || reason.length > 2000) return "reason must be 8-2000 characters";
  return null;
}

export interface OutboxOpsStore {
  status(now: Date): Promise<Result<OutboxStatus, RelayStoreFailure>>;
  requeue(request: RequeueRequest): Promise<Result<RequeueRecord, RequeueRefusal | RelayStoreFailure>>;
}

/** عمليّاتُ التشغيلِ على مخزنِ الذاكرة — مرآةُ PostgreSQL للاختبار. */
export function memoryOutboxOps(store: ReturnType<typeof createMemoryOutboxRelayStore>): OutboxOpsStore {
  return {
    async status(now) {
      const sorted = [...store.rows].sort((a, b) => a.seq - b.seq);
      let pending = 0, due = 0, retrying = 0, refused = 0, dead = 0, requeued = 0, blocked = 0;
      let oldest: string | null = null;
      const head = new Set<string>();
      const deadEntity = new Set<string>();
      for (const r of sorted) {
        if (r.published_at !== null) continue;
        pending += 1;
        const occurred = (r.envelope as { occurred_at?: unknown } | null)?.occurred_at;
        if (typeof occurred === "string" && (oldest === null || Date.parse(occurred) < Date.parse(oldest))) oldest = occurred;
        const d = store.deliveries.get(r.event_id);
        const rq = latestRequeue(store.requeues, r.event_id);
        const isDead = d?.dead_at != null && !isRequeued(d, rq);
        if (deadEntity.has(r.entity_id)) blocked += 1;
        if (isDead) {
          dead += 1;
          deadEntity.add(r.entity_id);
        } else if (isRequeued(d, rq)) requeued += 1;
        else if (d !== undefined) {
          retrying += 1;
          if (d.last_outcome === "refused") refused += 1;
        }
        if (!head.has(r.entity_id)) {
          head.add(r.entity_id);
          if (d === undefined || isRequeued(d, rq) || (d.dead_at === null && d.next_attempt_at !== null && Date.parse(d.next_attempt_at) <= now.getTime())) due += 1;
        }
      }
      let lastDelivered: string | null = null;
      let lastAttempt: string | null = null;
      for (const d of store.deliveries.values()) {
        if (lastAttempt === null || Date.parse(d.last_attempt_at) > Date.parse(lastAttempt)) lastAttempt = d.last_attempt_at;
        if (d.last_outcome === "delivered" && (lastDelivered === null || Date.parse(d.last_attempt_at) > Date.parse(lastDelivered))) lastDelivered = d.last_attempt_at;
      }
      return ok({
        pending, due, retrying, refused, dead, requeued,
        blocked_behind_dead: blocked,
        oldest_pending_at: oldest === null ? null : new Date(oldest).toISOString(),
        last_delivered_at: lastDelivered,
        last_attempt_at: lastAttempt,
      });
    },
    async requeue(request) {
      const problem = requeueRequestProblem(request);
      if (problem !== null) return err({ code: "REQUEUE_INVALID", detail: problem });
      const d = store.deliveries.get(request.event_id);
      if (d === undefined) return err({ code: store.rows.some((r) => r.event_id === request.event_id) ? "REQUEUE_NOT_DEAD" : "REQUEUE_UNKNOWN_EVENT" });
      if (d.dead_at === null) return err({ code: "REQUEUE_NOT_DEAD" });
      if (isRequeued(d, latestRequeue(store.requeues, request.event_id))) return err({ code: "REQUEUE_ALREADY_PENDING" });
      if (request.at.getTime() <= Date.parse(d.dead_at)) return err({ code: "REQUEUE_INVALID", detail: "requested_at must follow dead_at" });
      const record: RequeueRecord = {
        event_id: request.event_id,
        requested_at: request.at.toISOString(),
        actor: request.actor.trim(),
        reason: request.reason.trim(),
        attempts_at_requeue: d.attempts,
        dead_at_requeue: d.dead_at,
      };
      store.requeues.push(record);
      return ok(record);
    },
  };
}

// ── العاملُ المستمرّ ─────────────────────────────────────────────────────────

export interface WorkerOptions {
  readonly runOnce: () => Promise<Result<RelayRunSummary, RelayStoreFailure>>;
  /** الفاصلُ بينَ الأدوارِ في الحالِ العاديّ. */
  readonly intervalMs: number;
  /** سقفُ الانتظارِ بعدَ إخفاقاتٍ متتالية. */
  readonly maxBackoffMs?: number;
  /** دورٌ عالجَ هذا العددَ (أو أكثر) يُتبَعُ بدورٍ فوريّ. */
  readonly maxEventsPerRun?: number;
  readonly signal: AbortSignal;
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly now?: () => Date;
  readonly onRun?: (tick: WorkerTick) => void;
}

export interface WorkerTick {
  readonly at: string;
  readonly result: Result<RelayRunSummary, RelayStoreFailure>;
  readonly consecutive_failures: number;
  readonly next_wait_ms: number;
}

export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted || ms <= 0) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

export function processedCount(s: RelayRunSummary): number {
  return s.delivered + s.retried + s.refused + s.rejected;
}

/** يدورُ حتّى `signal`؛ يعيدُ عددَ الأدوار. */
export async function runRelayWorker(options: WorkerOptions): Promise<{ readonly runs: number }> {
  const sleep = options.sleep ?? abortableSleep;
  const now = options.now ?? (() => new Date());
  const maxBackoff = options.maxBackoffMs ?? 5 * 60 * 1000;
  const fullRun = options.maxEventsPerRun ?? RELAY_LIMITS.maxEventsPerRun;
  let failures = 0;
  let runs = 0;
  while (!options.signal.aborted) {
    const result = await options.runOnce();
    runs += 1;
    let wait: number;
    if (!result.ok || result.value.halted) {
      failures += 1;
      wait = Math.min(options.intervalMs * 2 ** failures, maxBackoff);
    } else {
      failures = 0;
      wait = result.value.status === "ran" && processedCount(result.value) >= fullRun ? 0 : options.intervalMs;
    }
    options.onRun?.({ at: now().toISOString(), result, consecutive_failures: failures, next_wait_ms: wait });
    if (options.signal.aborted) break;
    await sleep(wait, options.signal);
  }
  return { runs };
}
