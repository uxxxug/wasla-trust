/**
 * الغرض: ما لا يُثبَتُ إلّا على PostgreSQL حقيقيّ لهجرةِ `0008`: أنَّ القاعدةَ ترفضُ حذفَ سجلِّ التسليمِ وإحياءَ
 *   الميّتِ وتعديلَ المسلَّمِ وقفزَ المحاولاتِ والرجوعَ بالزمن والتفريغ، وأنَّ `seq` لا يُكتَبُ يدويّاً — ثمَّ أمرُ
 *   التشغيلِ `ops:outbox-relay` من أوّلِه إلى آخرِه أمامَ Core وهميّ (ومنه رفضُه حين لا يقبلُ Core المثبَّتُ `trust.*`).
 * الحالة: منفَّذ. يُتخطّى بلا `DATABASE_URL`؛ وظيفةُ CI «Verify against PostgreSQL» تجعلُ الغيابَ فشلاً.
 */
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { verificationChangedEvent } from "../../src/events/trust-verification.js";
import { outboxRelayMain } from "../../src/ops/outbox-relay.js";
import { writeTrustOutbox } from "../../src/verification/contact-pg.js";
import { DATABASE_URL, scratchSchema, type Scratch } from "./harness.js";

const AT = "2026-12-13T03:00:00.000Z";
const ev = () =>
  verificationChangedEvent({ account_id: randomUUID(), previous: "none", level: "contact_verified", cause: { case_id: randomUUID(), kind: "identity", action: "approve" }, at: AT });

describe.skipIf(!DATABASE_URL)("trust_outbox_delivery integrity and the ops command [postgres]", () => {
  let scratch: Scratch;
  let c: pg.Client;
  let server: Server;
  let coreUrl = "";
  const posted: string[] = [];

  beforeAll(async () => {
    scratch = await scratchSchema();
    c = scratch.client;
    server = createServer((req, res) => {
      let raw = "";
      req.on("data", (d) => (raw += d));
      req.on("end", () => {
        const body = JSON.parse(raw) as { event_id: string };
        posted.push(body.event_id);
        res.writeHead(req.headers.authorization === "Bearer ops-token" ? 202 : 401, { "content-type": "application/json" });
        res.end(JSON.stringify({ event_id: body.event_id, accepted: true, first_delivery: true }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    coreUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await scratch?.close();
  });

  async function rejects(sql: string, params: unknown[], message: RegExp) {
    await c.query("savepoint s");
    await expect(c.query(sql, params)).rejects.toThrow(message);
    await c.query("rollback to savepoint s");
  }

  it("seq is generated and ordered, never written by hand", async () => {
    const a = ev();
    const b = ev();
    await writeTrustOutbox(c as unknown as Parameters<typeof writeTrustOutbox>[0], [a, b]);
    const { rows } = await c.query<{ seq: string }>("select seq from trust_outbox where event_id = any($1::uuid[]) order by seq", [[a.event_id, b.event_id]]);
    expect(Number(rows[1]!.seq)).toBeGreaterThan(Number(rows[0]!.seq));
    await c.query("begin");
    await rejects("update trust_outbox set seq = 1 where event_id = $1::uuid", [a.event_id], /seq|generated/i);
    await c.query("rollback");
  });

  it("delivery rows: attempts +1 only, forward in time, dead and delivered are final, no delete, no truncate", async () => {
    const live = ev();
    const dead = ev();
    const done = ev();
    await writeTrustOutbox(c as unknown as Parameters<typeof writeTrustOutbox>[0], [live, dead, done]);
    const ins = `insert into trust_outbox_delivery (event_id, attempts, last_attempt_at, next_attempt_at, last_outcome, last_status, dead_at) values ($1::uuid, 1, $2, $3, $4, $5, $6)`;
    await c.query(ins, [live.event_id, AT, "2026-12-13T03:01:00Z", "retry", 503, null]);
    await c.query(ins, [dead.event_id, AT, null, "rejected", 400, AT]);
    await c.query(ins, [done.event_id, AT, null, "delivered", 202, null]);
    await c.query("begin");
    await rejects("update trust_outbox_delivery set attempts = 3 where event_id = $1::uuid", [live.event_id], /exactly one/);
    await rejects("update trust_outbox_delivery set attempts = 2, last_attempt_at = '2026-12-13T02:00:00Z' where event_id = $1::uuid", [live.event_id], /forward in time/);
    await rejects("update trust_outbox_delivery set attempts = 2, dead_at = null, next_attempt_at = now(), last_outcome = 'retry' where event_id = $1::uuid", [dead.event_id], /dead event is final/);
    await rejects("update trust_outbox_delivery set attempts = 2, last_outcome = 'retry', next_attempt_at = now() where event_id = $1::uuid", [done.event_id], /delivered event is final/);
    await rejects("delete from trust_outbox_delivery where event_id = $1::uuid", [live.event_id], /never deleted/);
    // منذ `0009` يُرفَضُ `truncate` البسيطُ أوّلاً بالمفتاحِ الأجنبيِّ من `trust_outbox_requeue`؛ و`cascade` يتجاوزُه
    // فيبلغُ المشغّلَ نفسَه (كما في `trust_outbox`، `tests/pg/contact-integrity.test.ts`).
    await rejects("truncate trust_outbox_delivery", [], /foreign key/);
    await rejects("truncate trust_outbox_delivery cascade", [], /append-only/);
    // قيودُ الشكل: الميّتُ بلا موعد، والحيُّ غيرُ المسلَّمِ له موعد، والمسلَّمُ بلا موعدٍ ولا موت.
    await rejects(ins, [randomUUID(), AT, null, "retry", 503, null], /check|foreign key/i);
    const other = ev();
    await writeTrustOutbox(c as unknown as Parameters<typeof writeTrustOutbox>[0], [other]);
    await rejects(ins, [other.event_id, AT, null, "retry", 503, null], /check/i);
    await rejects(ins, [other.event_id, AT, "2026-12-13T03:01:00Z", "rejected", 400, AT], /check/i);
    await rejects(ins, [other.event_id, AT, null, "delivered", 202, AT], /check/i);
    await c.query("rollback");
    const ok = await c.query("update trust_outbox_delivery set attempts = 2, last_attempt_at = '2026-12-13T03:01:00Z' where event_id = $1::uuid", [live.event_id]);
    expect(ok.rowCount).toBe(1);
  });

  it("ops:outbox-relay is disabled by default, refuses on/without-ingress and bad config, then delivers when admitted", async () => {
    const out: string[] = [];
    const errs: string[] = [];
    const io = { out: (l: string) => out.push(l), errOut: (l: string) => errs.push(l), poolExtra: { options: `-c search_path=${scratch.schema},public` } };
    const on = { DATABASE_URL, TRUST_OUTBOX_RELAY: "on", TRUST_CORE_EVENTS_URL: coreUrl, TRUST_CORE_SERVICE_TOKEN: "ops-token" };

    expect(await outboxRelayMain({ DATABASE_URL }, io)).toBe(0);
    expect(JSON.parse(out.pop()!)).toEqual({ status: "disabled" });
    // Core مثبَّتٌ لا يقبلُ trust.* ⇒ رفض (افتراضيُّه مرآةُ التثبيت، وهو منذ 0453cb3 يقبل).
    expect(await outboxRelayMain(on, { ...io, ingressAdmitted: false })).toBe(2);
    expect(errs.pop()).toMatch(/does not admit producer wasla-trust/);
    expect(await outboxRelayMain({ ...on, TRUST_CORE_SERVICE_TOKEN: "" }, { ...io, ingressAdmitted: true })).toBe(2);
    expect(await outboxRelayMain({ ...on, TRUST_OUTBOX_RELAY: "yes" }, { ...io, ingressAdmitted: true })).toBe(2);
    expect(await outboxRelayMain({ ...on, DATABASE_URL: undefined }, { ...io, ingressAdmitted: true })).toBe(2);
    expect(posted).toHaveLength(0);

    // اعتمادٌ يرفضُه Core ⇒ رمزُ 3 ويتوقّفُ الدور.
    expect(await outboxRelayMain({ ...on, TRUST_CORE_SERVICE_TOKEN: "wrong" }, { ...io, ingressAdmitted: true, now: () => new Date("2026-12-13T04:00:00Z") })).toBe(3);
    expect(JSON.parse(out.pop()!)).toMatchObject({ status: "ran", refused: 1, halted: true });
    expect(posted).toHaveLength(1);

    posted.length = 0;
    expect(await outboxRelayMain(on, { ...io, now: () => new Date("2026-12-13T05:00:00Z") })).toBe(0);
    const summary = JSON.parse(out.pop()!) as Record<string, unknown>;
    expect(summary).toMatchObject({ status: "ran", halted: false, refused: 0 });
    const { rows } = await c.query<{ n: number }>("select count(*)::int as n from trust_outbox where published_at is null");
    // كلُّ مستحقٍّ سُلِّم. يبقى غيرَ منشورٍ اثنان فقط، وكلاهما أُدرِجَ يدويّاً في الاختبارِ السابق: الميّت، و«المسلَّمُ»
    // الذي لم يُختَم (الناقلُ نفسُه يختمُ في معاملةِ التسجيلِ ذاتِها، فلا ينشأُ هذا منه) — ولا يُعادُ إرسالُ أيٍّ منهما.
    expect(rows[0]!.n).toBe(2);
    expect(posted.length).toBe(summary.delivered);
  });

  it("fails with 1 when the database is unreachable", async () => {
    const errs: string[] = [];
    const code = await outboxRelayMain(
      { DATABASE_URL: "postgres://nobody@127.0.0.1:1/none", TRUST_OUTBOX_RELAY: "on", TRUST_CORE_EVENTS_URL: coreUrl, TRUST_CORE_SERVICE_TOKEN: "ops-token" },
      { ingressAdmitted: true, out: () => undefined, errOut: (l) => errs.push(l) },
    );
    expect(code).toBe(1);
    expect(errs[0]).toMatch(/unavailable/);
  });
});
