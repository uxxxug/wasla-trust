/**
 * الغرض: F-16 بلا قاعدة — الحكمُ نفسُه في مخزنِ الذاكرة، وقراءةُ الحدودِ من البيئةِ (الافتراضيُّ سلوكُ الإنتاجِ القائم،
 *   والتهيئةُ التي لا تحمي مرفوضةٌ عندَ الإقلاع)، ومصدرُ الطلبِ عبرَ HTTP: رأسُ `x-forwarded-for` لا يُصدَّقُ إلّا خلفَ
 *   وكيلٍ معلَن، والجوابُ `429` واحدٌ أيّاً كانَ الحدّ. إثباتُ القاعدةِ والتزامن: tests/pg/otp-limits.test.ts.
 * الحالة: منفَّذ.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import { createTrustServer } from "../src/http/app.js";
import { nativeSessionAuthenticator, DevAuthRefused } from "../src/http/auth.js";
import { bootFromEnv } from "../src/http/boot.js";
import { createMemoryTrustStore } from "../src/trust/store/memory.js";
import { createAccountService } from "../src/trust/accounts.js";
import { createVerificationService } from "../src/verification/service.js";
import { createMemoryVerificationStore } from "../src/verification/store.js";
import {
  createContactService,
  createFakeOtpSender,
  createMemoryContactStore,
  OTP_ISSUE_LIMITS_DEFAULT,
  OTP_POLICY,
  otpIssueLimitsFromEnv,
  OtpLimitsRefused,
  otpLimitReached,
  type OtpIssueLimits,
} from "../src/verification/contact.js";
import { T0 } from "./helpers.js";

const SECRET = "test-otp-secret-0123456789abcdef0123456789";
const TEST_LIMITS: OtpIssueLimits = { ...OTP_ISSUE_LIMITS_DEFAULT, perDestination: 6, perAccountDestination: 2, perAccount: 4 };

function memoryService(limits: OtpIssueLimits, clock = { at: T0 }) {
  const verification = createVerificationService({ store: createMemoryVerificationStore(), provider: null, accountRole: async () => ({ role: "member", active: true }) });
  const store = createMemoryContactStore();
  const email = createFakeOtpSender("email");
  const contact = createContactService({ store, verification, senders: { email, sms: null }, secret: SECRET, now: () => clock.at, limits });
  return { contact, store, email };
}
const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";
const C = "00000000-0000-4000-8000-00000000000c";
const issue = (svc: ReturnType<typeof memoryService>["contact"], acc: string, destination: string, client?: string | null) =>
  svc.issue(acc, { channel: "email", destination }, client === undefined ? undefined : { client });

describe("F-16 limits — configuration", () => {
  it("defaults are exactly today's production behaviour; the new tiers are off until the owner sets values", () => {
    expect(OTP_ISSUE_LIMITS_DEFAULT).toEqual({
      windowMinutes: 60,
      perAccountChannel: OTP_POLICY.issuesPerAccountChannelPerHour,
      perDestination: OTP_POLICY.issuesPerDestinationPerHour,
      perAccountDestination: null,
      perAccount: null,
      perSource: null,
      cooldown: null,
    });
    expect(otpIssueLimitsFromEnv({})).toEqual(OTP_ISSUE_LIMITS_DEFAULT);
  });

  it("reads every tier from the environment", () => {
    expect(
      otpIssueLimitsFromEnv({
        TRUST_OTP_LIMIT_PER_DESTINATION: "9",
        TRUST_OTP_LIMIT_PER_ACCOUNT_CHANNEL: "4",
        TRUST_OTP_LIMIT_PER_ACCOUNT_DESTINATION: "3",
        TRUST_OTP_LIMIT_PER_ACCOUNT: "7",
        TRUST_OTP_LIMIT_PER_SOURCE: "11",
        TRUST_OTP_COOLDOWN_BASE_SECONDS: "20",
        TRUST_OTP_COOLDOWN_MAX_SECONDS: "300",
      }),
    ).toEqual({ windowMinutes: 60, perDestination: 9, perAccountChannel: 4, perAccountDestination: 3, perAccount: 7, perSource: 11, cooldown: { baseSeconds: 20, maxSeconds: 300 } });
  });

  it.each([
    [{ TRUST_OTP_LIMIT_PER_ACCOUNT_DESTINATION: "5" }, /smaller than perDestination/],
    [{ TRUST_OTP_LIMIT_PER_ACCOUNT: "0" }, /positive integer/],
    [{ TRUST_OTP_LIMIT_PER_SOURCE: "-1" }, /positive integer/],
    [{ TRUST_OTP_LIMIT_PER_DESTINATION: "2.5" }, /positive integer/],
    [{ TRUST_OTP_COOLDOWN_BASE_SECONDS: "30" }, /go together/],
    [{ TRUST_OTP_COOLDOWN_BASE_SECONDS: "60", TRUST_OTP_COOLDOWN_MAX_SECONDS: "30" }, /baseSeconds <= maxSeconds/],
  ])("refuses %o", (env, message) => {
    expect(() => otpIssueLimitsFromEnv(env)).toThrow(OtpLimitsRefused);
    expect(() => otpIssueLimitsFromEnv(env)).toThrow(message);
  });

  it("boot refuses a configuration that would not protect (fails closed, not silently)", () => {
    expect(() => bootFromEnv({ TRUST_DEV_AUTH: "1", TRUST_OTP_LIMIT_PER_ACCOUNT_DESTINATION: "5" })).toThrow(DevAuthRefused);
  });

  it("the decision is pure and ordered; an absent source signal disables only the source tier", () => {
    const zero = { accountChannel: 0, account: 0, accountDestination: 0, destination: 0, source: 0, lastAccountDestinationAt: null };
    const l = { ...TEST_LIMITS, perSource: 1 };
    expect(otpLimitReached(zero, l, T0.toISOString(), true)).toBeNull();
    expect(otpLimitReached({ ...zero, source: 1 }, l, T0.toISOString(), true)).toBe("source");
    expect(otpLimitReached({ ...zero, source: 1 }, l, T0.toISOString(), false)).toBeNull();
    expect(otpLimitReached({ ...zero, destination: 6 }, l, T0.toISOString(), false)).toBe("destination");
    expect(otpLimitReached({ ...zero, accountDestination: 2, destination: 6 }, l, T0.toISOString(), false)).toBe("account_destination");
  });
});

describe("F-16 limits — memory store parity", () => {
  it("default values still let one account block another (the regression the owner's values close)", async () => {
    const { contact } = memoryService(OTP_ISSUE_LIMITS_DEFAULT);
    for (let i = 0; i < 5; i++) expect((await issue(contact, A, "x@example.net")).ok).toBe(true);
    expect(await issue(contact, B, "x@example.net")).toEqual({ ok: false, error: { code: "RATE_LIMITED" } });
  });

  it("pair limit protects B, global cap holds, account limit across destinations", async () => {
    const { contact, store } = memoryService(TEST_LIMITS);
    for (let i = 0; i < 2; i++) expect((await issue(contact, A, "y@example.net")).ok).toBe(true);
    expect((await issue(contact, A, "y@example.net")).ok).toBe(false);
    for (let i = 0; i < 2; i++) expect((await issue(contact, B, "y@example.net")).ok).toBe(true);
    for (let i = 0; i < 2; i++) expect((await issue(contact, C, "y@example.net")).ok).toBe(true);
    expect(await issue(contact, "00000000-0000-4000-8000-00000000000d", "y@example.net")).toEqual({ ok: false, error: { code: "RATE_LIMITED" } });
    for (const d of ["1@e.net", "2@e.net"]) expect((await issue(contact, A, d)).ok).toBe(true);
    expect((await issue(contact, A, "3@e.net")).ok).toBe(false); // 4 = الحدّ عبرَ الوجهات
    const events = await store.limitEvents!(A);
    expect(events.ok && events.value.map((e) => e.tier)).toEqual(["account_destination", "account"]);
  });
});

describe("F-16 limits — HTTP source signal", () => {
  const PASSWORD = "a-long-enough-password";
  const servers: Server[] = [];
  const bases: Record<"direct" | "proxied", string> = { direct: "", proxied: "" };

  async function listen(s: Server): Promise<string> {
    await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
    const a = s.address();
    if (a === null || typeof a === "string") throw new Error("no port");
    servers.push(s);
    return `http://127.0.0.1:${a.port}`;
  }

  beforeAll(async () => {
    for (const mode of ["direct", "proxied"] as const) {
      const store = createMemoryTrustStore();
      const accounts = createAccountService({ store, deliverRecovery: () => undefined });
      const verification = createVerificationService({
        store: createMemoryVerificationStore(),
        provider: null,
        accountRole: async (id) => {
          const found = await store.accountById(id);
          return found.ok && found.value ? { role: found.value.role, active: found.value.status === "active" } : null;
        },
      });
      const contact = createContactService({
        store: createMemoryContactStore(),
        verification,
        senders: { email: createFakeOtpSender("email"), sms: null },
        secret: SECRET,
        limits: { ...TEST_LIMITS, perSource: 2 },
      });
      const server = createTrustServer({
        deps: { store, signer: () => null },
        authenticate: nativeSessionAuthenticator(accounts),
        accounts,
        verification,
        contact,
        trustProxy: mode === "proxied",
      });
      bases[mode] = await listen(server);
    }
  });
  afterAll(async () => {
    for (const s of servers) await new Promise<void>((resolve) => s.close(() => resolve()));
  });

  let n = 0;
  async function token(at: string): Promise<string> {
    n += 1;
    const res = await fetch(`${at}/v1/auth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: `src${n}@example.com`, password: PASSWORD }) });
    expect(res.status).toBe(201);
    return ((await res.json()) as { token: string }).token;
  }
  async function otp(at: string, t: string, destination: string, forwarded?: string) {
    const headers: Record<string, string> = { authorization: `Bearer ${t}`, "content-type": "application/json" };
    if (forwarded !== undefined) headers["x-forwarded-for"] = forwarded;
    const res = await fetch(`${at}/v1/verification/contact/otp`, { method: "POST", headers, body: JSON.stringify({ channel: "email", destination }) });
    return { status: res.status, text: await res.text() };
  }

  it("without a declared proxy, a forged x-forwarded-for does not escape the source limit (socket address counts)", async () => {
    const at = bases.direct;
    expect((await otp(at, await token(at), "s1@example.net", "198.51.100.1")).status).toBe(202);
    expect((await otp(at, await token(at), "s2@example.net", "198.51.100.2")).status).toBe(202);
    const third = await otp(at, await token(at), "s3@example.net", "198.51.100.3");
    expect(third.status).toBe(429);
    expect(JSON.parse(third.text)).toEqual({ code: "RATE_LIMITED" });
  });

  it("behind a declared proxy, the forwarded client is the source; every limit answers the same 429 body", async () => {
    const at = bases.proxied;
    const t = await token(at);
    expect((await otp(at, t, "p1@example.net", "203.0.113.1")).status).toBe(202);
    expect((await otp(at, t, "p1@example.net", "203.0.113.2")).status).toBe(202);
    const pair = await otp(at, t, "p1@example.net", "203.0.113.3"); // حدُّ الزوج
    const t2 = await token(at);
    expect((await otp(at, t2, "p2@example.net", "203.0.113.9")).status).toBe(202);
    expect((await otp(at, t2, "p3@example.net", "203.0.113.9")).status).toBe(202);
    const source = await otp(at, t2, "p4@example.net", "203.0.113.9"); // حدُّ المصدر
    expect(pair.status).toBe(429);
    expect(source.status).toBe(429);
    expect(pair.text).toBe(source.text);
  });
});
