/**
 * الغرض: توثيقُ قنواتِ الاتّصالِ برمزٍ لمرّةٍ واحدة (TR-10) على المخزنين — الذاكرةِ وPostgreSQL حقيقيّ.
 *   مُجزَّأ، منتهٍ، محدودُ المحاولاتِ تحتَ التزامن، لمرّةٍ واحدة، مقاومٌ للإعادة، حدُّ إصدار؛ والنجاحُ يرفعُ المستوى
 *   إلى `contact_verified` عبرَ آلةِ الحالاتِ نفسِها، و`grants_permissions: false`.
 * الحالة: منفَّذ.
 */
import { expect, it } from "vitest";
import { verificationConformance, type VerificationWorld } from "./verification-backends.js";
import {
  OTP_POLICY,
  createContactService,
  createFakeOtpSender,
  createMemoryContactStore,
  type ContactService,
  type ContactStore,
  type FakeOtpSender,
} from "../../src/verification/contact.js";
import { createPgContactStore } from "../../src/verification/contact-pg.js";
import type { Principal } from "../../src/verification/service.js";

const SECRET = "test-otp-secret-0123456789abcdef0123456789";

interface ContactWorld {
  readonly w: VerificationWorld;
  readonly store: ContactStore;
  readonly email: FakeOtpSender;
  readonly sms: FakeOtpSender;
  readonly contact: ContactService;
  /** خدمةٌ ثانيةٌ على المخزنِ نفسِه (عمليّتانِ مستقلّتان). */
  readonly sibling: ContactService;
}

function contactWorld(w: VerificationWorld): ContactWorld {
  const store = w.backend === "memory" ? createMemoryContactStore() : createPgContactStore(w.pool!, { onError: (e) => console.error("[pg contact]", (e as Error).message) });
  const email = createFakeOtpSender("email");
  const sms = createFakeOtpSender("sms");
  const make = (): ContactService =>
    createContactService({ store, verification: w.service, senders: { email, sms }, secret: SECRET, now: () => w.clock.at });
  return { w, store, email, sms, contact: make(), sibling: make() };
}

function value<T>(r: { ok: true; value: T } | { ok: false; error: unknown }): T {
  if (!r.ok) throw new Error(`expected ok, got ${JSON.stringify(r.error)}`);
  return r.value;
}

const failure = (r: { ok: boolean; error?: { code: string } }) => (r.ok ? "ok" : r.error!.code);
const wrong = (code: string) => (code === "000000" ? "111111" : "000000");

async function issued(c: ContactWorld, p: Principal, destination = `u-${p.account_id.slice(0, 8)}@example.com`) {
  const otp = value(await c.contact.issue(p.account_id, { channel: "email", destination }));
  const code = c.email.sent.at(-1)!.code;
  return { otp, code };
}

verificationConformance("contact channel OTP", (backend) => {
  it("verifies an email by OTP, raises the level to contact_verified, and never returns or stores the code", async () => {
    const c = contactWorld(await backend.world());
    const p = await c.w.account();
    const otp = value(await c.contact.issue(p.account_id, { channel: "email", destination: "  Sara.K@Example.COM " }));
    expect(otp).toMatchObject({ channel: "email", destination_hint: "s***@example.com" });
    expect(Object.keys(otp).sort()).toEqual(["channel", "destination_hint", "expires_at", "otp_id"]);
    expect(otp.expires_at).toBe(new Date(c.w.clock.at.getTime() + OTP_POLICY.ttlMinutes * 60_000).toISOString());
    const message = c.email.sent.at(-1)!;
    expect(message.destination).toBe("sara.k@example.com");
    expect(message.code).toMatch(/^\d{6}$/);
    expect(JSON.stringify(otp)).not.toContain(message.code);

    if (c.w.pool) {
      const { rows } = await c.w.pool.query("select row_to_json(o)::text as j from trust_contact_otp o where otp_id = $1", [otp.otp_id]);
      expect(rows[0].j).not.toContain(`"${message.code}"`);
      expect(rows[0].j).toMatch(/"code_hash":"[0-9a-f]{64}"/);
    }

    const confirmed = value(await c.contact.confirm(p.account_id, { otp_id: otp.otp_id, code: message.code }));
    expect(confirmed.channel).toMatchObject({ channel: "email", destination_hint: "s***@example.com" });
    expect(confirmed.level).toMatchObject({ level: "contact_verified", grants_permissions: false });
    expect(c.w.changes.at(-1)).toMatchObject({ account_id: p.account_id, previous: "none", level: "contact_verified", cause: { kind: "account", action: "approve" } });
    expect(value(await c.contact.channels(p.account_id))).toEqual([{ channel: "email", destination_hint: "s***@example.com", verified_at: c.w.clock.at.toISOString() }]);
    // النظامُ مرَّ بالجدولِ نفسِه، وكلُّ خطوةٍ في سجلِّ القرارات.
    const log = value(await c.w.store.decisionLog(confirmed.level.basis[0]!.case_id));
    expect(log.map((e) => [e.action, e.actor_kind])).toEqual([
      ["open", "account"],
      ["submit", "system"],
      ["assign", "system"],
      ["approve", "system"],
    ]);
  });

  it("is single use: a second confirm with the right code is OTP_USED, and nothing changes", async () => {
    const c = contactWorld(await backend.world());
    const p = await c.w.account();
    const { otp, code } = await issued(c, p);
    value(await c.contact.confirm(p.account_id, { otp_id: otp.otp_id, code }));
    const changes = c.w.changes.length;
    expect(failure(await c.contact.confirm(p.account_id, { otp_id: otp.otp_id, code }))).toBe("OTP_USED");
    expect(c.w.changes.length).toBe(changes);
  });

  it("is replay-safe across accounts and codes: another account's otp is NOT_FOUND, and a code is bound to its otp_id", async () => {
    const c = contactWorld(await backend.world());
    const p = await c.w.account();
    const q = await c.w.account();
    const a = await issued(c, p);
    expect(failure(await c.contact.confirm(q.account_id, { otp_id: a.otp.otp_id, code: a.code }))).toBe("NOT_FOUND");
    const b = await issued(c, q);
    // رمزُ q الصحيحُ لا يصلحُ لطلبِ p ولو تطابقت الخانات صدفةً — التجزئةُ مربوطةٌ بالمعرّف.
    const crossed = await c.contact.confirm(p.account_id, { otp_id: a.otp.otp_id, code: b.code });
    expect(crossed.ok).toBe(a.code === b.code);
    expect(failure(await c.contact.confirm(p.account_id, { otp_id: "8a7f4c1e-0000-4000-8000-000000000000", code: a.code }))).toBe("NOT_FOUND");
  });

  it("expires: a correct code after the TTL is OTP_EXPIRED and does not verify", async () => {
    const c = contactWorld(await backend.world());
    const p = await c.w.account();
    const { otp, code } = await issued(c, p);
    c.w.clock.at = new Date(c.w.clock.at.getTime() + OTP_POLICY.ttlMinutes * 60_000);
    expect(failure(await c.contact.confirm(p.account_id, { otp_id: otp.otp_id, code }))).toBe("OTP_EXPIRED");
    expect(value(await c.contact.channels(p.account_id))).toEqual([]);
    expect(value(await c.w.service.level(p.account_id)).level).toBe("none");
  });

  it("limits attempts to five: the fifth wrong code locks, and the right code is refused after that", async () => {
    const c = contactWorld(await backend.world());
    const p = await c.w.account();
    const { otp, code } = await issued(c, p);
    for (let i = 1; i < OTP_POLICY.maxAttempts; i++) {
      const r = await c.contact.confirm(p.account_id, { otp_id: otp.otp_id, code: wrong(code) });
      expect(r).toEqual({ ok: false, error: { code: "OTP_MISMATCH", attempts_remaining: OTP_POLICY.maxAttempts - i } });
    }
    expect(await c.contact.confirm(p.account_id, { otp_id: otp.otp_id, code: wrong(code) })).toEqual({
      ok: false,
      error: { code: "OTP_LOCKED", attempts_remaining: 0 },
    });
    expect(failure(await c.contact.confirm(p.account_id, { otp_id: otp.otp_id, code }))).toBe("OTP_LOCKED");
    expect(value(await c.w.service.level(p.account_id)).level).toBe("none");
  });

  it("holds the attempt limit under concurrency: 20 parallel guesses count at most five", async () => {
    const c = contactWorld(await backend.world());
    const p = await c.w.account();
    const { otp, code } = await issued(c, p);
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? c.contact : c.sibling).confirm(p.account_id, { otp_id: otp.otp_id, code: wrong(code) })),
    );
    const counted = results.filter((r) => !r.ok && (r.error.code === "OTP_MISMATCH" || r.error.attempts_remaining === 0));
    expect(counted.length).toBe(OTP_POLICY.maxAttempts);
    expect(results.every((r) => !r.ok && (r.error.code === "OTP_MISMATCH" || r.error.code === "OTP_LOCKED"))).toBe(true);
    expect(failure(await c.contact.confirm(p.account_id, { otp_id: otp.otp_id, code }))).toBe("OTP_LOCKED");
  });

  it("lets exactly one of many parallel correct confirms win", async () => {
    const c = contactWorld(await backend.world());
    const p = await c.w.account();
    const { otp, code } = await issued(c, p);
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => (i % 2 ? c.contact : c.sibling).confirm(p.account_id, { otp_id: otp.otp_id, code })));
    expect(results.filter((r) => r.ok).length).toBe(1);
    expect(results.filter((r) => !r.ok).every((r) => !r.ok && r.error.code === "OTP_USED")).toBe(true);
  });

  it("voids the previous live code when a new one is issued", async () => {
    const c = contactWorld(await backend.world());
    const p = await c.w.account();
    const first = await issued(c, p);
    const second = await issued(c, p);
    expect(failure(await c.contact.confirm(p.account_id, { otp_id: first.otp.otp_id, code: first.code }))).toBe("OTP_USED");
    expect(value(await c.contact.confirm(p.account_id, { otp_id: second.otp.otp_id, code: second.code })).level.level).toBe("contact_verified");
  });

  it("rate-limits issuing per account and channel, also under concurrency", async () => {
    const c = contactWorld(await backend.world());
    const p = await c.w.account();
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) => (i % 2 ? c.contact : c.sibling).issue(p.account_id, { channel: "email", destination: `p${i}@example.com` })),
    );
    expect(results.filter((r) => r.ok).length).toBe(OTP_POLICY.issuesPerAccountChannelPerHour);
    expect(results.filter((r) => !r.ok).every((r) => !r.ok && r.error.code === "RATE_LIMITED")).toBe(true);
    // القناةُ الأخرى حدُّها مستقلّ، والساعةُ التاليةُ تفتحُ الحدّ.
    expect(value(await c.contact.issue(p.account_id, { channel: "phone", destination: "+966 50 123 4567" })).destination_hint).toBe("***4567");
    expect(c.sms.sent.at(-1)!.destination).toBe("+966501234567");
    c.w.clock.at = new Date(c.w.clock.at.getTime() + 61 * 60_000);
    expect((await c.contact.issue(p.account_id, { channel: "email", destination: "later@example.com" })).ok).toBe(true);
  });

  it("rate-limits issuing to one destination across accounts", async () => {
    const c = contactWorld(await backend.world());
    const target = `victim-${Date.now()}@example.com`;
    const outcomes: string[] = [];
    for (let i = 0; i < OTP_POLICY.issuesPerDestinationPerHour + 2; i++) {
      const p = await c.w.account();
      outcomes.push(failure(await c.contact.issue(p.account_id, { channel: "email", destination: target })));
    }
    expect(outcomes.filter((o) => o === "ok").length).toBe(OTP_POLICY.issuesPerDestinationPerHour);
    expect(outcomes.slice(-2)).toEqual(["RATE_LIMITED", "RATE_LIMITED"]);
  });

  it("voids a code it could not send, and answers SENDER_UNAVAILABLE", async () => {
    const c = contactWorld(await backend.world());
    const p = await c.w.account();
    c.email.down = true;
    expect(failure(await c.contact.issue(p.account_id, { channel: "email", destination: "down@example.com" }))).toBe("SENDER_UNAVAILABLE");
    c.email.down = false;
    if (c.w.pool) {
      const { rows } = await c.w.pool.query("select voided_at is not null as voided from trust_contact_otp where account_id = $1", [p.account_id]);
      expect(rows).toEqual([{ voided: true }]);
    }
    const noSms = createContactService({ store: c.store, verification: c.w.service, senders: { email: c.email, sms: null }, secret: SECRET });
    expect(failure(await noSms.issue(p.account_id, { channel: "phone", destination: "+966501234567" }))).toBe("SENDER_UNAVAILABLE");
  });

  it("refuses malformed input without touching the store", async () => {
    const c = contactWorld(await backend.world());
    const p = await c.w.account();
    for (const body of [null, {}, { channel: "fax", destination: "x" }, { channel: "email", destination: "not-an-email" }, { channel: "phone", destination: "0501234567" }]) {
      expect(failure(await c.contact.issue(p.account_id, body))).toBe("INVALID_REQUEST");
    }
    for (const body of [{}, { otp_id: "x", code: "123456" }, { otp_id: "8a7f4c1e-0000-4000-8000-000000000000", code: "12345" }, { otp_id: "8a7f4c1e-0000-4000-8000-000000000000", code: 123456 }]) {
      expect(failure(await c.contact.confirm(p.account_id, body))).toBe("INVALID_REQUEST");
    }
    expect(c.email.sent.length + c.sms.sent.length).toBe(0);
  });

  it("re-approves idempotently from a verified channel, and NOT_FOUND without one", async () => {
    const c = contactWorld(await backend.world());
    const p = await c.w.account();
    expect(failure(await c.contact.approve(p.account_id))).toBe("NOT_FOUND");
    const { otp, code } = await issued(c, p);
    value(await c.contact.confirm(p.account_id, { otp_id: otp.otp_id, code }));
    const before = c.w.changes.length;
    expect(value(await c.contact.approve(p.account_id))).toMatchObject({ level: "contact_verified", grants_permissions: false });
    expect(c.w.changes.length).toBe(before);
  });
});
