/**
 * الغرض: إثباتُ ناقلِ الصادرِ أمامَ أعطالِ الشبكةِ الحقيقيّة (§9.3 من التوجيه، 2026-12-13)، على الذاكرةِ وPostgreSQL،
 *   أمامَ Core وهميٍّ عبرَ HTTP حقيقيٍّ **يزيلُ التكرارَ بـ`event_id`** كما يفعلُ Core (`POST /v1/events`، `natural(...)`):
 *
 * - **المهلة**: Core يقبلُ الاتّصالَ ولا يردّ ⇒ `AbortSignal.timeout` يقطعُ الطلب، `retry` بلا حالة، والتأجيلُ الأسّيُّ بالضبط.
 * - **ردٌّ متأخّرٌ بعدَ المهلة** (Core سجّلَ الحدثَ ثمّ تأخّر): Trust يعدُّها إعادة، والمحاولةُ التاليةُ يجيبُها Core بـ
 *   `first_delivery:false` ⇒ تسليمٌ واحدٌ في Core (at-least-once من Trust + إزالةُ التكرارِ في Core = أثرٌ واحد).
 * - **انقطاعُ الشبكة**: المقبسُ يُهدَمُ قبلَ الردّ ⇒ `retry`.
 * - **إعادةُ التوجيه**: `307` إلى مضيفٍ آخر لا يُتبَع (`redirect: "error"`) ⇒ رمزُ الخدمةِ لا يصلُ إلى المضيفِ الآخر.
 * - **`202` بجسمٍ غيرِ JSON** ⇒ خرقُ عقد، يُعاد.
 * - **الرسالةُ العالقة**: الناقلُ «يتعطّل» بعدَ أن قبلَ Core الحدثَ وقبلَ تسجيلِ التسليم ⇒ القفلُ يُفَكّ، والحدثُ غيرُ منشور،
 *   والدورُ التالي يرسلُه ثانيةً فيُختَمُ مرّةً واحدةً و`already_held: 1`.
 * - **Dead-letter وإعادةُ المعالجة** بعدَ مهلاتٍ متتالية: يموتُ عندَ `maxAttempts`، يحجبُ كيانَه وحدَه، يُعادُ بطلبِ مشغّلٍ مسمّى
 *   ثمّ يُسلَّمُ هو وما خلفَه بالترتيب.
 * - **`grants_permissions: false`**: كلُّ غلافٍ يصلُ إلى Core يحملُها `false`؛ وغلافٌ يدّعي `true` (أُدرِجَ خاماً متجاوزاً
 *   `writeTrustOutbox`) يُرفَضُ محلّيّاً ولا يُرسَل، والقاعدةُ ترفضُ تعديلَ غلافٍ قائم.
 * - **PostgreSQL**: عاملٌ مات وهو يحملُ القفلَ الاستشاريّ (`pg_terminate_backend`) لا يحجزُ الصادرَ إلى الأبد.
 *
 * التوقيع: Trust → Core يصادَقُ برمزِ خدمةٍ (`Authorization: Bearer`)، وCore يأخذُ المنتِجَ من الاعتمادِ لا من الجسم
 * (`ingress-http.ts` في CORE) — لا توقيعَ HMAC للغلافِ في عقدِ Core اليوم. توقيعُ HMAC مثبَتٌ في الاتّجاهِ الآخر
 * (Core → Trust، `src/events/receiver.ts`). هنا يُثبَتُ أنّ الرمزَ يُرسَلُ إلى Core وحدَه ولا يُخزَّن.
 * الحالة: منفَّذ. عالمُ PostgreSQL يُتخطّى بلا `DATABASE_URL` (و`TRUST_REQUIRE_DATABASE=1` يجعلُه فشلاً).
 */
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { verificationChangedEvent } from "../../src/events/trust-verification.js";
import {
  backoffMs,
  createCoreEventsClient,
  createMemoryOutboxRelayStore,
  createOutboxRelay,
  type OutboxRelayStore,
  type RelayLimits,
} from "../../src/events/outbox-relay.js";
import { createPgOutboxOps, createPgOutboxRelayStore } from "../../src/events/outbox-relay-pg.js";
import { evaluateOutboxHealth, memoryOutboxOps, type OutboxOpsStore } from "../../src/events/outbox-ops.js";
import { writeTrustOutbox } from "../../src/verification/contact-pg.js";
import type { OutboxEventInput } from "../../src/verification/store.js";
import { DATABASE_URL, scratchSchema, type Scratch } from "../pg/harness.js";

const TOKEN = "relay-resilience-service-token";
const TIMEOUT_MS = 150;

// ── Core وهميّ يزيلُ التكرار ─────────────────────────────────────────────────

type Action =
  | { kind: "accept" }
  | { kind: "status"; status: number; body?: unknown }
  | { kind: "hang" }
  | { kind: "late"; delayMs: number }
  | { kind: "reset" }
  | { kind: "redirect"; to: string }
  | { kind: "raw202"; text: string };
type Script = (envelope: Record<string, unknown>, nth: number) => Action;

let core: Server;
let coreUrl = "";
let other: Server;
let otherUrl = "";
let otherHits = 0;
let script: Script = () => ({ kind: "accept" });
/** ما سجّلَه Core فعلاً (مرّةً لكلِّ `event_id`) بترتيبِ أوّلِ قبول. */
const coreHeld: string[] = [];
const bodies: Record<string, unknown>[] = [];
const authorizations: (string | undefined)[] = [];
const nthOf = new Map<string, number>();

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function hold(eventId: string): boolean {
  if (coreHeld.includes(eventId)) return false;
  coreHeld.push(eventId);
  return true;
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json", connection: "close" });
  res.end(JSON.stringify(body));
}

beforeAll(async () => {
  // `connection: close` في كلِّ ردّ: مقبسُ keep-alive هدمَه اختبارٌ سابقٌ يجعلُ أوّلَ طلبٍ في الاختبارِ التالي `retry`
  // (سلوكٌ صحيحٌ للناقل، لكنّه يجعلُ الأعدادَ هنا غيرَ حتميّة).
  core = createServer(async (req, res) => {
    const envelope = JSON.parse(await readBody(req)) as Record<string, unknown>;
    const id = String(envelope.event_id);
    bodies.push(envelope);
    authorizations.push(req.headers.authorization);
    const nth = (nthOf.get(id) ?? 0) + 1;
    nthOf.set(id, nth);
    const action = script(envelope, nth);
    switch (action.kind) {
      case "accept":
        return json(res, 202, { event_id: id, accepted: true, first_delivery: hold(id) });
      case "status":
        return json(res, action.status, action.body ?? {});
      case "hang":
        return; // لا ردّ؛ يُغلَقُ في afterEach.
      case "late": {
        const first = hold(id); // Core سجّلَ الحدثَ قبلَ أن يردّ.
        setTimeout(() => {
          if (!res.destroyed) json(res, 202, { event_id: id, accepted: true, first_delivery: first });
        }, action.delayMs);
        return;
      }
      case "reset":
        req.socket.destroy();
        return;
      case "redirect":
        res.writeHead(307, { location: action.to, connection: "close" });
        res.end();
        return;
      case "raw202":
        res.writeHead(202, { "content-type": "text/plain", connection: "close" });
        res.end(action.text);
        return;
    }
  });
  other = createServer((req, res) => {
    otherHits += 1;
    authorizations.push(`other:${req.headers.authorization ?? ""}`);
    res.writeHead(202, { "content-type": "application/json" });
    res.end("{}");
  });
  await new Promise<void>((r) => core.listen(0, "127.0.0.1", r));
  await new Promise<void>((r) => other.listen(0, "127.0.0.1", r));
  coreUrl = `http://127.0.0.1:${(core.address() as AddressInfo).port}`;
  otherUrl = `http://127.0.0.1:${(other.address() as AddressInfo).port}`;
});
afterAll(async () => {
  core.closeAllConnections();
  other.closeAllConnections();
  await new Promise<void>((r) => core.close(() => r()));
  await new Promise<void>((r) => other.close(() => r()));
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
  readonly name: "memory" | "postgres";
  readonly store: OutboxRelayStore;
  readonly ops: OutboxOpsStore;
  append(event: OutboxEventInput): Promise<void>;
  state(eventId: string): Promise<State>;
  /** كلُّ ما يحفظُه المخزنُ عن الصادرِ نصّاً (للبحثِ عن تسريب). */
  dump(): Promise<string>;
  readonly pg?: { pool: pg.Pool; schema: string };
  close(): Promise<void>;
}

function memoryWorld(): World {
  const store = createMemoryOutboxRelayStore();
  return {
    name: "memory",
    store,
    ops: memoryOutboxOps(store),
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
    async dump() {
      return JSON.stringify([store.rows, [...store.deliveries.entries()], store.requeues]);
    },
    async close() {},
  };
}

async function pgWorld(): Promise<World> {
  const scratch: Scratch = await scratchSchema();
  const pool = new pg.Pool({ connectionString: DATABASE_URL, options: `-c search_path=${scratch.schema},public`, max: 4 });
  return {
    name: "postgres",
    store: createPgOutboxRelayStore(pool),
    ops: createPgOutboxOps(pool),
    pg: { pool, schema: scratch.schema },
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
        attempts: r.attempts === null || r.attempts === undefined ? 0 : Number(r.attempts),
        outcome: (r.last_outcome as string | null) ?? null,
        status: r.last_status === null || r.last_status === undefined ? null : Number(r.last_status),
        dead: r.dead_at !== null && r.dead_at !== undefined,
        next_attempt_at: r.next_attempt_at ? (r.next_attempt_at as Date).toISOString() : null,
      };
    },
    async dump() {
      const out: unknown[] = [];
      for (const t of ["trust_outbox", "trust_outbox_delivery", "trust_outbox_requeue"]) {
        out.push((await pool.query(`select row_to_json(x) as r from ${t} x`)).rows);
      }
      return JSON.stringify(out);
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
function event(account: string): OutboxEventInput {
  return verificationChangedEvent({
    account_id: account,
    previous: "none",
    level: "contact_verified",
    cause: { case_id: randomUUID(), kind: "identity", action: "approve" },
    at: new Date(T0).toISOString(),
  });
}

/** مخزنٌ يتعطّلُ في أوّلِ تسجيلٍ بعدَ أن يكونَ Core قد قبلَ الحدث (عاملٌ مات بينَ الردِّ والتسجيل). */
function crashOnFirstRecord(inner: OutboxRelayStore): OutboxRelayStore {
  let crashed = false;
  return {
    withRelayLock: (work) =>
      inner.withRelayLock((session) =>
        work({
          due: (now, limit) => session.due(now, limit),
          record: async (r) => {
            if (!crashed) {
              crashed = true;
              throw new Error("worker crashed after Core accepted the event");
            }
            return session.record(r);
          },
        }),
      ),
  };
}

for (const [name, make] of worlds) {
  describe.skipIf(make === null)(`outbox relay resilience (${name})`, () => {
    let world: World;
    let clock = T0;
    const now = () => new Date(clock);
    const relay = (limits: Partial<RelayLimits> = {}, store?: OutboxRelayStore, baseUrl = coreUrl) =>
      createOutboxRelay({
        store: store ?? world.store,
        core: createCoreEventsClient({ baseUrl, serviceToken: TOKEN, timeoutMs: TIMEOUT_MS }),
        now,
        limits,
      });

    beforeEach(async () => {
      world = await make!();
      clock = T0 + 60_000;
      script = () => ({ kind: "accept" });
      coreHeld.length = 0;
      bodies.length = 0;
      authorizations.length = 0;
      nthOf.clear();
      otherHits = 0;
    });
    afterEach(async () => {
      core.closeAllConnections();
      await world.close();
    });

    it("timeout: a Core that never answers is cut at timeoutMs, retried with exact backoff, then delivered once", async () => {
      const a = event(randomUUID());
      await world.append(a);
      script = (_e, nth) => (nth === 1 ? { kind: "hang" } : { kind: "accept" });
      const started = Date.now();
      const r = await relay().runOnce();
      const elapsed = Date.now() - started;
      expect(r.ok && r.value).toMatchObject({ status: "ran", retried: 1, delivered: 0, dead: 0 });
      expect(elapsed).toBeGreaterThanOrEqual(TIMEOUT_MS - 20);
      expect(elapsed).toBeLessThan(5_000);
      const s = await world.state(a.event_id);
      expect(s).toMatchObject({ outcome: "retry", status: null, attempts: 1, dead: false, published: false });
      expect(s.next_attempt_at).toBe(new Date(clock + backoffMs(1)).toISOString());
      // قبلَ موعدِه لا يُرسَل.
      const early = await relay().runOnce();
      expect(early.ok && early.value).toMatchObject({ delivered: 0, retried: 0 });
      expect(nthOf.get(a.event_id)).toBe(1);
      clock += backoffMs(1);
      const r2 = await relay().runOnce();
      expect(r2.ok && r2.value).toMatchObject({ delivered: 1, already_held: 0 });
      expect(await world.state(a.event_id)).toMatchObject({ outcome: "delivered", published: true, attempts: 2 });
      expect(coreHeld).toEqual([a.event_id]);
    });

    it("idempotency: Core records the event but answers after the timeout; the retry is first_delivery:false and Core holds it once", async () => {
      const a = event(randomUUID());
      await world.append(a);
      script = (_e, nth) => (nth === 1 ? { kind: "late", delayMs: TIMEOUT_MS * 3 } : { kind: "accept" });
      // على مُشغِّلٍ بطيءٍ (CI) قد تسقطُ المحاولةُ الأولى في جهةِ العميلِ قبلَ أن تبلغَ Core (مقبسُ keep-alive
      // قديم — الملاحظةُ في EVENTS §3.3). تلك إعادةٌ عاديّة وليست موضوعَ هذا الاختبار؛ نعيدُ حتّى يستلمَ Core
      // الطلبَ أوّلَ مرّة (حدٌّ أقصى 3)، ثمّ نتحقّقُ من عدمِ التكرارِ بدقّة.
      let attempts = 0;
      while (!nthOf.has(a.event_id) && attempts < 3) {
        if (attempts > 0) clock += backoffMs(attempts);
        const r = await relay().runOnce();
        attempts += 1;
        expect(r.ok && r.value).toMatchObject({ retried: 1, delivered: 0 });
      }
      expect(nthOf.get(a.event_id)).toBe(1);
      expect(coreHeld).toEqual([a.event_id]); // Core يحملُه رغمَ أنّ Trust لم يعلم.
      expect(await world.state(a.event_id)).toMatchObject({ outcome: "retry", published: false, attempts });
      clock += backoffMs(attempts);
      const r2 = await relay().runOnce();
      expect(r2.ok && r2.value).toMatchObject({ delivered: 1, already_held: 1 });
      expect(await world.state(a.event_id)).toMatchObject({ outcome: "delivered", published: true });
      expect(coreHeld).toEqual([a.event_id]);
      expect(nthOf.get(a.event_id)).toBe(2);
      // ولا يُرسَلُ بعدَ التسليم.
      clock += 24 * 3600_000;
      const r3 = await relay().runOnce();
      expect(r3.ok && r3.value).toMatchObject({ delivered: 0, retried: 0 });
      expect(nthOf.get(a.event_id)).toBe(2);
    });

    it("network failure: a socket torn down before the reply is a retry, and the entity's successor waits behind it", async () => {
      const account = randomUUID();
      const a = event(account);
      const b = event(account);
      await world.append(a);
      await world.append(b);
      script = (e, nth) => (e.event_id === a.event_id && nth === 1 ? { kind: "reset" } : { kind: "accept" });
      const r = await relay().runOnce();
      expect(r.ok && r.value).toMatchObject({ retried: 1, delivered: 0 });
      expect(await world.state(a.event_id)).toMatchObject({ outcome: "retry", status: null });
      expect(await world.state(b.event_id)).toMatchObject({ attempts: 0, published: false });
      expect(nthOf.get(b.event_id)).toBeUndefined();
      clock += backoffMs(1);
      const r2 = await relay().runOnce();
      expect(r2.ok && r2.value).toMatchObject({ delivered: 2 });
      expect(coreHeld).toEqual([a.event_id, b.event_id]);
    });

    it("signing/credential: the bearer goes to Core only, a redirect to another host is not followed, and nothing stores the token", async () => {
      const a = event(randomUUID());
      await world.append(a);
      script = (_e, nth) => (nth === 1 ? { kind: "redirect", to: `${otherUrl}/v1/events` } : { kind: "accept" });
      const r = await relay().runOnce();
      expect(r.ok && r.value).toMatchObject({ retried: 1, delivered: 0 });
      expect(otherHits).toBe(0);
      expect(await world.state(a.event_id)).toMatchObject({ outcome: "retry", status: null });
      clock += backoffMs(1);
      await relay().runOnce();
      expect(await world.state(a.event_id)).toMatchObject({ outcome: "delivered" });
      expect(authorizations.every((h) => h === `Bearer ${TOKEN}`)).toBe(true);
      expect(await world.dump()).not.toContain(TOKEN);
    });

    it("a 202 whose body is not JSON is a contract violation to retry, not a delivery", async () => {
      const a = event(randomUUID());
      await world.append(a);
      script = (_e, nth) => (nth === 1 ? { kind: "raw202", text: "accepted" } : { kind: "accept" });
      const r = await relay().runOnce();
      expect(r.ok && r.value).toMatchObject({ retried: 1, delivered: 0 });
      expect(await world.state(a.event_id)).toMatchObject({ outcome: "retry", status: 202, published: false });
    });

    it("stuck message: a worker that dies after Core accepted, before recording, frees the lock; the next run delivers it once", async () => {
      const a = event(randomUUID());
      const b = event(randomUUID());
      await world.append(a);
      await world.append(b);
      const crashed = await relay({}, crashOnFirstRecord(world.store)).runOnce();
      expect(crashed).toEqual({ ok: false, error: { code: "OUTBOX_STORE_FAILED" } });
      expect(coreHeld).toEqual([a.event_id]);
      expect(await world.state(a.event_id)).toMatchObject({ attempts: 0, published: false });
      // القفلُ لم يبقَ محجوزاً، والحدثُ لم يُفقَد ولم يُنشَرْ مرّتين.
      const next = await relay().runOnce();
      expect(next.ok && next.value).toMatchObject({ status: "ran", delivered: 2, already_held: 1 });
      expect(await world.state(a.event_id)).toMatchObject({ outcome: "delivered", published: true, attempts: 1 });
      expect(coreHeld).toEqual([a.event_id, b.event_id]);
      const status = await world.ops.status(now());
      expect(status.ok && status.value).toMatchObject({ pending: 0, dead: 0 });
    });

    it("dead-letter and reprocessing: repeated timeouts kill the head at maxAttempts, health fails, a named requeue delivers it and its successor in order", async () => {
      const account = randomUUID();
      const a = event(account);
      const b = event(account);
      const c = event(randomUUID());
      await world.append(a);
      await world.append(b);
      await world.append(c);
      let coreDown = true;
      script = (e) => (coreDown && e.event_id === a.event_id ? { kind: "hang" } : { kind: "accept" });
      const limits = { maxAttempts: 3 };
      for (let i = 1; i <= 3; i += 1) {
        const r = await relay(limits).runOnce();
        expect(r.ok).toBe(true);
        clock += backoffMs(i) + 1;
      }
      expect(await world.state(a.event_id)).toMatchObject({ dead: true, attempts: 3, outcome: "retry", published: false });
      expect(await world.state(b.event_id)).toMatchObject({ attempts: 0, published: false });
      expect(await world.state(c.event_id)).toMatchObject({ published: true }); // كيانٌ آخرُ لا يتأثّر.
      const st = await world.ops.status(now());
      expect(st.ok && st.value).toMatchObject({ dead: 1, blocked_behind_dead: 1 });
      expect(st.ok && evaluateOutboxHealth(st.value, now()).health).toBe("failing");
      // الميّتُ لا يُعادُ تلقائيّاً.
      clock += 24 * 3600_000;
      const idle = await relay(limits).runOnce();
      expect(idle.ok && idle.value).toMatchObject({ delivered: 0, retried: 0 });

      coreDown = false;
      const rq = await world.ops.requeue({ event_id: a.event_id, actor: "ops:resilience", reason: "Core timeout resolved", at: now() });
      expect(rq.ok).toBe(true);
      clock += 1000;
      const after = await relay(limits).runOnce();
      expect(after.ok && after.value).toMatchObject({ delivered: 2 });
      expect(coreHeld).toEqual([c.event_id, a.event_id, b.event_id]);
      const st2 = await world.ops.status(now());
      expect(st2.ok && st2.value).toMatchObject({ pending: 0, dead: 0, requeued: 0 });
    });

    it("grants_permissions: every envelope Core receives carries false", async () => {
      for (let i = 0; i < 3; i += 1) await world.append(event(randomUUID()));
      const r = await relay().runOnce();
      expect(r.ok && r.value).toMatchObject({ delivered: 3 });
      expect(bodies).toHaveLength(3);
      for (const body of bodies) {
        const payload = body.payload as Record<string, unknown>;
        expect(payload.grants_permissions).toBe(false);
        expect(body.producer).toBe("wasla-trust");
      }
    });

    if (name === "postgres") {
      it("[postgres] a raw row claiming grants_permissions:true is rejected locally and never sent; envelopes cannot be rewritten", async () => {
        const good = event(randomUUID());
        await world.append(good);
        const forged = event(randomUUID());
        const env = forged.envelope as Record<string, unknown>;
        const tampered = { ...env, payload: { ...(env.payload as Record<string, unknown>), grants_permissions: true } };
        const { pool } = world.pg!;
        await pool.query(
          `insert into trust_outbox (event_id, event_type, version, entity_id, occurred_at, envelope)
           values ($1::uuid, $2, $3, $4, $5::timestamptz, $6::jsonb)`,
          [forged.event_id, forged.event_type, forged.version, forged.entity_id, forged.occurred_at, JSON.stringify(tampered)],
        );
        await expect(
          pool.query(
            `update trust_outbox set envelope = jsonb_set(envelope, '{payload,grants_permissions}', 'true') where event_id = $1::uuid`,
            [good.event_id],
          ),
        ).rejects.toThrow(/immutable/);
        const r = await relay().runOnce();
        expect(r.ok && r.value).toMatchObject({ delivered: 1, rejected: 1, dead: 1 });
        expect(nthOf.get(forged.event_id)).toBeUndefined();
        expect(await world.state(forged.event_id)).toMatchObject({ dead: true, outcome: "rejected", status: null });
      });

      it("[postgres] a worker that died holding the advisory lock does not wedge the outbox", async () => {
        await world.append(event(randomUUID()));
        const { schema } = world.pg!;
        const holder = new pg.Client({ connectionString: DATABASE_URL, options: `-c search_path=${schema},public` });
        await holder.connect();
        holder.on("error", () => undefined);
        const pid = (await holder.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0]!.pid;
        await holder.query("select pg_advisory_lock(hashtextextended('trust:outbox-relay:' || current_schema(), 0))");
        const busy = await relay().runOnce();
        expect(busy.ok && busy.value).toMatchObject({ status: "busy" });
        const killer = new pg.Client({ connectionString: DATABASE_URL });
        await killer.connect();
        await killer.query("select pg_terminate_backend($1)", [pid]);
        await killer.end();
        await holder.end().catch(() => undefined);
        let ran: Awaited<ReturnType<ReturnType<typeof relay>["runOnce"]>> | null = null;
        for (let i = 0; i < 50; i += 1) {
          ran = await relay().runOnce();
          if (ran.ok && ran.value.status === "ran") break;
          await new Promise((res) => setTimeout(res, 20));
        }
        expect(ran!.ok && ran!.value).toMatchObject({ status: "ran", delivered: 1 });
      });
    }
  });
}
