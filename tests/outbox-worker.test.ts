/**
 * الغرض: العاملُ المستمرُّ لناقلِ الصادر (`runRelayWorker`) بساعةٍ ونومٍ وهميَّين: الفاصلُ العاديّ، الدورُ الفوريُّ حينَ يمتلئُ
 *   الدور، التضاعفُ بسقفٍ عندَ تعذّرِ القاعدةِ أو رفضِ الاعتمادِ والعودةُ بعدَ النجاح، والإيقافُ بينَ الأدوارِ لا في وسطِها.
 *   ومعه حكمُ الصحّة (`evaluateOutboxHealth`) وفحصُ طلبِ إعادةِ الجدولة.
 * الحالة: منفَّذ. بلا قاعدة.
 */
import { describe, expect, it } from "vitest";
import { err, ok } from "../src/domain/result.js";
import type { RelayRunSummary } from "../src/events/outbox-relay.js";
import { abortableSleep, evaluateOutboxHealth, requeueRequestProblem, runRelayWorker, type WorkerTick } from "../src/events/outbox-ops.js";

const ran = (over: Partial<RelayRunSummary> = {}): RelayRunSummary => ({ status: "ran", delivered: 0, already_held: 0, retried: 0, refused: 0, rejected: 0, dead: 0, halted: false, ...over });

function script(results: Array<ReturnType<typeof ok<RelayRunSummary>> | ReturnType<typeof err<{ code: "OUTBOX_STORE_FAILED" }>>>) {
  const controller = new AbortController();
  const waits: number[] = [];
  let i = 0;
  return {
    controller,
    waits,
    runOnce: async () => {
      const r = results[i++]!;
      if (i >= results.length) controller.abort();
      return r;
    },
    sleep: async (ms: number) => {
      waits.push(ms);
    },
  };
}

describe("runRelayWorker", () => {
  it("waits the interval after a normal run and runs again at once after a full run", async () => {
    const s = script([ok(ran({ delivered: 1 })), ok(ran({ delivered: 3, retried: 1 })), ok(ran()), ok({ ...ran(), status: "busy" }), ok(ran())]);
    const ticks: WorkerTick[] = [];
    const r = await runRelayWorker({ runOnce: s.runOnce, intervalMs: 1000, maxEventsPerRun: 4, signal: s.controller.signal, sleep: s.sleep, onRun: (t) => ticks.push(t) });
    expect(r.runs).toBe(5);
    expect(s.waits).toEqual([1000, 0, 1000, 1000]);
    expect(ticks.map((t) => t.next_wait_ms)).toEqual([1000, 0, 1000, 1000, 1000]);
  });

  it("doubles the wait on store failure or a halted run, caps it, and resets after success", async () => {
    const fail = err({ code: "OUTBOX_STORE_FAILED" as const });
    const s = script([fail, fail, ok(ran({ refused: 1, halted: true })), fail, fail, ok(ran({ delivered: 1 })), ok(ran())]);
    const ticks: WorkerTick[] = [];
    await runRelayWorker({ runOnce: s.runOnce, intervalMs: 1000, maxBackoffMs: 10_000, signal: s.controller.signal, sleep: s.sleep, onRun: (t) => ticks.push(t) });
    expect(s.waits).toEqual([2000, 4000, 8000, 10_000, 10_000, 1000]);
    expect(ticks.map((t) => t.consecutive_failures)).toEqual([1, 2, 3, 4, 5, 0, 0]);
  });

  it("does not start a run once aborted, and finishes the run in flight", async () => {
    const controller = new AbortController();
    controller.abort();
    let calls = 0;
    expect(await runRelayWorker({ runOnce: async () => (calls++, ok(ran())), intervalMs: 1000, signal: controller.signal })).toEqual({ runs: 0 });
    expect(calls).toBe(0);

    const c2 = new AbortController();
    let finished = false;
    const r = await runRelayWorker({
      runOnce: async () => {
        c2.abort();
        await new Promise((res) => setTimeout(res, 20));
        finished = true;
        return ok(ran({ delivered: 1 }));
      },
      intervalMs: 60_000,
      signal: c2.signal,
    });
    expect(r.runs).toBe(1);
    expect(finished).toBe(true);
  });

  it("abortableSleep wakes up on abort", async () => {
    const c = new AbortController();
    const t0 = Date.now();
    setTimeout(() => c.abort(), 20);
    await abortableSleep(60_000, c.signal);
    expect(Date.now() - t0).toBeLessThan(5000);
  });
});

describe("evaluateOutboxHealth", () => {
  const base = { pending: 0, due: 0, retrying: 0, refused: 0, dead: 0, requeued: 0, blocked_behind_dead: 0, oldest_pending_at: null, last_delivered_at: null, last_attempt_at: null };
  const now = new Date("2026-12-13T05:00:00Z");
  it("is ok when nothing waits, degraded on retries or a stale queue, failing on dead or refused", () => {
    expect(evaluateOutboxHealth(base, now).health).toBe("ok");
    expect(evaluateOutboxHealth({ ...base, pending: 1, oldest_pending_at: "2026-12-13T04:59:00Z" }, now)).toEqual({ health: "ok", reasons: [], oldest_pending_age_ms: 60_000 });
    expect(evaluateOutboxHealth({ ...base, pending: 1, retrying: 1, oldest_pending_at: "2026-12-13T04:59:00Z" }, now).health).toBe("degraded");
    expect(evaluateOutboxHealth({ ...base, pending: 1, oldest_pending_at: "2026-12-13T04:44:00Z" }, now).health).toBe("degraded");
    expect(evaluateOutboxHealth({ ...base, pending: 1, dead: 1, oldest_pending_at: "2026-12-13T04:59:00Z" }, now)).toMatchObject({ health: "failing", reasons: ["dead_events:1"] });
    expect(evaluateOutboxHealth({ ...base, pending: 1, retrying: 1, refused: 1, oldest_pending_at: "2026-12-13T04:59:00Z" }, now)).toMatchObject({ health: "failing", reasons: ["credential_refused:1"] });
    // مُعادٌ ينتظرُ دورَه ليسَ فشلاً.
    expect(evaluateOutboxHealth({ ...base, pending: 1, requeued: 1, oldest_pending_at: "2026-12-13T04:59:00Z" }, now).health).toBe("ok");
  });
});

describe("requeueRequestProblem", () => {
  const ok1 = { event_id: "0f8fad5b-d9cb-469f-a165-70867728950e", actor: "ops:alice", reason: "fixed the schema", at: new Date() };
  it("requires a UUID, an actor and a reason of 8+ characters", () => {
    expect(requeueRequestProblem(ok1)).toBeNull();
    expect(requeueRequestProblem({ ...ok1, event_id: "nope" })).toMatch(/UUID/);
    expect(requeueRequestProblem({ ...ok1, actor: " " })).toMatch(/actor/);
    expect(requeueRequestProblem({ ...ok1, reason: "  short  " })).toMatch(/reason/);
    expect(requeueRequestProblem({ ...ok1, reason: "x".repeat(2001) })).toMatch(/reason/);
  });
});

describe("relay backoff honours its limits", () => {
  it("uses the relay's own baseBackoffMs/maxBackoffMs, not the defaults", async () => {
    const { backoffMs, RELAY_LIMITS } = await import("../src/events/outbox-relay.js");
    expect(backoffMs(1)).toBe(RELAY_LIMITS.baseBackoffMs);
    expect([1, 2, 3, 4].map((n) => backoffMs(n, { baseBackoffMs: 100, maxBackoffMs: 500 }))).toEqual([100, 200, 400, 500]);
  });
});
