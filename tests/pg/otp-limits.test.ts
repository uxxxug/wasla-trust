/**
 * الغرض: إثباتُ F-16 (حدودُ إصدارِ OTP متعدّدةُ المستويات) وF-17 (حارسُ `truncate`) على PostgreSQL حقيقيّ — لا محاكاة:
 *   حسابٌ لا يستنفدُ حصّةَ غيرِه، والسقفُ العامُّ للوجهةِ قائم، وحدُّ الحسابِ عبرَ الوجهات، والتزامنُ من نسختَين
 *   مستقلّتَين من الخدمة (مجمّعا اتّصالٍ منفصلان)، وحدُّ المصدرِ وغيابُ إشارتِه وتغيّرُها، والتهدئةُ المتصاعدة،
 *   وسجلُّ التدقيقِ بلا بياناتٍ زائدة، والجوابُ الموحّد. ثمّ إثباتُ أنّ القيمَ الافتراضيّةَ (سلوكُ الإنتاجِ القائم)
 *   لا تزالُ تسمحُ بالهجومِ الأصليّ — فالإغلاقُ يحتاجُ قيماً يعتمدُها المالك (DEC-06).
 * الحالة: منفَّذ. يُتخطّى بلا `DATABASE_URL`؛ وظيفةُ CI «Verify against PostgreSQL» تجعلُ الغيابَ فشلاً.
 *
 * القيمُ هنا **قيمُ اختبارٍ صريحة** لإثباتِ البنية، لا توصيةٌ إنتاجيّة.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { DATABASE_URL, scratchSchema, type Scratch } from "./harness.js";
import { createPgTrustStore } from "../../src/trust/store/pg.js";
import { createAccountService } from "../../src/trust/accounts.js";
import { createPgVerificationStore } from "../../src/verification/store-pg.js";
import { createVerificationService } from "../../src/verification/service.js";
import {
  createContactService,
  createFakeOtpSender,
  OTP_ISSUE_LIMITS_DEFAULT,
  type ContactService,
  type FakeOtpSender,
  type OtpIssueLimits,
} from "../../src/verification/contact.js";
import { createPgContactStore, writeTrustOutbox } from "../../src/verification/contact-pg.js";
import { verificationChangedEvent } from "../../src/events/trust-verification.js";
import { T0 } from "../helpers.js";

const SECRET = "test-otp-secret-0123456789abcdef0123456789";

/** قيمُ اختبار: الزوجُ 2، والسقفُ العامُّ 6 (يتّسعُ لثلاثةِ حساباتٍ كاملة)، والحسابُ عبرَ الوجهات 4. */
const TEST_LIMITS: OtpIssueLimits = {
  ...OTP_ISSUE_LIMITS_DEFAULT,
  perDestination: 6,
  perAccountDestination: 2,
  perAccount: 4,
};

describe.skipIf(!DATABASE_URL)("OTP issue limits — F-16 / F-17 [postgres]", () => {
  let scratch: Scratch;
  let poolA: pg.Pool;
  let poolB: pg.Pool;
  const clock = { at: T0 };
  let accounts: ReturnType<typeof createAccountService>;

  const pgOptions = () => ({ connectionString: DATABASE_URL, options: `-c search_path=${scratch.schema},public`, max: 8 });

  /** نسخةٌ مستقلّةٌ من الخدمة: مجمّعٌ ومخزنٌ ومنفذُ إرسالٍ خاصّةٌ بها — الحالةُ المشتركةُ في القاعدةِ وحدَها. */
  function instance(pool: pg.Pool, limits: OtpIssueLimits): { contact: ContactService; email: FakeOtpSender } {
    const trustStore = createPgTrustStore(pool, { now: () => clock.at });
    const verification = createVerificationService({
      store: createPgVerificationStore(pool, { writeOutbox: writeTrustOutbox }),
      provider: null,
      now: () => clock.at,
      accountRole: async (id) => {
        const found = await trustStore.accountById(id);
        return !found.ok || found.value === null ? null : { role: found.value.role, active: found.value.status === "active" };
      },
      onLevelChange: (change) => [verificationChangedEvent(change)],
    });
    const email = createFakeOtpSender("email");
    const contact = createContactService({ store: createPgContactStore(pool), verification, senders: { email, sms: null }, secret: SECRET, now: () => clock.at, limits });
    return { contact, email };
  }

  async function account(): Promise<string> {
    const reg = await accounts.register({ email: `l-${randomUUID().slice(0, 12)}@example.com`, password: "a-long-enough-password" });
    if (!reg.ok) throw new Error(reg.error);
    return reg.value.account.account_id;
  }
  const dest = () => `n-${randomUUID().slice(0, 10)}@example.net`;
  const issue = (svc: ContactService, acc: string, destination: string, client?: string | null) =>
    svc.issue(acc, { channel: "email", destination }, client === undefined ? undefined : { client });
  const issuedRows = async (destination: string) =>
    Number((await poolA.query("select count(*)::int as n from trust_contact_otp where destination = $1", [destination])).rows[0].n);

  beforeAll(async () => {
    scratch = await scratchSchema();
    poolA = new pg.Pool(pgOptions());
    poolB = new pg.Pool(pgOptions());
    accounts = createAccountService({ store: createPgTrustStore(poolA, { now: () => clock.at }), now: () => clock.at, deliverRecovery: () => undefined });
  });
  afterAll(async () => {
    await poolA?.end();
    await poolB?.end();
    await scratch?.close();
  });

  it("regression — with today's default values the original F-16 attack still works (closing needs owner-approved values)", async () => {
    clock.at = new Date(T0.getTime() + 0);
    const { contact } = instance(poolA, OTP_ISSUE_LIMITS_DEFAULT);
    const [attacker, victim] = [await account(), await account()];
    const number = dest();
    for (let i = 0; i < 5; i++) expect((await issue(contact, attacker, number)).ok).toBe(true);
    const blocked = await issue(contact, victim, number);
    expect(blocked).toEqual({ ok: false, error: { code: "RATE_LIMITED" } });
  });

  it("A sends to B's destination: A stops at its pair limit and cannot exhaust B's quota", async () => {
    clock.at = new Date(T0.getTime() + 2 * 3600_000);
    const { contact } = instance(poolA, TEST_LIMITS);
    const [a, b] = [await account(), await account()];
    const number = dest();
    expect((await issue(contact, a, number)).ok).toBe(true);
    expect((await issue(contact, a, number)).ok).toBe(true);
    for (let i = 0; i < 5; i++) expect(await issue(contact, a, number)).toEqual({ ok: false, error: { code: "RATE_LIMITED" } });
    expect((await issue(contact, b, number)).ok).toBe(true);
    expect((await issue(contact, b, number)).ok).toBe(true);
    expect(await issuedRows(number)).toBe(4);
  });

  it("several accounts on one destination: each has its own pair limit, then the global destination cap holds — same response either way", async () => {
    clock.at = new Date(T0.getTime() + 4 * 3600_000);
    const { contact } = instance(poolA, TEST_LIMITS);
    const number = dest();
    const accs = [await account(), await account(), await account(), await account()];
    for (const acc of accs.slice(0, 3)) {
      expect((await issue(contact, acc, number)).ok).toBe(true);
      expect((await issue(contact, acc, number)).ok).toBe(true);
    }
    const ownLimit = await issue(contact, accs[0]!, number); // حدُّ الزوج
    const globalCap = await issue(contact, accs[3]!, number); // السقفُ العامّ — حسابٌ لم يطلب قطّ
    expect(globalCap).toEqual({ ok: false, error: { code: "RATE_LIMITED" } });
    expect(JSON.stringify(globalCap)).toBe(JSON.stringify(ownLimit));
    expect(await issuedRows(number)).toBe(6);
  });

  it("an account rotating destinations hits its cross-destination limit", async () => {
    clock.at = new Date(T0.getTime() + 6 * 3600_000);
    const { contact } = instance(poolA, TEST_LIMITS);
    const acc = await account();
    for (let i = 0; i < 4; i++) expect((await issue(contact, acc, dest())).ok).toBe(true);
    expect(await issue(contact, acc, dest())).toEqual({ ok: false, error: { code: "RATE_LIMITED" } });
    const tiers = (await createPgContactStore(poolA).limitEvents!(acc));
    expect(tiers.ok && tiers.value.map((e) => e.tier)).toEqual(["account"]);
  });

  it("concurrency across two service instances: 40 parallel requests from one account never exceed its pair limit", async () => {
    clock.at = new Date(T0.getTime() + 8 * 3600_000);
    const one = instance(poolA, TEST_LIMITS);
    const two = instance(poolB, TEST_LIMITS);
    const acc = await account();
    const number = dest();
    const results = await Promise.all(Array.from({ length: 40 }, (_, i) => issue(i % 2 === 0 ? one.contact : two.contact, acc, number)));
    expect(results.filter((r) => r.ok)).toHaveLength(2);
    expect(results.filter((r) => !r.ok).every((r) => !r.ok && r.error.code === "RATE_LIMITED")).toBe(true);
    expect(await issuedRows(number)).toBe(2);
    // رمزٌ حيٌّ واحدٌ فقط للقناة (الفهرسُ الجزئيّ + الإلغاءُ تحتَ القفل).
    const live = await poolA.query("select count(*)::int as n from trust_contact_otp where account_id = $1 and consumed_at is null and voided_at is null", [acc]);
    expect(live.rows[0].n).toBe(1);
  });

  it("concurrency across instances and accounts: 8 accounts × 3 parallel requests on one destination stop at the global cap, none above its pair limit", async () => {
    clock.at = new Date(T0.getTime() + 10 * 3600_000);
    const one = instance(poolA, TEST_LIMITS);
    const two = instance(poolB, TEST_LIMITS);
    const number = dest();
    const accs = await Promise.all(Array.from({ length: 8 }, () => account()));
    const results = await Promise.all(accs.flatMap((acc, i) => [0, 1, 2].map((k) => issue((i + k) % 2 === 0 ? one.contact : two.contact, acc, number))));
    expect(results.filter((r) => r.ok)).toHaveLength(6);
    expect(await issuedRows(number)).toBe(6);
    const per = await poolA.query("select account_id, count(*)::int as n from trust_contact_otp where destination = $1 group by account_id", [number]);
    expect(Math.max(...per.rows.map((r: { n: number }) => r.n))).toBeLessThanOrEqual(2);
  });

  it("source limit: keyed hash only, applies across accounts and destinations; absent signal skips only this tier; a changed source is a different source", async () => {
    clock.at = new Date(T0.getTime() + 12 * 3600_000);
    const limits: OtpIssueLimits = { ...TEST_LIMITS, perSource: 3 };
    const { contact } = instance(poolA, limits);
    const ip = "203.0.113.7";
    for (let i = 0; i < 3; i++) expect((await issue(contact, await account(), dest(), ip)).ok).toBe(true);
    expect(await issue(contact, await account(), dest(), ip)).toEqual({ ok: false, error: { code: "RATE_LIMITED" } });
    // غيابُ الإشارة: حدُّ المصدرِ وحدَه يُتخطّى، والبقيّةُ قائمة.
    expect((await issue(contact, await account(), dest(), null)).ok).toBe(true);
    // تغيّرُ المصدر (أو تزويرُه حيثُ لا وكيلَ موثوق): عدّادٌ آخر — لذا ليسَ المصدرُ عاملاً وحيداً.
    const rotating = await account();
    const number = dest();
    expect((await issue(contact, rotating, number, "198.51.100.1")).ok).toBe(true);
    expect((await issue(contact, rotating, number, "198.51.100.2")).ok).toBe(true);
    expect(await issue(contact, rotating, number, "198.51.100.3")).toEqual({ ok: false, error: { code: "RATE_LIMITED" } });
    const stored = await poolA.query("select source_hash from trust_otp_issue_source");
    expect(stored.rows.length).toBeGreaterThan(0);
    expect(JSON.stringify(stored.rows)).not.toContain("203.0.113");
    const cols = await poolA.query("select column_name from information_schema.columns where table_schema = $1 and table_name = 'trust_otp_issue_source' order by 1", [scratch.schema]);
    expect(cols.rows.map((r: { column_name: string }) => r.column_name)).toEqual(["created_at", "source_hash"]);
  });

  it("no source row is written when the source tier is disabled (data minimisation)", async () => {
    clock.at = new Date(T0.getTime() + 13 * 3600_000);
    const before = (await poolA.query("select count(*)::int as n from trust_otp_issue_source")).rows[0].n;
    const { contact } = instance(poolA, TEST_LIMITS);
    expect((await issue(contact, await account(), dest(), "192.0.2.10")).ok).toBe(true);
    expect((await poolA.query("select count(*)::int as n from trust_otp_issue_source")).rows[0].n).toBe(before);
  });

  it("escalating cooldown per (account, destination)", async () => {
    clock.at = new Date(T0.getTime() + 14 * 3600_000);
    const start = clock.at.getTime();
    const limits: OtpIssueLimits = { ...OTP_ISSUE_LIMITS_DEFAULT, perDestination: 10, perAccountChannel: 10, cooldown: { baseSeconds: 30, maxSeconds: 120 } };
    const { contact } = instance(poolA, limits);
    const acc = await account();
    const number = dest();
    const at = (s: number) => (clock.at = new Date(start + s * 1000));
    at(0);
    expect((await issue(contact, acc, number)).ok).toBe(true);
    at(10);
    expect(await issue(contact, acc, number)).toEqual({ ok: false, error: { code: "RATE_LIMITED" } });
    at(31);
    expect((await issue(contact, acc, number)).ok).toBe(true); // الثاني بعدَ 30
    at(31 + 59);
    expect((await issue(contact, acc, number)).ok).toBe(false); // الثالثُ يحتاجُ 60
    at(31 + 61);
    expect((await issue(contact, acc, number)).ok).toBe(true);
    at(92 + 119);
    expect((await issue(contact, acc, number)).ok).toBe(false); // الرابعُ يحتاجُ 120
    at(92 + 121);
    expect((await issue(contact, acc, number)).ok).toBe(true);
    at(213 + 121);
    expect((await issue(contact, acc, number)).ok).toBe(true); // السقفُ 120
    // وجهةٌ أخرى للحسابِ نفسِه لا تتأثّر.
    expect((await issue(contact, acc, dest())).ok).toBe(true);
  });

  it("audit trail of refusals: account, tier and time only — no destination, code or source; erased with the account", async () => {
    clock.at = new Date(T0.getTime() + 16 * 3600_000);
    const { contact } = instance(poolA, TEST_LIMITS);
    const acc = await account();
    const number = dest();
    await issue(contact, acc, number);
    await issue(contact, acc, number);
    await issue(contact, acc, number);
    const cols = await poolA.query("select column_name from information_schema.columns where table_schema = $1 and table_name = 'trust_otp_limit_event' order by 1", [scratch.schema]);
    expect(cols.rows.map((r: { column_name: string }) => r.column_name)).toEqual(["account_id", "created_at", "event_id", "tier"]);
    const rows = await poolA.query("select * from trust_otp_limit_event where account_id = $1", [acc]);
    expect(rows.rows.map((r: { tier: string }) => r.tier)).toEqual(["account_destination"]);
    expect(JSON.stringify(rows.rows)).not.toContain(number);
    const erased = await contact.erase(acc);
    expect(erased.ok).toBe(true);
    expect((await poolA.query("select count(*)::int as n from trust_otp_limit_event where account_id = $1", [acc])).rows[0].n).toBe(0);
  });

  it("no ownership leak: requesting a destination already verified by another account answers exactly like a fresh one", async () => {
    clock.at = new Date(T0.getTime() + 18 * 3600_000);
    const { contact, email } = instance(poolA, TEST_LIMITS);
    const [owner, other] = [await account(), await account()];
    const owned = dest();
    const first = await issue(contact, owner, owned);
    if (!first.ok) throw new Error("issue failed");
    expect((await contact.confirm(owner, { otp_id: first.value.otp_id, code: email.sent.at(-1)!.code })).ok).toBe(true);
    const onOwned = await issue(contact, other, owned);
    const onFresh = await issue(contact, other, dest());
    expect(onOwned.ok && onFresh.ok).toBe(true);
    if (!onOwned.ok || !onFresh.ok) return;
    expect(Object.keys(onOwned.value).sort()).toEqual(Object.keys(onFresh.value).sort());
    expect(Object.keys(onOwned.value).sort()).toEqual(["channel", "destination_hint", "expires_at", "otp_id"]);
  });

  it("refuses a configuration where the pair limit cannot protect others (pair >= destination cap)", () => {
    expect(() => instance(poolA, { ...TEST_LIMITS, perAccountDestination: 6 })).toThrow(/smaller than perDestination/);
  });

  // ── F-17 ──
  async function refused(sql: string): Promise<string> {
    try {
      await poolA.query(sql);
    } catch (error) {
      return (error as Error).message;
    }
    throw new Error(`statement was accepted: ${sql}`);
  }

  it("F-17: truncate is refused on trust_contact_otp (plain, cascade, and via trust_account cascade), cases, account audit and limit events", async () => {
    expect(await refused("truncate trust_contact_otp")).toMatch(/foreign key|never truncated/);
    expect(await refused("truncate trust_contact_otp cascade")).toContain("is never truncated");
    expect(await refused("truncate trust_account cascade")).toContain("is never truncated");
    expect(await refused("truncate trust_verification_case cascade")).toContain("trust_verification_case is never truncated");
    expect(await refused("truncate trust_account_audit")).toContain("trust_account_audit is never truncated");
    expect(await refused("truncate trust_otp_limit_event")).toContain("trust_otp_limit_event is never truncated");
    expect(Number((await poolA.query("select count(*) from trust_contact_otp")).rows[0].count)).toBeGreaterThan(0);
    // ما بقيَ مرفوضاً قبلَ F-17 ما زالَ مرفوضاً، وما بقيَ مسموحاً (محوُ صاحبِ البيانات) مسموح — اختبارُ `contact-integrity`.
    expect(await refused("delete from trust_contact_otp")).toContain("never deleted");
  });

  it("F-17 threat-model boundary: the table owner can still disable the trigger — the guard is not protection from the owner", async () => {
    const c = await poolA.connect();
    try {
      await c.query("begin");
      await c.query("alter table trust_otp_limit_event disable trigger trust_otp_limit_event_no_truncate");
      await c.query("truncate trust_otp_limit_event");
      await c.query("rollback");
    } finally {
      c.release();
    }
  });
});
