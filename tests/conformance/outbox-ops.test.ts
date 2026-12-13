/**
 * الغرض: تشغيلُ ناقلِ الصادر (`src/events/outbox-ops.ts`) على الذاكرةِ وPostgreSQL بالتوقّعاتِ نفسِها: سطحُ الحالة
 *   (المنتظِر/المستحقّ/المُعاد/الميّت/المحجوب/المرفوضُ اعتمادُه، والأزمنة، والحكم)، وإعادةُ جدولةِ الميّت (الرفضُ لغيرِ
 *   الميّت والمجهولِ والمعلَّقِ والسببِ القصير؛ ثمَّ التسليمُ بالترتيبِ مع ما حجبَه؛ وميزانيّةُ محاولاتٍ جديدةٌ لا تمحو العدّ).
 * الحالة: منفَّذ. عالمُ PostgreSQL يُتخطّى بلا `DATABASE_URL` (و`TRUST_REQUIRE_DATABASE=1` يجعلُه فشلاً).
 */
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { verificationChangedEvent } from "../../src/events/trust-verification.js";
import { createCoreEventsClient, createMemoryOutboxRelayStore, createOutboxRelay, type OutboxRelayStore, type RelayLimits } from "../../src/events/outbox-relay.js";
import { createPgOutboxOps, createPgOutboxRelayStore } from "../../src/events/outbox-relay-pg.js";
import { evaluateOutboxHealth, memoryOutboxOps, type OutboxOpsStore } from "../../src/events/outbox-ops.js";
import { writeTrustOutbox } from "../../src/verification/contact-pg.js";
import type { OutboxEventInput } from "../../src/verification/store.js";
import { DATABASE_URL, scratchSchema, type Scratch } from "../pg/harness.js";

type Reply = { status: number };
let script: (eventId: string) => Reply | null = () => null;
const seen: string[] = [];
let server: Server;
let baseUrl = "";

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const id = String((JSON.parse(raw) as { event_id: string }).event_id);
      seen.push(id);
      const r = script(id);
      if (r !== null) {
        res.writeHead(r.status, { "content-type": "application/json" });
        return res.end("{}");
      }
      res.writeHead(202, { "content-type": "application/json" });
      res.end(JSON.stringify({ event_id: id, accepted: true, first_delivery: true }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

interface World {
  readonly store: OutboxRelayStore;
  readonly ops: OutboxOpsStore;
  append(e: OutboxEventInput): Promise<void>;
  attempts(id: string): Promise<number>;
  close(): Promise<void>;
}

function memoryWorld(): World {
  const store = createMemoryOutboxRelayStore();
  return {
    store,
    ops: memoryOutboxOps(store),
    async append(e) {
      store.append({ event_id: e.event_id, event_type: e.event_type, entity_id: e.entity_id, envelope: e.envelope });
    },
    async attempts(id) {
      return store.deliveries.get(id)?.attempts ?? 0;
    },
    async close() {},
  };
}

async function pgWorld(): Promise<World> {
  const scratch: Scratch = await scratchSchema();
  const pool = new pg.Pool({ connectionString: DATABASE_URL, options: `-c search_path=${scratch.schema},public`, max: 3 });
  return {
    store: createPgOutboxRelayStore(pool),
    ops: createPgOutboxOps(pool),
    async append(e) {
      const c = await pool.connect();
      try {
        await writeTrustOutbox(c, [e]);
      } finally {
        c.release();
      }
    },
    async attempts(id) {
      const { rows } = await pool.query<{ attempts: number | null }>("select attempts from trust_outbox_delivery where event_id = $1::uuid", [id]);
      return rows[0]?.attempts ?? 0;
    },
    async close() {
      await pool.end();
      await scratch.close();
    },
  };
}

const worlds: Array<[string, (() => Promise<World>) | null]> = [
  ["memory", async () => memoryWorld()],
  ["postgres", DATABASE_URL ? pgWorld : null],
];

const T0 = Date.parse("2026-12-13T03:00:00.000Z");
const ev = (account: string, previous: "none" | "contact_verified" = "none", level: "contact_verified" | "identity_verified" = "contact_verified", at = T0) =>
  verificationChangedEvent({ account_id: account, previous, level, cause: { case_id: randomUUID(), kind: "identity", action: "approve" }, at: new Date(at).toISOString() });

const ZERO = { pending: 0, due: 0, retrying: 0, refused: 0, dead: 0, requeued: 0, blocked_behind_dead: 0, oldest_pending_at: null, last_delivered_at: null, last_attempt_at: null };

for (const [name, make] of worlds) {
  describe.skipIf(make === null)(`outbox operations (${name})`, () => {
    let world: World;
    let clock = T0;
    const now = () => new Date(clock);
    const relay = (limits: Partial<RelayLimits> = {}) => createOutboxRelay({ store: world.store, core: createCoreEventsClient({ baseUrl, serviceToken: "t" }), now, limits });
    const status = async () => {
      const s = await world.ops.status(now());
      if (!s.ok) throw new Error("status failed");
      return s.value;
    };

    beforeEach(async () => {
      world = await make!();
      clock = T0 + 60_000;
      script = () => null;
      seen.length = 0;
    });
    afterEach(async () => {
      await world.close();
    });

    it("reports an empty outbox as ok", async () => {
      expect(await status()).toEqual(ZERO);
      expect(evaluateOutboxHealth(ZERO, now())).toEqual({ health: "ok", reasons: [], oldest_pending_age_ms: null });
    });

    it("counts pending, due, retrying, refused, dead and blocked, with times, and judges health", async () => {
      const delivered = ev(randomUUID());
      const retried = ev(randomUUID(), "none", "contact_verified", T0 - 10_000);
      const accC = randomUUID();
      const c1 = ev(accC);
      const c2 = ev(accC, "contact_verified", "identity_verified");
      for (const e of [delivered, retried, c1, c2]) await world.append(e);
      script = (id) => (id === retried.event_id ? { status: 503 } : id === c1.event_id ? { status: 400 } : null);
      const r = await relay().runOnce();
      expect(r.ok && r.value).toMatchObject({ delivered: 1, retried: 1, rejected: 1, halted: false });

      const s = await status();
      expect(s).toEqual({
        pending: 3,
        due: 0,
        retrying: 1,
        refused: 0,
        dead: 1,
        requeued: 0,
        blocked_behind_dead: 1,
        oldest_pending_at: new Date(T0 - 10_000).toISOString(),
        last_delivered_at: new Date(clock).toISOString(),
        last_attempt_at: new Date(clock).toISOString(),
      });
      expect(evaluateOutboxHealth(s, now())).toMatchObject({ health: "failing", reasons: ["dead_events:1", "retrying:1"] });

      // بعدَ موعدِ الإعادةِ يصيرُ المؤجَّلُ مستحقّاً.
      clock += 30_000;
      expect((await status()).due).toBe(1);

      // `401` يُحصى «refused» ويجعلُ الحكمَ failing حتّى بلا ميّت.
      const fresh = await make!();
      const old = world;
      world = fresh;
      try {
        const x = ev(randomUUID());
        await world.append(x);
        script = () => ({ status: 401 });
        await relay().runOnce();
        const s2 = await status();
        expect(s2).toMatchObject({ pending: 1, retrying: 1, refused: 1, dead: 0 });
        expect(evaluateOutboxHealth(s2, now())).toMatchObject({ health: "failing", reasons: ["credential_refused:1"] });
      } finally {
        await fresh.close();
        world = old;
      }
    });

    it("judges a stale queue degraded", async () => {
      await world.append(ev(randomUUID(), "none", "contact_verified", T0 - 20 * 60_000));
      const s = await status();
      expect(evaluateOutboxHealth(s, now())).toMatchObject({ health: "degraded", reasons: [`oldest_pending_age_ms:${21 * 60_000}`] });
      expect(evaluateOutboxHealth(s, now(), 60 * 60_000).health).toBe("ok");
    });

    it("requeues only a dead event, by a named actor with a reason, then delivers it and what it blocked, in order", async () => {
      const acc = randomUUID();
      const a1 = ev(acc);
      const a2 = ev(acc, "contact_verified", "identity_verified");
      const live = ev(randomUUID());
      for (const e of [a1, a2, live]) await world.append(e);
      script = (id) => (id === a1.event_id ? { status: 400 } : id === live.event_id ? { status: 503 } : null);
      await relay().runOnce();
      clock += 1000;

      const rq = (event_id: string, reason = "core fixed the schema mismatch", actor = "ops:alice") => world.ops.requeue({ event_id, actor, reason, at: now() });
      expect(await rq(randomUUID())).toEqual({ ok: false, error: { code: "REQUEUE_UNKNOWN_EVENT" } });
      expect(await rq(a2.event_id)).toEqual({ ok: false, error: { code: "REQUEUE_NOT_DEAD" } });
      expect(await rq(live.event_id)).toEqual({ ok: false, error: { code: "REQUEUE_NOT_DEAD" } });
      expect(await rq(a1.event_id, "short")).toMatchObject({ ok: false, error: { code: "REQUEUE_INVALID" } });
      expect(await rq(a1.event_id, "a valid reason", "  ")).toMatchObject({ ok: false, error: { code: "REQUEUE_INVALID" } });

      const done = await rq(a1.event_id);
      expect(done).toEqual({
        ok: true,
        value: {
          event_id: a1.event_id,
          requested_at: new Date(clock).toISOString(),
          actor: "ops:alice",
          reason: "core fixed the schema mismatch",
          attempts_at_requeue: 1,
          dead_at_requeue: new Date(clock - 1000).toISOString(),
        },
      });
      expect(await rq(a1.event_id)).toEqual({ ok: false, error: { code: "REQUEUE_ALREADY_PENDING" } });
      expect(await status()).toMatchObject({ dead: 0, requeued: 1, blocked_behind_dead: 0, due: 1 });

      script = () => null;
      seen.length = 0;
      clock += 1000;
      const r = await relay().runOnce();
      expect(r.ok && r.value).toMatchObject({ delivered: 2 });
      expect(seen).toEqual([a1.event_id, a2.event_id]);
      expect(await world.attempts(a1.event_id)).toBe(2);
      expect(await status()).toMatchObject({ pending: 1, dead: 0, requeued: 0, retrying: 1 });
      // المسلَّمُ لا يُعاد.
      expect(await rq(a1.event_id)).toEqual({ ok: false, error: { code: "REQUEUE_NOT_DEAD" } });
    });

    it("gives a requeued event a fresh attempt budget without resetting its count, and it can die and be requeued again", async () => {
      const a = ev(randomUUID());
      await world.append(a);
      script = () => ({ status: 500 });
      const limits = { maxAttempts: 2 };
      await relay(limits).runOnce();
      clock += 30_000;
      await relay(limits).runOnce();
      expect(await status()).toMatchObject({ dead: 1 });
      expect(await world.attempts(a.event_id)).toBe(2);

      clock += 1000;
      expect((await world.ops.requeue({ event_id: a.event_id, actor: "ops:bob", reason: "core outage is over now", at: now() })).ok).toBe(true);
      clock += 1000;
      await relay(limits).runOnce();
      // محاولةٌ أولى من ميزانيّةٍ جديدة: إعادةٌ لا موت.
      expect(await status()).toMatchObject({ dead: 0, requeued: 0, retrying: 1 });
      expect(await world.attempts(a.event_id)).toBe(3);
      clock += 30_000;
      await relay(limits).runOnce();
      expect(await status()).toMatchObject({ dead: 1 });
      expect(await world.attempts(a.event_id)).toBe(4);

      clock += 1000;
      expect((await world.ops.requeue({ event_id: a.event_id, actor: "ops:bob", reason: "second attempt after fix", at: now() })).ok).toBe(true);
      script = () => null;
      clock += 1000;
      const r = await relay(limits).runOnce();
      expect(r.ok && r.value).toMatchObject({ delivered: 1 });
      expect(await status()).toEqual({ ...ZERO, last_delivered_at: new Date(clock).toISOString(), last_attempt_at: new Date(clock).toISOString() });
    });
  });
}
