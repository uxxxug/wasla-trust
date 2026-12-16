/**
 * الغرض: ما لا يُثبَتُ إلّا على PostgreSQL حقيقيّ (TR-10): أنَّ القاعدةَ نفسَها ترفضُ إحياءَ رمزٍ مستهلَكٍ وتعديلَ
 *   تجزئتِه وقفزَ المحاولاتِ وحذفَه، وأنَّ `trust_outbox` إلحاقيّ، وأنَّ `trust_core_link` لا يقبلُ معرّفَ هويّةٍ من
 *   Core — ثمَّ أنَّ اعتمادَ القناةِ يكتبُ `trust.verification.changed` v1 في الصادرِ بمعاملةِ الانتقالِ نفسِها.
 * الحالة: منفَّذ. يُتخطّى بلا `DATABASE_URL`؛ وظيفةُ CI «Verify against PostgreSQL» تجعلُ الغيابَ فشلاً.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { DATABASE_URL, scratchSchema, type Scratch } from "./harness.js";
import { createPgTrustStore } from "../../src/trust/store/pg.js";
import { createAccountService } from "../../src/trust/accounts.js";
import { createPgVerificationStore } from "../../src/verification/store-pg.js";
import { createVerificationService } from "../../src/verification/service.js";
import { createContactService, createFakeOtpSender } from "../../src/verification/contact.js";
import { createPgContactStore, createPgCoreLinkStore, writeTrustOutbox } from "../../src/verification/contact-pg.js";
import { verificationChangedEvent, verificationChangedViolation } from "../../src/events/trust-verification.js";
import { T0 } from "../helpers.js";

const SECRET = "test-otp-secret-0123456789abcdef0123456789";

describe.skipIf(!DATABASE_URL)("contact channels and outbox [postgres]", () => {
  let scratch: Scratch;
  let pool: pg.Pool;
  const clock = { at: T0 };
  let world: ReturnType<typeof build>;

  function build() {
    const accounts = createPgTrustStore(pool, { now: () => clock.at });
    const accountService = createAccountService({ store: accounts, now: () => clock.at, deliverRecovery: () => undefined });
    const verification = createVerificationService({
      store: createPgVerificationStore(pool, { writeOutbox: writeTrustOutbox, onError: (e) => console.error("[pg]", (e as Error).message) }),
      provider: null,
      now: () => clock.at,
      accountRole: async (id) => {
        const found = await accounts.accountById(id);
        return !found.ok || found.value === null ? null : { role: found.value.role, active: found.value.status === "active" };
      },
      onLevelChange: (change) => [verificationChangedEvent(change)],
    });
    const email = createFakeOtpSender("email");
    const store = createPgContactStore(pool);
    const contact = createContactService({ store, verification, senders: { email, sms: null }, secret: SECRET, now: () => clock.at });
    return {
      verification,
      contact,
      email,
      async account(): Promise<string> {
        const reg = await accountService.register({ email: `c-${randomUUID().slice(0, 12)}@example.com`, password: "a-long-enough-password" });
        if (!reg.ok) throw new Error(reg.error);
        return reg.value.account.account_id;
      },
    };
  }

  async function refused(sql: string, params: unknown[] = []): Promise<string> {
    try {
      await pool.query(sql, params);
    } catch (error) {
      return (error as Error).message;
    }
    throw new Error(`statement was accepted: ${sql}`);
  }

  async function verified(): Promise<{ accountId: string; otpId: string }> {
    const accountId = await world.account();
    const issued = await world.contact.issue(accountId, { channel: "email", destination: `${accountId.slice(0, 8)}@example.com` });
    if (!issued.ok) throw new Error(JSON.stringify(issued.error));
    const confirmed = await world.contact.confirm(accountId, { otp_id: issued.value.otp_id, code: world.email.sent.at(-1)!.code });
    if (!confirmed.ok) throw new Error(JSON.stringify(confirmed.error));
    return { accountId, otpId: issued.value.otp_id };
  }

  beforeAll(async () => {
    scratch = await scratchSchema();
    pool = new pg.Pool({ connectionString: DATABASE_URL, options: `-c search_path=${scratch.schema},public`, max: 6 });
    world = build();
  });
  afterAll(async () => {
    await pool?.end();
    await scratch?.close();
  });

  it("writes trust.verification.changed v1 to trust_outbox in the transition's transaction, valid against the contract", async () => {
    const { accountId } = await verified();
    const { rows } = await pool.query("select event_type, version, entity_id, envelope, published_at from trust_outbox where entity_id = $1", [accountId]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ event_type: "trust.verification.changed", version: 1, entity_id: accountId, published_at: null });
    const envelope = rows[0].envelope;
    expect(verificationChangedViolation(envelope)).toBeNull();
    expect(envelope.payload).toMatchObject({ account_id: accountId, previous_level: "none", level: "contact_verified", grants_permissions: false });
    // لا وجهةَ ولا رمزَ في الحدث.
    expect(JSON.stringify(envelope)).not.toContain("@example.com");
  });

  it("refuses to revive, rewrite, skip attempts on or delete an OTP row", async () => {
    const { otpId } = await verified();
    expect(await refused("update trust_contact_otp set consumed_at = null, attempts = attempts + 1 where otp_id = $1", [otpId])).toContain("final");
    expect(await refused("delete from trust_contact_otp where otp_id = $1", [otpId])).toContain("never deleted");
    const accountId = await world.account();
    const issued = await world.contact.issue(accountId, { channel: "email", destination: `${accountId.slice(0, 8)}@example.org` });
    if (!issued.ok) throw new Error("issue failed");
    const live = issued.value.otp_id;
    expect(await refused("update trust_contact_otp set code_hash = repeat('0', 64) where otp_id = $1", [live])).toContain("immutable");
    expect(await refused("update trust_contact_otp set expires_at = expires_at + interval '1 day' where otp_id = $1", [live])).toContain("immutable");
    expect(await refused("update trust_contact_otp set attempts = attempts + 2 where otp_id = $1", [live])).toContain("exactly one");
    expect(await refused("update trust_contact_otp set consumed_at = now() where otp_id = $1", [live])).toContain("consumption is an attempt");
    // رمزٌ حيٌّ ثانٍ للقناةِ نفسِها مرفوضٌ بالفهرس.
    expect(
      await refused(
        `insert into trust_contact_otp (otp_id, account_id, channel, destination, destination_hash, destination_hint, code_hash, max_attempts, created_at, expires_at)
         values ($1, $2, 'email', 'x@example.com', repeat('a', 64), 'x***', repeat('b', 64), 5, now(), now() + interval '5 minutes')`,
        [randomUUID(), accountId],
      ),
    ).toContain("trust_contact_otp_one_live");
  });

  it("erases every destination of the account: live code voided, raw value and hash cleared, channels removed (F-13)", async () => {
    const { accountId, otpId } = await verified();
    // رمزٌ ثانٍ لوجهةٍ لم تُوثَّق قطّ — هذه بالضبط ما كانَ يبقى خاماً إلى الأبد.
    const pending = await world.contact.issue(accountId, { channel: "email", destination: `never-${accountId.slice(0, 6)}@example.net` });
    if (!pending.ok) throw new Error(JSON.stringify(pending.error));
    const erased = await world.contact.erase(accountId);
    expect(erased).toEqual({ ok: true, value: { channels: 1, codes: 2 } });
    const { rows } = await pool.query(
      "select otp_id::text as otp_id, destination, destination_hash, destination_hint, destination_erased_at, voided_at, consumed_at from trust_contact_otp where account_id = $1 order by created_at",
      [accountId],
    );
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      expect(r).toMatchObject({ destination: null, destination_hash: null, destination_hint: "[erased]" });
      expect(r.destination_erased_at).not.toBeNull();
    }
    expect(rows.find((r) => r.otp_id === otpId)!.consumed_at).not.toBeNull();
    expect(rows.find((r) => r.otp_id === pending.value.otp_id)!.voided_at).not.toBeNull();
    expect((await pool.query("select 1 from trust_contact_channel where account_id = $1", [accountId])).rows).toEqual([]);
    expect(await world.contact.exportChannels(accountId)).toEqual({ ok: true, value: [] });
    expect(JSON.stringify((await pool.query("select * from trust_contact_otp where account_id = $1", [accountId])).rows)).not.toContain("@example.");
    // متكرّرٌ بأمان، والممحوُّ نهائيّ، والحذفُ ما زالَ مرفوضاً.
    expect(await world.contact.erase(accountId)).toEqual({ ok: true, value: { channels: 0, codes: 0 } });
    expect(await refused("update trust_contact_otp set destination_hint = 'x***' where otp_id = $1", [otpId])).toContain("erased row is final");
    expect(await refused("delete from trust_contact_otp where otp_id = $1", [otpId])).toContain("never deleted");
  });

  it("erasure waits for an in-flight issue on the same account (F-13 ordering)", async () => {
    const accountId = await world.account();
    const holder = await pool.connect();
    try {
      await holder.query("begin");
      // القفلُ الذي يأخذُه الإصدار (contact-pg.ts issueOtp) — إصدارٌ جارٍ لم يُلتزَم بعد.
      await holder.query("select pg_advisory_xact_lock(hashtextextended('trust:otp:account:' || $1 || ':' || $2, 0))", [accountId, "phone"]);
      let settled = false;
      const erasing = world.contact.erase(accountId).then((r) => {
        settled = true;
        return r;
      });
      await new Promise((r) => setTimeout(r, 400));
      expect(settled).toBe(false);
      await holder.query("commit");
      expect((await erasing).ok).toBe(true);
    } finally {
      holder.release();
    }
  });

  it("erasure racing a new code never fails: the issue lock orders them (F-13)", async () => {
    for (let round = 0; round < 12; round++) {
      const accountId = await world.account();
      const first = await world.contact.issue(accountId, { channel: "email", destination: `r${round}-${accountId.slice(0, 6)}@example.org` });
      if (!first.ok) throw new Error(JSON.stringify(first.error));
      const [erased, again] = await Promise.all([
        world.contact.erase(accountId),
        world.contact.issue(accountId, { channel: "email", destination: `s${round}-${accountId.slice(0, 6)}@example.org` }),
      ]);
      expect(erased.ok).toBe(true);
      const { rows } = await pool.query(
        "select destination is null as gone, destination_erased_at is not null as stamped, consumed_at is null and voided_at is null as live from trust_contact_otp where account_id = $1",
        [accountId],
      );
      // كلُّ صفٍّ إمّا ممحوٌّ ونهائيّ، وإمّا رمزٌ صدرَ بعدَ المحوِ كاملاً (طلبٌ جديد) — لا نصفَ محو.
      for (const r of rows) expect(r.gone).toBe(r.stamped);
      expect(rows.filter((r) => r.stamped && r.live)).toEqual([]);
      expect(rows.filter((r) => !r.stamped).length).toBeLessThanOrEqual(again.ok ? 1 : 0);
    }
  });

  it("refuses erasure of a live code, erasure that touches anything else, and a half-erased row (F-13)", async () => {
    const accountId = await world.account();
    const issued = await world.contact.issue(accountId, { channel: "email", destination: `${accountId.slice(0, 8)}@example.com` });
    if (!issued.ok) throw new Error("issue failed");
    const live = issued.value.otp_id;
    const erase = "set destination = null, destination_hash = null, destination_hint = '[erased]', destination_erased_at = now()";
    expect(await refused(`update trust_contact_otp ${erase} where otp_id = $1`, [live])).toContain("only a consumed or voided code is erased");
    await pool.query("update trust_contact_otp set voided_at = now() where otp_id = $1", [live]);
    expect(await refused(`update trust_contact_otp ${erase}, code_hash = repeat('0', 64) where otp_id = $1`, [live])).toContain("nothing else");
    expect(await refused("update trust_contact_otp set destination = null, destination_erased_at = now(), destination_hint = '[erased]' where otp_id = $1", [live])).toContain("nothing else");
    expect(await refused("update trust_contact_otp set destination = null where otp_id = $1", [live])).toContain("immutable");
    await pool.query(`update trust_contact_otp ${erase} where otp_id = $1`, [live]);
  });

  it("keeps trust_outbox append-only except one published_at stamp", async () => {
    const { accountId } = await verified();
    const { rows } = await pool.query("select event_id::text as id from trust_outbox where entity_id = $1", [accountId]);
    const id = rows[0].id as string;
    expect(await refused("update trust_outbox set envelope = '{}'::jsonb where event_id = $1", [id])).toContain("immutable");
    expect(await refused("delete from trust_outbox where event_id = $1", [id])).toContain("append-only");
    // منذ `0008` يُرفَضُ `truncate` البسيطُ أوّلاً بالمفتاحِ الأجنبيِّ من `trust_outbox_delivery`؛ و`cascade` يتجاوزُ ذلك
    // فيبلغُ مشغّلَ الإلحاقيّةِ نفسَه — فكلاهما مرفوض، والمشغّلُ ما زالَ مختبَراً.
    expect(await refused("truncate trust_outbox")).toMatch(/append-only|foreign key/);
    expect(await refused("truncate trust_outbox cascade")).toContain("trust_outbox is append-only");
    await pool.query("update trust_outbox set published_at = now() where event_id = $1", [id]);
    expect(await refused("update trust_outbox set published_at = now() where event_id = $1", [id])).toContain("written once");
  });

  it("stores no CORE identity id in trust_core_link", async () => {
    const accountId = await world.account();
    const links = createPgCoreLinkStore(pool);
    const base = { account_id: accountId, status: "conflict" as const, channel: "email" as const, account_link_id: null, review_case_id: randomUUID(), case_read_at: null, updated_at: clock.at.toISOString() };
    expect((await links.put({ ...base, last_case: null })).ok).toBe(true);
    expect(
      await refused("update trust_core_link set last_case = $2::jsonb where account_id = $1", [accountId, JSON.stringify({ identity_id: randomUUID() })]),
    ).toContain("check constraint");
    expect(await refused("update trust_core_link set status = 'linked' where account_id = $1", [accountId])).toContain("check constraint");
    const { rows } = await pool.query(
      "select column_name from information_schema.columns where table_schema = $1 and table_name = 'trust_core_link' order by column_name",
      [scratch.schema],
    );
    expect(rows.map((r) => r.column_name)).not.toContain("identity_id");
  });
});
