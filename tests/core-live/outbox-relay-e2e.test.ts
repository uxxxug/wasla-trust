/**
 * الغرض: `trust.verification.changed` v1 **من أوّلِه إلى آخرِه** على مكوّناتٍ حقيقيّة، لا ظرفاً مبنيّاً باليد ولا مخزنَ ذاكرة:
 *   انتقالُ تحقّقٍ حقيقيٌّ في Trust (تسجيلُ حساب ⇒ رمزُ تواصل ⇒ تأكيدُه ⇒ `contact_verified`) على PostgreSQL ⇒ صفُّ
 *   `trust_outbox` في معاملةِ الانتقالِ نفسِها ⇒ أمرُ التشغيلِ `ops:outbox-relay` (`outboxRelayMain`) بمخزنِ PostgreSQL ⇒
 *   `POST /v1/events` على Core حقيقيّ عبرَ HTTP ⇒ صفُّ `inbound_event` في قاعدةِ Core يصيرُ `processed` بمُرسِلِ Core
 *   (`node dist/relay.js`). ثمَّ: دورٌ ثانٍ لا يرسلُ شيئاً، وإعادةُ الإرسالِ `first_delivery:false`، و**انقطاعُ Core**
 *   (وكيلُ TCP يملكُه الاختبارُ أمامَ Core الحقيقيّ يقطعُ كلَّ اتّصال) ⇒ `retry` بـ`unavailable` وموعدٍ لاحقٍ ولا شيءَ في Core،
 *   والحالةُ `degraded` ⇒ عودةُ Core ⇒ العاملُ المستمرُّ يسلّمُ كلَّ شيءٍ بلا تدخّل، والحالةُ `ok`.
 * الحالة: منفَّذ. بلا `CORE_LIVE_URL`/`CORE_LIVE_DATABASE_URL`/`CORE_LIVE_TRUST_DATABASE_URL` يُتخطّى، و`TRUST_REQUIRE_CORE_LIVE=1`
 *   (وظيفةُ CI «Verify against real Core») يجعلُ ذلك فشلاً. مخطّطٌ مؤقّتٌ في قاعدةِ Trust الحيّة، يُحذَفُ بعدَه.
 */
import { randomUUID } from "node:crypto";
import { createServer as createTcpServer, connect, type Server as TcpServer, type Socket } from "node:net";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAccountService } from "../../src/trust/accounts.js";
import { createPgTrustStore } from "../../src/trust/store/pg.js";
import { createPgVerificationStore } from "../../src/verification/store-pg.js";
import { createVerificationService } from "../../src/verification/service.js";
import { createDeterministicTestKycProvider } from "../../src/verification/kyc.js";
import { createContactService, createFakeOtpSender } from "../../src/verification/contact.js";
import { createPgContactStore, writeTrustOutbox } from "../../src/verification/contact-pg.js";
import { TRUST_VERIFICATION_CHANGED, verificationChangedEvent, verificationChangedViolation } from "../../src/events/trust-verification.js";
import { CORE_PIN_TRUST_EVENT_INGRESS, createCoreEventsClient, createOutboxRelay } from "../../src/events/outbox-relay.js";
import { createPgOutboxOps, createPgOutboxRelayStore } from "../../src/events/outbox-relay-pg.js";
import { evaluateOutboxHealth, runRelayWorker } from "../../src/events/outbox-ops.js";
import { outboxRelayMain } from "../../src/ops/outbox-relay.js";
import { loadMigrate } from "../pg/harness.js";

const CORE = process.env.CORE_LIVE_URL;
const SERVICE = process.env.CORE_LIVE_SERVICE_TOKEN;
const CORE_DB = process.env.CORE_LIVE_DATABASE_URL;
const TRUST_DB = process.env.CORE_LIVE_TRUST_DATABASE_URL;
const REQUIRED = process.env.TRUST_REQUIRE_CORE_LIVE === "1";
const LIVE = Boolean(CORE && SERVICE && CORE_DB && TRUST_DB) && CORE_PIN_TRUST_EVENT_INGRESS;

describe("real-Core outbox chain requirement", () => {
  it("is configured when the job requires it", () => {
    if (REQUIRED) expect(Boolean(CORE && SERVICE && CORE_DB && TRUST_DB), "TRUST_REQUIRE_CORE_LIVE=1 without CORE_LIVE_URL / SERVICE_TOKEN / DATABASE_URL / TRUST_DATABASE_URL").toBe(true);
    if (REQUIRED) expect(CORE_PIN_TRUST_EVENT_INGRESS, "the pinned Core must admit trust.* for this chain").toBe(true);
  });
});

function loopback(url: string, name: string): void {
  const host = new URL(url).hostname;
  if (host !== "127.0.0.1" && host !== "localhost") throw new Error(`refusing non-loopback ${name} ${host}`);
}

async function until<T>(what: string, probe: () => Promise<T | undefined>, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** وكيلُ TCP أمامَ Core: `up` يمرّرُ البايتاتِ كما هي، و`down` يقطعُ كلَّ اتّصالٍ فورَ قبولِه (Core «غيرُ متاح»). */
async function tcpProxy(target: URL): Promise<{ url: string; up: boolean; connections: number; close(): Promise<void> }> {
  const sockets = new Set<Socket>();
  const state = { url: "", up: true, connections: 0, close: async () => {} };
  const server: TcpServer = createTcpServer((client) => {
    state.connections += 1;
    sockets.add(client);
    client.on("close", () => sockets.delete(client));
    if (!state.up) return client.destroy();
    const upstream = connect(Number(target.port), target.hostname);
    sockets.add(upstream);
    upstream.on("close", () => sockets.delete(upstream));
    client.pipe(upstream).pipe(client);
    client.on("error", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  state.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  state.close = async () => {
    for (const s of sockets) s.destroy();
    await new Promise<void>((r) => server.close(() => r()));
  };
  return state;
}

describe.skipIf(!LIVE)("trust.verification.changed: real Trust transition → PostgreSQL outbox → relay → real Core", () => {
  const schema = `trust_e2e_${randomUUID().replace(/-/g, "").slice(0, 10)}`;
  let admin: pg.Client;
  let pool: pg.Pool;
  let coreDb: pg.Pool;
  let verify: () => Promise<{ account_id: string; event_id: string }>;
  const io = { out: (l: string) => outLines.push(l), errOut: (l: string) => errLines.push(l) };
  const outLines: string[] = [];
  const errLines: string[] = [];

  beforeAll(async () => {
    loopback(CORE!, "CORE_LIVE_URL");
    loopback(TRUST_DB!, "CORE_LIVE_TRUST_DATABASE_URL");
    loopback(CORE_DB!, "CORE_LIVE_DATABASE_URL");
    admin = new pg.Client({ connectionString: TRUST_DB });
    await admin.connect();
    await admin.query(`create schema ${schema}`);
    await admin.query(`set search_path to ${schema}, public`);
    await (await loadMigrate())(admin);
    pool = new pg.Pool({ connectionString: TRUST_DB, options: `-c search_path=${schema},public`, max: 4 });
    coreDb = new pg.Pool({ connectionString: CORE_DB, max: 2 });

    // تركيبُ `src/http/boot.ts` نفسُه: المخزنُ يكتبُ الصادرَ بمعاملةِ الانتقال، والحدثُ من `verificationChangedEvent`.
    const accountsStore = createPgTrustStore(pool);
    const accounts = createAccountService({ store: accountsStore, deliverRecovery: () => undefined });
    const verification = createVerificationService({
      store: createPgVerificationStore(pool, { writeOutbox: writeTrustOutbox }),
      provider: createDeterministicTestKycProvider(),
      accountRole: async (id) => {
        const found = await accountsStore.accountById(id);
        if (!found.ok || found.value === null) return null;
        return { role: found.value.role, active: found.value.status === "active" };
      },
      onLevelChange: (change) => [verificationChangedEvent(change)],
    });
    const email = createFakeOtpSender("email");
    const contact = createContactService({ store: createPgContactStore(pool), verification, senders: { email, sms: null }, secret: "core-live-e2e-otp-secret-0123456789abcdef" });
    verify = async () => {
      const reg = await accounts.register({ email: `e2e-${randomUUID().slice(0, 12)}@example.com`, password: "a-long-enough-password" });
      if (!reg.ok) throw new Error(`register failed: ${String(reg.error)}`);
      const account_id = reg.value.account.account_id;
      const otp = await contact.issue(account_id, { channel: "email", destination: `c-${randomUUID().slice(0, 8)}@example.com` });
      if (!otp.ok) throw new Error("otp issue failed");
      const confirmed = await contact.confirm(account_id, { otp_id: otp.value.otp_id, code: email.sent.at(-1)!.code });
      if (!confirmed.ok) throw new Error("otp confirm failed");
      const { rows } = await pool.query<{ event_id: string }>("select event_id from trust_outbox where entity_id = $1 order by seq", [account_id]);
      expect(rows).toHaveLength(1);
      return { account_id, event_id: rows[0]!.event_id };
    };
  });
  afterAll(async () => {
    await pool?.end();
    await coreDb?.end();
    if (admin) {
      await admin.query(`drop schema if exists ${schema} cascade`);
      await admin.end();
    }
  });

  const coreRow = async (eventId: string) =>
    (await coreDb.query<{ producer: string; event_type: string; entity_id: string; status: string; payload: Record<string, unknown> }>(
      "select producer, event_type, entity_id, status, payload from inbound_event where event_id = $1::uuid",
      [eventId],
    )).rows[0];

  it("a real verification transition reaches Core's inbound_event through the ops command, is processed, and is not resent", async () => {
    const { account_id, event_id } = await verify();
    const { rows } = await pool.query<{ envelope: Record<string, unknown>; published_at: Date | null }>("select envelope, published_at from trust_outbox where event_id = $1::uuid", [event_id]);
    expect(rows[0]!.published_at).toBeNull();
    expect(verificationChangedViolation(rows[0]!.envelope)).toBeNull();
    expect(rows[0]!.envelope).toMatchObject({ event_type: TRUST_VERIFICATION_CHANGED, producer: "wasla-trust", payload: { account_id, previous_level: "none", level: "contact_verified", grants_permissions: false } });
    expect(await coreRow(event_id)).toBeUndefined();

    const env = { DATABASE_URL: TRUST_DB, TRUST_OUTBOX_RELAY: "on", TRUST_CORE_EVENTS_URL: CORE, TRUST_CORE_SERVICE_TOKEN: SERVICE };
    const poolExtra = { options: `-c search_path=${schema},public` };
    expect(await outboxRelayMain(env, { ...io, poolExtra })).toBe(0);
    expect(JSON.parse(outLines.pop()!)).toEqual({ status: "ran", delivered: 1, already_held: 0, retried: 0, refused: 0, rejected: 0, dead: 0, halted: false });

    const stored = await coreRow(event_id);
    expect(stored).toMatchObject({ producer: "wasla-trust", event_type: TRUST_VERIFICATION_CHANGED, entity_id: account_id });
    expect(stored!.payload).toMatchObject({ account_id, level: "contact_verified", grants_permissions: false });
    // مُرسِلُ Core الداخليّ (`dist/relay.js`) يعالجُه.
    await until("Core to process the inbound event", async () => ((await coreRow(event_id))?.status === "processed" ? true : undefined));

    const delivery = await pool.query("select attempts, last_outcome, last_status from trust_outbox_delivery where event_id = $1::uuid", [event_id]);
    expect(delivery.rows).toEqual([{ attempts: 1, last_outcome: "delivered", last_status: 202 }]);
    expect((await pool.query("select published_at from trust_outbox where event_id = $1::uuid", [event_id])).rows[0].published_at).not.toBeNull();

    // دورٌ ثانٍ: لا شيءَ مستحقّ.
    expect(await outboxRelayMain(env, { ...io, poolExtra })).toBe(0);
    expect(JSON.parse(outLines.pop()!)).toMatchObject({ delivered: 0, retried: 0 });
    // إعادةُ الإرسالِ نفسِه: Core يعرفُه.
    const again = await createCoreEventsClient({ baseUrl: CORE!, serviceToken: SERVICE! }).submit(rows[0]!.envelope);
    expect(again).toEqual({ kind: "delivered", status: 202, first_delivery: false });
    expect((await coreDb.query("select count(*)::int as n from inbound_event where event_id = $1::uuid", [event_id])).rows[0].n).toBe(1);
    expect(errLines).toEqual([]);
  }, 60_000);

  it("survives a Core outage: retries as unavailable with nothing in Core, then the continuous worker delivers once Core is back", async () => {
    const proxy = await tcpProxy(new URL(CORE!));
    const ops = createPgOutboxOps(pool);
    const relay = createOutboxRelay({
      store: createPgOutboxRelayStore(pool),
      core: createCoreEventsClient({ baseUrl: proxy.url, serviceToken: SERVICE! }),
      // تأجيلٌ قصيرٌ كي لا ينتظرَ الاختبارُ 30 ثانية؛ المنطقُ نفسُه (التضاعفُ والسقفُ مختبَرانِ في conformance).
      limits: { baseBackoffMs: 400, maxBackoffMs: 800 },
    });
    const controller = new AbortController();
    try {
      proxy.up = false;
      const first = await verify();
      const second = await verify();
      const worker = runRelayWorker({ runOnce: () => relay.runOnce(), intervalMs: 200, signal: controller.signal });

      const failed = await until("both events to be retried as unavailable", async () => {
        const { rows } = await pool.query<{ event_id: string; last_outcome: string; last_status: number | null; next_attempt_at: Date | null; dead_at: Date | null }>(
          "select event_id, last_outcome, last_status, next_attempt_at, dead_at from trust_outbox_delivery where event_id = any($1::uuid[])",
          [[first.event_id, second.event_id]],
        );
        return rows.length === 2 ? rows : undefined;
      });
      for (const r of failed) expect(r).toMatchObject({ last_outcome: "retry", last_status: null, dead_at: null, next_attempt_at: expect.any(Date) });
      expect(proxy.connections).toBeGreaterThanOrEqual(2);
      expect(await coreRow(first.event_id)).toBeUndefined();
      expect(await coreRow(second.event_id)).toBeUndefined();
      const during = await ops.status(new Date());
      expect(during.ok && during.value).toMatchObject({ pending: 2, retrying: 2, dead: 0 });
      expect(during.ok && evaluateOutboxHealth(during.value, new Date()).health).toBe("degraded");

      proxy.up = true;
      await until("both events to be published", async () => {
        const { rows } = await pool.query<{ n: number }>("select count(*)::int as n from trust_outbox where event_id = any($1::uuid[]) and published_at is not null", [[first.event_id, second.event_id]]);
        return rows[0]!.n === 2 ? true : undefined;
      });
      for (const e of [first, second]) {
        expect(await coreRow(e.event_id)).toMatchObject({ producer: "wasla-trust", entity_id: e.account_id });
        await until("Core to process", async () => ((await coreRow(e.event_id))?.status === "processed" ? true : undefined));
      }
      const after = await ops.status(new Date());
      expect(after.ok && after.value).toMatchObject({ pending: 0, retrying: 0, dead: 0 });
      expect(after.ok && evaluateOutboxHealth(after.value, new Date()).health).toBe("ok");
      controller.abort();
      expect((await worker).runs).toBeGreaterThan(2);
    } finally {
      controller.abort();
      await proxy.close();
    }
  }, 60_000);
});
