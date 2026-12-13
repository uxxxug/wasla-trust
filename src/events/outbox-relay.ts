/**
 * الغرض: ناقلُ صادرِ Trust — يسلّمُ ما في `trust_outbox` إلى Core عبرَ `POST /v1/events` (العقدُ المقصود: Core يسجّلُ
 *   الغلافَ ويردُّ `202 {event_id, accepted, first_delivery}`؛ إعادةُ التسليمِ بالمعرّفِ نفسِه آمنةٌ وتردُّ
 *   `first_delivery: false`). Trust لا يقرّرُ شيئاً هنا: الحدثُ بيانٌ لا صلاحيّة (`grants_permissions: false`).
 * الحالة: منفَّذٌ **ومغلقٌ افتراضيّاً** (Fail-Closed): لا يعملُ إلّا بـ`TRUST_OUTBOX_RELAY=on`، ويرفضُ الإقلاعَ ما دامَ
 *   Core المثبَّتُ (`contracts/core-pin.json`) لا يقبلُ المنتِجَ `wasla-trust` ولا البادئةَ `trust.` — وكانَ حالَ
 *   `e86dcbf`؛ ومنذ `0453cb3` (CORE #128) يقبلُهما، فالإعدادُ وحدَه (`on` + URL + رمز) يفتحُه. يُغلَقُ بتثبيتٍ لا يقبلُ لا بمتغيّرِ بيئة.
 * ينتمي إلى: events
 *
 * ## القرارات
 *
 * - **الترتيبُ لكلِّ كيان.** أحداثُ الحسابِ الواحدِ سلسلة، فلا يُرسَلُ حدثٌ ما دامَ قبلَه (بـ`seq`) حدثٌ للكيانِ نفسِه
 *   لم يُسلَّم — بما فيه الحدثُ الميّت: لا تخطّيَ صامتاً لحلقة. الكياناتُ الأخرى لا تتأثّر.
 * - **التصنيف** (ردُّ Core):
 *   `202` بجسمٍ مطابقٍ ⇒ `delivered` ويُختَمُ `published_at` · `202` بجسمٍ مخالف ⇒ `retry` (خرقُ عقدٍ لا يُعَدُّ تسليماً)
 *   · `400` ⇒ `rejected` نهائيّ (غلافٌ لا يقبلُه Core أو لا مستهلِك) · `401`/`403` ⇒ `refused`: يُعادُ لاحقاً **ويتوقّفُ
 *   الدورُ كلُّه** كي لا يُغرقَ Core باعتمادٍ مرفوض · `429`/`5xx`/انقطاع/مهلة/أيُّ حالةٍ أخرى ⇒ `retry`.
 * - **قبلَ الإرسال** يُفحَصُ الغلافُ محلّيّاً بعقدِه (`trust.verification.changed` v1)؛ نوعٌ مجهولٌ أو غلافٌ مخالفٌ
 *   ⇒ `rejected` بلا إرسال.
 * - **التراجع** أُسّيٌّ: `30s · 2^(n-1)` بحدٍّ أعلى ساعة؛ بعدَ `maxAttempts` محاولةً غيرَ ناجحةٍ يموتُ الحدث.
 * - **عاملٌ واحد**: كلُّ دورٍ تحتَ قفلٍ حصريّ (`pg_try_advisory_lock` على PostgreSQL)؛ دورٌ متزامنٌ آخرُ يعودُ `busy`.
 *   ولو سُلِّمَ حدثٌ مرّتين فـCore يُزيلُ التكرارَ بـ`event_id`.
 * - لا يُخزَّنُ جسمُ ردِّ Core ولا الرمز: النتيجةُ وحالةُ HTTP فقط.
 */

import { err, ok, type Result } from "../domain/result.js";
import { TRUST_VERIFICATION_CHANGED, verificationChangedViolation } from "./trust-verification.js";

/**
 * هل يقبلُ Core المثبَّتُ أحداثَ `trust.*` من المنتِجِ `wasla-trust`؟ مرآةٌ لـ`contracts/core-pin.json`
 * (`capabilities.trust_event_ingress`)، واختبارُ `tests/core-pin.test.ts` يشترطُ تطابقَهما. يتغيّرُ مع تحديثِ التثبيتِ وحدَه.
 */
export const CORE_PIN_TRUST_EVENT_INGRESS = true;

export interface RelayLimits {
  readonly baseBackoffMs: number;
  readonly maxBackoffMs: number;
  readonly maxAttempts: number;
  readonly batchSize: number;
  readonly maxEventsPerRun: number;
  readonly requestTimeoutMs: number;
}

export const RELAY_LIMITS: RelayLimits = Object.freeze({
  baseBackoffMs: 30_000,
  maxBackoffMs: 60 * 60 * 1000,
  maxAttempts: 25,
  batchSize: 50,
  maxEventsPerRun: 500,
  requestTimeoutMs: 10_000,
});

export interface PendingEvent {
  readonly seq: number;
  readonly event_id: string;
  readonly event_type: string;
  readonly entity_id: string;
  readonly envelope: unknown;
  /** محاولاتٌ سابقةٌ **منذ آخرِ إعادةِ جدولة** (`trust_outbox_requeue`، هجرةُ `0009`) — ميزانيّةُ `maxAttempts` تُحسَبُ منها. */
  readonly attempts: number;
}

export type DeliveryOutcome =
  | { readonly kind: "delivered"; readonly status: number; readonly first_delivery: boolean }
  | { readonly kind: "retry"; readonly status: number | null; readonly reason: RetryReason }
  | { readonly kind: "refused"; readonly status: number }
  | { readonly kind: "rejected"; readonly status: number | null; readonly reason: RejectReason };

export type RetryReason = "unavailable" | "rate_limited" | "server_error" | "contract_violation" | "unexpected_status";
export type RejectReason = "core_rejected" | "unknown_event_type" | "invalid_envelope";

export interface DeliveryRecord {
  readonly event_id: string;
  readonly at: Date;
  readonly outcome: "delivered" | "retry" | "refused" | "rejected";
  readonly status: number | null;
  readonly next_attempt_at: Date | null;
  readonly dead: boolean;
}

export interface RelayStoreFailure {
  readonly code: "OUTBOX_STORE_FAILED";
}

/** ما يراه الدورُ تحتَ القفل. */
export interface RelaySession {
  /** رأسُ كلِّ كيانٍ المستحقُّ الآن، بترتيبِ `seq`. */
  due(now: Date, limit: number): Promise<readonly PendingEvent[]>;
  /** يسجّلُ المحاولة؛ `delivered` يختمُ `published_at` في المعاملةِ نفسِها. */
  record(record: DeliveryRecord): Promise<void>;
}

export interface OutboxRelayStore {
  /** يشغّلُ `work` تحتَ القفلِ الحصريّ؛ `{ran:false}` إن كانَ دورٌ آخرُ يحملُه. */
  withRelayLock<T>(work: (session: RelaySession) => Promise<T>): Promise<Result<{ readonly ran: true; readonly value: T } | { readonly ran: false }, RelayStoreFailure>>;
}

// ── عميلُ Core ───────────────────────────────────────────────────────────────

export interface CoreEventsClient {
  submit(envelope: Readonly<Record<string, unknown>>): Promise<DeliveryOutcome>;
}

export function createCoreEventsClient(options: {
  readonly baseUrl: string;
  readonly serviceToken: string;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
}): CoreEventsClient {
  const doFetch = options.fetch ?? fetch;
  const url = new URL("/v1/events", options.baseUrl).toString();
  const timeoutMs = options.timeoutMs ?? RELAY_LIMITS.requestTimeoutMs;
  return {
    async submit(envelope) {
      let response: Response;
      try {
        response = await doFetch(url, {
          method: "POST",
          headers: {
            authorization: `Bearer ${options.serviceToken}`,
            "content-type": "application/json",
            accept: "application/json",
            "x-correlation-id": String(envelope.correlation_id),
          },
          body: JSON.stringify(envelope),
          redirect: "error",
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch {
        return { kind: "retry", status: null, reason: "unavailable" };
      }
      let json: unknown = null;
      try {
        json = await response.json();
      } catch {
        json = null;
      }
      return classify(response.status, json, String(envelope.event_id));
    },
  };
}

/** تصنيفُ ردِّ `POST /v1/events` (انظر القرارات). مُصدَّرٌ للاختبار. */
export function classify(status: number, body: unknown, eventId: string): DeliveryOutcome {
  if (status === 202) {
    const b = body as Record<string, unknown> | null;
    if (b !== null && typeof b === "object" && !Array.isArray(b) && b.event_id === eventId && b.accepted === true && typeof b.first_delivery === "boolean") {
      return { kind: "delivered", status, first_delivery: b.first_delivery };
    }
    return { kind: "retry", status, reason: "contract_violation" };
  }
  if (status === 400) return { kind: "rejected", status, reason: "core_rejected" };
  if (status === 401 || status === 403) return { kind: "refused", status };
  if (status === 429) return { kind: "retry", status, reason: "rate_limited" };
  if (status >= 500 && status <= 599) return { kind: "retry", status, reason: "server_error" };
  return { kind: "retry", status, reason: "unexpected_status" };
}

/** التحقّقُ المحلّيُّ قبلَ الإرسال: `null` حينَ يصلح. */
export function localEnvelopeProblem(event: PendingEvent): RejectReason | null {
  if (event.event_type !== TRUST_VERIFICATION_CHANGED) return "unknown_event_type";
  const envelope = event.envelope as Record<string, unknown> | null;
  if (verificationChangedViolation(envelope) !== null) return "invalid_envelope";
  if (envelope!.event_id !== event.event_id || envelope!.entity_id !== event.entity_id) return "invalid_envelope";
  return null;
}

/** `limits` تُحترَم (حتّى `0009` كانت تُهمَلُ وتُستعمَلُ `RELAY_LIMITS` دائماً، فكانَ `baseBackoffMs`/`maxBackoffMs` إعداداً ميّتاً). */
export function backoffMs(attempts: number, limits: Pick<RelayLimits, "baseBackoffMs" | "maxBackoffMs"> = RELAY_LIMITS): number {
  const exp = limits.baseBackoffMs * 2 ** Math.max(0, attempts - 1);
  return Math.min(exp, limits.maxBackoffMs);
}

// ── الدور ────────────────────────────────────────────────────────────────────

export interface RelayRunSummary {
  readonly status: "ran" | "busy";
  readonly delivered: number;
  /** منها ما كانَ Core يحملُه سلفاً (`first_delivery: false`). */
  readonly already_held: number;
  readonly retried: number;
  readonly refused: number;
  readonly rejected: number;
  readonly dead: number;
  /** توقّفَ الدورُ عندَ أوّلِ `401/403`. */
  readonly halted: boolean;
}

export function createOutboxRelay(options: {
  readonly store: OutboxRelayStore;
  readonly core: CoreEventsClient;
  readonly now?: () => Date;
  readonly limits?: Partial<RelayLimits>;
}) {
  const now = options.now ?? (() => new Date());
  const limits = { ...RELAY_LIMITS, ...options.limits };
  return {
    async runOnce(): Promise<Result<RelayRunSummary, RelayStoreFailure>> {
      const ran = await options.store.withRelayLock(async (session) => {
        const counts = { delivered: 0, already_held: 0, retried: 0, refused: 0, rejected: 0, dead: 0 };
        let halted = false;
        let processed = 0;
        while (!halted && processed < limits.maxEventsPerRun) {
          const batch = await session.due(now(), Math.min(limits.batchSize, limits.maxEventsPerRun - processed));
          if (batch.length === 0) break;
          for (const event of batch) {
            processed += 1;
            const at = now();
            const attempts = event.attempts + 1;
            const problem = localEnvelopeProblem(event);
            const outcome: DeliveryOutcome =
              problem !== null ? { kind: "rejected", status: null, reason: problem } : await options.core.submit(event.envelope as Record<string, unknown>);
            if (outcome.kind === "delivered") {
              await session.record({ event_id: event.event_id, at, outcome: "delivered", status: outcome.status, next_attempt_at: null, dead: false });
              counts.delivered += 1;
              if (!outcome.first_delivery) counts.already_held += 1;
              continue;
            }
            if (outcome.kind === "rejected") {
              await session.record({ event_id: event.event_id, at, outcome: "rejected", status: outcome.status, next_attempt_at: null, dead: true });
              counts.rejected += 1;
              counts.dead += 1;
              continue;
            }
            const dead = attempts >= limits.maxAttempts;
            await session.record({
              event_id: event.event_id,
              at,
              outcome: outcome.kind,
              status: outcome.status,
              next_attempt_at: dead ? null : new Date(at.getTime() + backoffMs(attempts, limits)),
              dead,
            });
            if (dead) counts.dead += 1;
            if (outcome.kind === "refused") {
              counts.refused += 1;
              halted = true;
              break;
            }
            counts.retried += 1;
          }
        }
        return { ...counts, halted };
      });
      if (!ran.ok) return ran;
      if (!ran.value.ran) return ok({ status: "busy", delivered: 0, already_held: 0, retried: 0, refused: 0, rejected: 0, dead: 0, halted: false });
      return ok({ status: "ran", ...ran.value.value });
    },
  };
}

// ── الإعداد (Fail-Closed) ────────────────────────────────────────────────────

export class OutboxRelayRefused extends Error {}

export type OutboxRelayConfig =
  | { readonly enabled: false }
  | { readonly enabled: true; readonly baseUrl: string; readonly serviceToken: string };

/**
 * `TRUST_OUTBOX_RELAY` غائبٌ أو `off` ⇒ معطَّل. `on` ⇒ يشترطُ أن يقبلَ Core المثبَّتُ أحداثَ `trust.*`
 * (`ingressAdmitted`، افتراضيُّه مرآةُ التثبيت) و`TRUST_CORE_EVENTS_URL` و`TRUST_CORE_SERVICE_TOKEN`، و`https` في
 * الإنتاج. أيُّ قيمةٍ أخرى أو نقصٌ ⇒ رفضٌ صريح، لا تشغيلٌ جزئيّ.
 */
export function outboxRelayConfigFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  ingressAdmitted: boolean = CORE_PIN_TRUST_EVENT_INGRESS,
): OutboxRelayConfig {
  const flag = env.TRUST_OUTBOX_RELAY;
  if (flag === undefined || flag === "" || flag === "off") return { enabled: false };
  if (flag !== "on") throw new OutboxRelayRefused("TRUST_OUTBOX_RELAY must be on or off.");
  if (!ingressAdmitted) {
    throw new OutboxRelayRefused(
      "The pinned Core does not admit producer wasla-trust or trust.* events (contracts/core-pin.json capabilities.trust_event_ingress=false); bump the Core pin first.",
    );
  }
  const url = env.TRUST_CORE_EVENTS_URL;
  const token = env.TRUST_CORE_SERVICE_TOKEN;
  if (!url || !token) throw new OutboxRelayRefused("TRUST_OUTBOX_RELAY=on requires TRUST_CORE_EVENTS_URL and TRUST_CORE_SERVICE_TOKEN.");
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new OutboxRelayRefused("TRUST_CORE_EVENTS_URL is not a URL.");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new OutboxRelayRefused("TRUST_CORE_EVENTS_URL must be http(s).");
  if (env.NODE_ENV === "production" && parsed.protocol !== "https:") throw new OutboxRelayRefused("NODE_ENV=production requires an https TRUST_CORE_EVENTS_URL.");
  return { enabled: true, baseUrl: url, serviceToken: token };
}

// ── مخزنُ الذاكرة (للاختباراتِ والتطوير) ─────────────────────────────────────

export interface MemoryOutboxRow {
  readonly seq: number;
  readonly event_id: string;
  readonly event_type: string;
  readonly entity_id: string;
  readonly envelope: unknown;
  published_at: string | null;
}

export interface MemoryDelivery {
  attempts: number;
  last_attempt_at: string;
  next_attempt_at: string | null;
  last_outcome: DeliveryRecord["outcome"];
  last_status: number | null;
  dead_at: string | null;
}

/** صفٌّ في سجلِّ إعادةِ الجدولةِ الإلحاقيّ (مرآةُ `trust_outbox_requeue`). */
export interface MemoryRequeue {
  readonly event_id: string;
  readonly requested_at: string;
  readonly actor: string;
  readonly reason: string;
  readonly attempts_at_requeue: number;
  readonly dead_at_requeue: string;
}

/** أحدثُ طلبِ إعادةٍ للحدث، أو `undefined`. */
export function latestRequeue(requeues: readonly MemoryRequeue[], eventId: string): MemoryRequeue | undefined {
  let latest: MemoryRequeue | undefined;
  for (const r of requeues) if (r.event_id === eventId && (latest === undefined || Date.parse(r.requested_at) > Date.parse(latest.requested_at))) latest = r;
  return latest;
}

/** حدثٌ ميّتٌ له طلبُ إعادةٍ أحدثُ من موتِه (فهو مستحقٌّ الآن). */
export function isRequeued(d: MemoryDelivery | undefined, rq: MemoryRequeue | undefined): boolean {
  return d !== undefined && d.dead_at !== null && rq !== undefined && Date.parse(rq.requested_at) > Date.parse(d.dead_at);
}

export function createMemoryOutboxRelayStore(): OutboxRelayStore & {
  readonly rows: MemoryOutboxRow[];
  readonly deliveries: Map<string, MemoryDelivery>;
  readonly requeues: MemoryRequeue[];
  append(event: { event_id: string; event_type: string; entity_id: string; envelope: unknown }): void;
} {
  const rows: MemoryOutboxRow[] = [];
  const deliveries = new Map<string, MemoryDelivery>();
  const requeues: MemoryRequeue[] = [];
  let locked = false;
  const session: RelaySession = {
    async due(at, limit) {
      const out: PendingEvent[] = [];
      const blocked = new Set<string>();
      for (const r of [...rows].sort((a, b) => a.seq - b.seq)) {
        if (r.published_at !== null) continue;
        if (blocked.has(r.entity_id)) continue;
        blocked.add(r.entity_id);
        const d = deliveries.get(r.event_id);
        const rq = latestRequeue(requeues, r.event_id);
        const isDue =
          d === undefined || (d.dead_at === null && d.next_attempt_at !== null && Date.parse(d.next_attempt_at) <= at.getTime()) || isRequeued(d, rq);
        if (isDue)
          out.push({
            seq: r.seq,
            event_id: r.event_id,
            event_type: r.event_type,
            entity_id: r.entity_id,
            envelope: JSON.parse(JSON.stringify(r.envelope)),
            attempts: (d?.attempts ?? 0) - (rq?.attempts_at_requeue ?? 0),
          });
        if (out.length >= limit) break;
      }
      return out;
    },
    async record(record) {
      const prev = deliveries.get(record.event_id);
      if (prev !== undefined && prev.last_outcome === "delivered") throw new Error("final delivery");
      if (prev !== undefined && prev.dead_at !== null) {
        // مرآةُ مشغّلِ `0009`: الميّتُ يقبلُ محاولةً واحدةً بعدَ طلبِ إعادةٍ أحدثَ من موتِه، وبزمنٍ بعدَ الطلب.
        const rq = latestRequeue(requeues, record.event_id);
        if (!isRequeued(prev, rq) || record.at.getTime() <= Date.parse(rq!.requested_at)) throw new Error("final dead");
      }
      if (prev !== undefined && record.at.getTime() < Date.parse(prev.last_attempt_at)) throw new Error("time moves forward");
      deliveries.set(record.event_id, {
        attempts: (prev?.attempts ?? 0) + 1,
        last_attempt_at: record.at.toISOString(),
        next_attempt_at: record.next_attempt_at?.toISOString() ?? null,
        last_outcome: record.outcome,
        last_status: record.status,
        dead_at: record.dead ? record.at.toISOString() : null,
      });
      if (record.outcome === "delivered") {
        const row = rows.find((r) => r.event_id === record.event_id);
        if (row !== undefined && row.published_at === null) row.published_at = record.at.toISOString();
      }
    },
  };
  return {
    rows,
    deliveries,
    requeues,
    append(event) {
      rows.push({ seq: rows.length + 1, ...event, envelope: JSON.parse(JSON.stringify(event.envelope)), published_at: null });
    },
    async withRelayLock(work) {
      if (locked) return ok({ ran: false as const });
      locked = true;
      try {
        return ok({ ran: true as const, value: await work(session) });
      } catch {
        return err({ code: "OUTBOX_STORE_FAILED" as const });
      } finally {
        locked = false;
      }
    },
  };
}
