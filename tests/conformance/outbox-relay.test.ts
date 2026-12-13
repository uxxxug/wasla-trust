/**
 * الغرض: ناقلُ الصادرِ (`src/events/outbox-relay.ts`) على الذاكرةِ وPostgreSQL أمامَ Core وهميٍّ عبرَ HTTP حقيقيّ:
 *   التسليمُ وختمُ `published_at`، الترتيبُ لكلِّ كيانٍ وحجبُ رأسِ السلسلة، الموتُ يحجبُ كيانَه وحدَه، `401/403` يوقفُ
 *   الدور، التأجيلُ الأسّيّ، سقفُ المحاولات، `first_delivery:false`، الرفضُ المحلّيُّ بلا نداء، والقفلُ الحصريّ.
 * الحالة: منفَّذ. عالمُ PostgreSQL يُتخطّى بلا `DATABASE_URL` (و`TRUST_REQUIRE_DATABASE=1` يجعلُه فشلاً).
 */
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it } from "vitest";
import { verificationChangedEvent } from "../../src/events/trust-verification.js";
import { createCoreEventsClient, createMemoryOutboxRelayStore, createOutboxRelay, RELAY_LIMITS, type OutboxRelayStore, type RelayLimits } from "../../src/events/outbox-relay.js";
import { createPgOutboxRelayStore } from "../../src/events/outbox-relay-pg.js";
import { writeTrustOutbox } from "../../src/verification/contact-pg.js";
import type { OutboxEventInput } from "../../src/verification/store.js";
import { DATABASE_URL, scratchSchema, type Scratch } from "../pg/harness.js";

// ── Core وهميّ ────────────────────────────────────────────────────────────────

interface Seen {
  readonly event_id: string;
  readonly entity_id: string;
  readonly authorization: string | undefined;
  readonly correlation: string | undefined;
  readonly path: string;
  readonly body: Record<string, unknown>;
}
type Reply = { status: number; body?: unknown };
type Script = (envelope: Record<string, unknown>, nth: number) => Reply;

const accept: Script = (e) => ({ status: 202, body: { event_id: e.event_id, accepted: true, first_delivery: true } });

let server: Server;
let baseUrl = "";
let script: Script = accept;
const seen: Seen[] = [];
/** عددُ ما استلمَه Core لكلِّ حدثٍ منذُ بدءِ الاختبار (لا يُمسَحُ بمسحِ `seen`). */
const received = new Map<string, number>();

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
    seen.push({
      event_id: String(body.event_id),
      entity_id: String(body.entity_id),
      authorization: req.headers.authorization,
      correlation: req.headers["x-correlation-id"] as string | undefined,
      path: req.url ?? "",
      body,
    });
    const nth = (received.get(String(body.event_id)) ?? 0) + 1;
    received.set(String(body.event_id), nth);
    const reply = script(body, nth);
    res.writeHead(reply.status, { "content-type": "application/json" });
    res.end(reply.body === undefined ? "" : JSON.stringify(reply.body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

// ── العوالم ──────────────────────────────────────────────────────────────────

interface State {
  readonly published: boolean;
  readonly attempts: number;
  readonly outcome: string | null;
  readonly status: number | null;
  readonly dead: boolean;
  readonly next_attempt_at: string | null;
}
interface World {
  readonly store: OutboxRelayStore;
  append(event: OutboxEventInput): Promise<void>;
  state(eventId: string): Promise<State>;
  /** يحملُ القفلَ من «دورٍ آخر» حتّى يُنادى المُعاد. */
  holdLock(): Promise<() => Promise<void>>;
  close(): Promise<void>;
}

function memoryWorld(): World {
  const store = createMemoryOutboxRelayStore();
  return {
    store,
    async append(e) {
      store.append({ event_id: e.event_id, event_type: e.event_type, entity_id: e.entity_id, envelope: e.envelope });
    },
    async state(id) {
      const row = store.rows.find((r) => r.event_id === id)!;
      const d = store.deliveries.get(id);
      return {
        published: row.published_at !== null,
        attempts: d?.attempts ?? 0,
        outcome: d?.last_outcome ?? null,
        status: d?.last_status ?? null,
        dead: d?.dead_at != null,
        next_attempt_at: d?.next_attempt_at ?? null,
      };
    },
    async holdLock() {
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let entered!: () => void;
      const inside = new Promise<void>((r) => (entered = r));
      const done = store.withRelayLock(async () => {
        entered();
        await gate;
      });
      await inside;
      return async () => {
        release();
        await done;
      };
    },
    async close() {},
  };
}

async function pgWorld(): Promise<World> {
  const scratch: Scratch = await scratchSchema();
  const pool = new pg.Pool({ connectionString: DATABASE_URL, options: `-c search_path=${scratch.schema},public`, max: 4 });
  return {
    store: createPgOutboxRelayStore(pool),
    async append(e) {
      const c = await pool.connect();
      try {
        await writeTrustOutbox(c, [e]);
      } finally {
        c.release();
      }
    },
    async state(id) {
      const { rows } = await pool.query<Record<string, unknown>>(
        `select o.published_at, d.attempts, d.last_outcome, d.last_status, d.dead_at, d.next_attempt_at
           from trust_outbox o left join trust_outbox_delivery d using (event_id) where o.event_id = $1::uuid`,
        [id],
      );
      const r = rows[0]!;
      return {
        published: r.published_at !== null,
        attempts: r.attempts === null ? 0 : Number(r.attempts),
        outcome: (r.last_outcome as string | null) ?? null,
        status: r.last_status === null ? null : Number(r.last_status),
        dead: r.dead_at !== null,
        next_attempt_at: r.next_attempt_at === null ? null : (r.next_attempt_at as Date).toISOString(),
      };
    },
    async holdLock() {
      const c = await pool.connect();
      await c.query("select pg_advisory_lock(hashtextextended('trust:outbox-relay:' || current_schema(), 0))");
      return async () => {
        await c.query("select pg_advisory_unlock(hashtextextended('trust:outbox-relay:' || current_schema(), 0))");
        c.release();
      };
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

// ── الأحداث ──────────────────────────────────────────────────────────────────

const T0 = Date.parse("2026-12-13T03:00:00.000Z");
function event(account: string, previous: "none" | "contact_verified" = "none", level: "contact_verified" | "identity_verified" = "contact_verified"): OutboxEventInput {
  return verificationChangedEvent({ account_id: account, previous, level, cause: { case_id: randomUUID(), kind: "identity", action: "approve" }, at: new Date(T0).toISOString() });
}

for (const [name, make] of worlds) {
  describe.skipIf(make === null)(`outbox relay (${name})`, () => {
    let world: World;
    let clock = T0;
    const now = () => new Date(clock);
    const relay = (limits: Partial<RelayLimits> = {}) =>
      createOutboxRelay({ store: world.store, core: createCoreEventsClient({ baseUrl, serviceToken: "relay-test-token" }), now, limits });

    beforeEach(async () => {
      world = await make!();
      clock = T0 + 60_000;
      script = accept;
      seen.length = 0;
      received.clear();
    });
    afterEach(async () => {
      await world.close();
    });

    it("delivers due events in insertion order, with bearer and correlation, and stamps published_at", async () => {
      const a = event(randomUUID());
      const b = event(randomUUID());
      await world.append(a);
      await world.append(b);
      const r = await relay().runOnce();
      expect(r).toEqual({ ok: true, value: { status: "ran", delivered: 2, already_held: 0, retried: 0, refused: 0, rejected: 0, dead: 0, halted: false } });
      expect(seen.map((s) => s.event_id)).toEqual([a.event_id, b.event_id]);
      expect(seen[0]!.path).toBe("/v1/events");
      expect(seen[0]!.authorization).toBe("Bearer relay-test-token");
      expect(seen[0]!.correlation).toBe((a.envelope as Record<string, unknown>).correlation_id);
      expect(seen[0]!.body).toEqual(a.envelope);
      expect(await world.state(a.event_id)).toMatchObject({ published: true, attempts: 1, outcome: "delivered", status: 202, dead: false, next_attempt_at: null });
      // دورٌ ثانٍ لا يُعيدُ إرسالَ المسلَّم.
      seen.length = 0;
      expect((await relay().runOnce()).ok && seen.length).toBe(0);
    });

    it("counts first_delivery:false as delivered and already held", async () => {
      const a = event(randomUUID());
      await world.append(a);
      script = (e) => ({ status: 202, body: { event_id: e.event_id, accepted: true, first_delivery: false } });
      const r = await relay().runOnce();
      expect(r.ok && r.value).toMatchObject({ delivered: 1, already_held: 1 });
      expect((await world.state(a.event_id)).published).toBe(true);
    });

    it("keeps one entity's events in order: a retried head blocks its successors only, then both go in order", async () => {
      const acc = randomUUID();
      const a1 = event(acc, "none", "contact_verified");
      const other = event(randomUUID());
      const a2 = event(acc, "contact_verified", "identity_verified");
      await world.append(a1);
      await world.append(other);
      await world.append(a2);
      script = (e, nth) => (e.event_id === a1.event_id && nth === 1 ? { status: 503 } : accept(e, nth));
      const first = await relay().runOnce();
      expect(first.ok && first.value).toMatchObject({ delivered: 1, retried: 1, halted: false });
      expect(seen.map((s) => s.event_id)).toEqual([a1.event_id, other.event_id]);
      const s1 = await world.state(a1.event_id);
      expect(s1).toMatchObject({ published: false, attempts: 1, outcome: "retry", status: 503, dead: false });
      expect(Date.parse(s1.next_attempt_at!)).toBe(clock + RELAY_LIMITS.baseBackoffMs);
      expect((await world.state(a2.event_id)).attempts).toBe(0);

      // قبلَ موعدِ التأجيلِ لا يُرسَلُ شيء.
      seen.length = 0;
      clock += RELAY_LIMITS.baseBackoffMs - 1;
      await relay().runOnce();
      expect(seen).toHaveLength(0);

      clock += 1;
      const second = await relay().runOnce();
      expect(second.ok && second.value).toMatchObject({ delivered: 2 });
      expect(seen.map((s) => s.event_id)).toEqual([a1.event_id, a2.event_id]);
      expect(await world.state(a1.event_id)).toMatchObject({ published: true, attempts: 2 });
    });

    it("backs off exponentially and dies at maxAttempts; a dead head blocks its entity, not others", async () => {
      const acc = randomUUID();
      const a1 = event(acc);
      const a2 = event(acc, "contact_verified", "identity_verified");
      await world.append(a1);
      await world.append(a2);
      script = (e, nth) => (e.event_id === a1.event_id ? { status: 500 } : accept(e, nth));
      const limits = { maxAttempts: 3 };
      const gaps: number[] = [];
      for (let i = 0; i < 3; i += 1) {
        const before = clock;
        const r = await relay(limits).runOnce();
        expect(r.ok).toBe(true);
        const s = await world.state(a1.event_id);
        expect(s.attempts).toBe(i + 1);
        if (s.next_attempt_at !== null) {
          gaps.push(Date.parse(s.next_attempt_at) - before);
          clock = Date.parse(s.next_attempt_at);
        }
      }
      expect(gaps).toEqual([RELAY_LIMITS.baseBackoffMs, 2 * RELAY_LIMITS.baseBackoffMs]);
      expect(await world.state(a1.event_id)).toMatchObject({ dead: true, attempts: 3, next_attempt_at: null, published: false });

      const late = event(randomUUID());
      await world.append(late);
      seen.length = 0;
      clock += 24 * 60 * 60 * 1000;
      const after = await relay(limits).runOnce();
      expect(after.ok && after.value).toMatchObject({ delivered: 1 });
      expect(seen.map((s) => s.event_id)).toEqual([late.event_id]);
      expect((await world.state(a2.event_id)).attempts).toBe(0);
    });

    it("400 is final: rejected, dead, and its entity's successors stay held", async () => {
      const acc = randomUUID();
      const a1 = event(acc);
      const a2 = event(acc, "contact_verified", "identity_verified");
      await world.append(a1);
      await world.append(a2);
      script = (e, nth) => (e.event_id === a1.event_id ? { status: 400, body: { error: "invalid" } } : accept(e, nth));
      const r = await relay().runOnce();
      expect(r.ok && r.value).toMatchObject({ rejected: 1, dead: 1, delivered: 0 });
      expect(await world.state(a1.event_id)).toMatchObject({ dead: true, outcome: "rejected", status: 400, attempts: 1 });
      expect(seen.map((s) => s.event_id)).toEqual([a1.event_id]);
    });

    for (const status of [401, 403]) {
      it(`${status} halts the run without touching later events, and the event retries later`, async () => {
        const a = event(randomUUID());
        const b = event(randomUUID());
        await world.append(a);
        await world.append(b);
        script = (e, nth) => (nth === 1 ? { status } : accept(e, nth));
        const r = await relay().runOnce();
        expect(r.ok && r.value).toMatchObject({ refused: 1, halted: true, delivered: 0 });
        expect(seen.map((s) => s.event_id)).toEqual([a.event_id]);
        expect(await world.state(a.event_id)).toMatchObject({ outcome: "refused", status, dead: false, published: false });
        expect((await world.state(b.event_id)).attempts).toBe(0);
      });
    }

    it("treats a 202 that does not echo the event as a contract violation to retry", async () => {
      const a = event(randomUUID());
      await world.append(a);
      script = () => ({ status: 202, body: { event_id: randomUUID(), accepted: true, first_delivery: true } });
      const r = await relay().runOnce();
      expect(r.ok && r.value).toMatchObject({ retried: 1, delivered: 0 });
      expect(await world.state(a.event_id)).toMatchObject({ outcome: "retry", status: 202, published: false });
    });

    it("rejects unknown types and invalid envelopes locally, without calling Core", async () => {
      const unknown = { ...event(randomUUID()), event_type: "trust.other.changed" };
      const bad = event(randomUUID());
      const invalid = { ...bad, envelope: { ...(bad.envelope as Record<string, unknown>), payload: { grants_permissions: true } } };
      await world.append(unknown);
      await world.append(invalid);
      const r = await relay().runOnce();
      expect(r.ok && r.value).toMatchObject({ rejected: 2, dead: 2 });
      expect(seen).toHaveLength(0);
      expect(await world.state(unknown.event_id)).toMatchObject({ dead: true, outcome: "rejected", status: null });
    });

    it("treats an unreachable Core as a retry", async () => {
      const a = event(randomUUID());
      await world.append(a);
      const r = await createOutboxRelay({
        store: world.store,
        core: createCoreEventsClient({ baseUrl: "http://127.0.0.1:1", serviceToken: "t" }),
        now,
      }).runOnce();
      expect(r.ok && r.value).toMatchObject({ retried: 1 });
      expect(await world.state(a.event_id)).toMatchObject({ outcome: "retry", status: null, dead: false });
    });

    it("caps one run at maxEventsPerRun", async () => {
      for (let i = 0; i < 5; i += 1) await world.append(event(randomUUID()));
      const r = await relay({ batchSize: 2, maxEventsPerRun: 3 }).runOnce();
      expect(r.ok && r.value).toMatchObject({ delivered: 3 });
      const rest = await relay({ batchSize: 2, maxEventsPerRun: 3 }).runOnce();
      expect(rest.ok && rest.value).toMatchObject({ delivered: 2 });
    });

    it("is exclusive: a second run while one holds the lock reports busy and sends nothing", async () => {
      await world.append(event(randomUUID()));
      const release = await world.holdLock();
      try {
        const r = await relay().runOnce();
        expect(r).toEqual({ ok: true, value: { status: "busy", delivered: 0, already_held: 0, retried: 0, refused: 0, rejected: 0, dead: 0, halted: false } });
        expect(seen).toHaveLength(0);
      } finally {
        await release();
      }
      const after = await relay().runOnce();
      expect(after.ok && after.value).toMatchObject({ status: "ran", delivered: 1 });
    });
  });
}
