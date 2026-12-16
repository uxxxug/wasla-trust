/**
 * الغرض: مساراتُ TR-10 عبرَ HTTP — `POST /v1/verification/contact/otp` (202) و`…/otp/confirm` و`GET …/contact/channels`
 *   و`POST …/contact/approve` و`GET|POST /v1/verification/core-link`: الأشكالُ والحالاتُ والمصادقةُ وأنَّ الرمزَ لا
 *   يعودُ في أيِّ جواب. القواعدُ نفسُها في tests/conformance/contact-otp.test.ts وcore-links.test.ts.
 * الحالة: منفَّذ.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import { createTrustServer } from "../src/http/app.js";
import { nativeSessionAuthenticator } from "../src/http/auth.js";
import { createMemoryTrustStore } from "../src/trust/store/memory.js";
import { createAccountService } from "../src/trust/accounts.js";
import { createVerificationService } from "../src/verification/service.js";
import { createMemoryVerificationStore } from "../src/verification/store.js";
import { createContactService, createFakeOtpSender, createMemoryContactStore } from "../src/verification/contact.js";
import { createCoreLinkService, createMemoryCoreLinkStore } from "../src/verification/core-links.js";

const PASSWORD = "a-long-enough-password";
const email = createFakeOtpSender("email");
let server: Server;
let trustStore: ReturnType<typeof createMemoryTrustStore>;
let bare: Server;
let base = "";
let bareBase = "";

async function listen(s: Server): Promise<string> {
  await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
  const a = s.address();
  if (a === null || typeof a === "string") throw new Error("no port");
  return `http://127.0.0.1:${a.port}`;
}

beforeAll(async () => {
  const store = createMemoryTrustStore();
  trustStore = store;
  const accounts = createAccountService({ store, deliverRecovery: () => undefined });
  const verification = createVerificationService({
    store: createMemoryVerificationStore(),
    provider: null,
    accountRole: async (id) => {
      const found = await store.accountById(id);
      return found.ok && found.value ? { role: found.value.role, active: found.value.status === "active" } : null;
    },
  });
  const contactStore = createMemoryContactStore();
  const contact = createContactService({ store: contactStore, verification, senders: { email, sms: null }, secret: "test-otp-secret-0123456789abcdef0123456789" });
  const coreLinks = createCoreLinkService({ contact: contactStore, links: createMemoryCoreLinkStore(), core: null });
  server = createTrustServer({ deps: { store, signer: () => null }, authenticate: nativeSessionAuthenticator(accounts), accounts, verification, contact, coreLinks });
  bare = createTrustServer({ deps: { store, signer: () => null }, authenticate: nativeSessionAuthenticator(accounts), accounts, verification });
  base = await listen(server);
  bareBase = await listen(bare);
});

afterAll(async () => {
  for (const s of [server, bare]) await new Promise<void>((resolve, reject) => s.close((e) => (e ? reject(e) : resolve())));
});

async function call(method: string, path: string, token?: string, body?: unknown, at = base) {
  const headers: Record<string, string> = {};
  if (token !== undefined) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${at}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, text, body: text === "" ? null : (JSON.parse(text) as Record<string, any>) };
}

let n = 0;
async function token(): Promise<string> {
  n += 1;
  const res = await call("POST", "/v1/auth/register", undefined, { email: `ch${n}@example.com`, password: PASSWORD });
  expect(res.status).toBe(201);
  return res.body!.token as string;
}

describe("contact channel HTTP (TR-10)", () => {
  it("issue 202 → confirm 200 raises the level; channels lists hints; the code never comes back", async () => {
    const t = await token();
    const issued = await call("POST", "/v1/verification/contact/otp", t, { channel: "email", destination: "Sara@Example.com" });
    expect(issued.status).toBe(202);
    expect(Object.keys(issued.body!).sort()).toEqual(["channel", "destination_hint", "expires_at", "otp_id"]);
    const code = email.sent.at(-1)!.code;
    expect(issued.text).not.toContain(code);

    const wrong = await call("POST", "/v1/verification/contact/otp/confirm", t, { otp_id: issued.body!.otp_id, code: code === "000000" ? "111111" : "000000" });
    expect(wrong.status).toBe(422);
    expect(wrong.body).toMatchObject({ code: "OTP_MISMATCH", attempts_remaining: 4 });

    const ok = await call("POST", "/v1/verification/contact/otp/confirm", t, { otp_id: issued.body!.otp_id, code });
    expect(ok.status).toBe(200);
    expect(ok.body!.level).toMatchObject({ level: "contact_verified", grants_permissions: false });
    expect(ok.text).not.toContain(code);
    expect(ok.text).not.toContain("sara@example.com");

    const replay = await call("POST", "/v1/verification/contact/otp/confirm", t, { otp_id: issued.body!.otp_id, code });
    expect(replay.status).toBe(409);
    expect(replay.body!.code).toBe("OTP_USED");

    const channels = await call("GET", "/v1/verification/contact/channels", t);
    expect(channels.status).toBe(200);
    expect(channels.body!.channels).toEqual([expect.objectContaining({ channel: "email", destination_hint: "s***@example.com" })]);
    expect(channels.text).not.toContain("sara@example.com");

    const level = await call("GET", "/v1/verification/level", t);
    expect(level.body).toMatchObject({ level: "contact_verified", grants_permissions: false });
    expect((await call("POST", "/v1/verification/contact/approve", t)).status).toBe(200);

    // بياناتُ صاحبِها في التصدير (DATA_INVENTORY §٣): الوجهةُ كاملةً له وحدَه، ولا رمزَ ولا تجزئة.
    const exported = await call("GET", "/v1/me/export", t);
    expect(exported.status).toBe(200);
    expect(exported.body!.includes).toEqual(expect.arrayContaining(["contact_channels", "core_link"]));
    expect(exported.body!.contact_channels).toEqual([expect.objectContaining({ channel: "email", destination: "sara@example.com", destination_hint: "s***@example.com" })]);
    expect(exported.body!.core_link).toMatchObject({ status: "not_linked", review_owner: "wasla-core", grants_permissions: false });
    expect(exported.text).not.toContain(code);
    expect(exported.text).not.toMatch(/code_hash|destination_hash/);
  });

  it("admin erase also erases the subject's contact channels and codes (F-13); the response counts them", async () => {
    const reg = await call("POST", "/v1/auth/register", undefined, { email: "erase-me@example.com", password: PASSWORD });
    const t = reg.body!.token as string;
    const id = reg.body!.account.account_id as string;
    const issued = await call("POST", "/v1/verification/contact/otp", t, { channel: "email", destination: "erase-me@example.com" });
    expect((await call("POST", "/v1/verification/contact/otp/confirm", t, { otp_id: issued.body!.otp_id, code: email.sent.at(-1)!.code })).status).toBe(200);
    await call("POST", "/v1/verification/contact/otp", t, { channel: "email", destination: "other@example.org" });
    const admin = await call("POST", "/v1/auth/register", undefined, { email: "erase-admin@example.com", password: PASSWORD });
    const adminId = admin.body!.account.account_id as string;
    expect(
      (await trustStore.updateAccount({ accountId: adminId, role: "admin", at: new Date(), audit: { event: "account.role_changed", account_id: adminId, actor_account_id: null, detail: "admin" } })).ok,
    ).toBe(true);
    const erased = await call("POST", `/v1/admin/verification/subjects/${id}/erase`, admin.body!.token as string, { reason_code: "subject_request" });
    expect(erased.status).toBe(200);
    expect(erased.body).toMatchObject({ contact_channels: 1, contact_codes: 2 });
    expect((await call("GET", "/v1/verification/contact/channels", t)).body).toEqual({ channels: [] });
  });

  it("maps failures to their statuses", async () => {
    const t = await token();
    expect((await call("POST", "/v1/verification/contact/otp", t, { channel: "fax", destination: "x" })).status).toBe(400);
    expect((await call("POST", "/v1/verification/contact/otp", t, { channel: "email", destination: "not-an-email" })).status).toBe(400);
    // لا منفذَ SMS في هذا الخادم.
    expect((await call("POST", "/v1/verification/contact/otp", t, { channel: "phone", destination: "+966500000001" })).status).toBe(503);
    expect((await call("POST", "/v1/verification/contact/otp/confirm", t, { otp_id: "00000000-0000-4000-8000-000000000000", code: "123456" })).status).toBe(404);
    expect((await call("POST", "/v1/verification/contact/approve", t)).status).toBe(404);
    expect((await call("DELETE", "/v1/verification/contact/channels", t)).status).toBe(404);
    let last = 0;
    for (let i = 0; i < 6; i += 1) last = (await call("POST", "/v1/verification/contact/otp", t, { channel: "email", destination: `r${i}@example.com` })).status;
    expect(last).toBe(429);
  });

  it("requires an authenticated account on every route", async () => {
    for (const [method, path] of [
      ["POST", "/v1/verification/contact/otp"],
      ["POST", "/v1/verification/contact/otp/confirm"],
      ["GET", "/v1/verification/contact/channels"],
      ["POST", "/v1/verification/contact/approve"],
      ["GET", "/v1/verification/core-link"],
      ["POST", "/v1/verification/core-link"],
    ] as const) {
      expect((await call(method, path, undefined, method === "POST" ? {} : undefined)).status, `${method} ${path}`).toBe(401);
    }
  });

  it("Core account-links off is 503 CORE_LINKS_DISABLED for linking, and status still reads read-only", async () => {
    const t = await token();
    const link = await call("POST", "/v1/verification/core-link", t, { channel: "email" });
    expect(link).toMatchObject({ status: 503, body: { code: "CORE_LINKS_DISABLED" } });
    const status = await call("GET", "/v1/verification/core-link", t);
    expect(status.status).toBe(200);
    expect(status.body).toMatchObject({ status: "not_linked", review_owner: "wasla-core", read_only: true, grants_permissions: false });
  });

  it("a server without the contact service answers 503, not 404", async () => {
    const t = (await call("POST", "/v1/auth/register", undefined, { email: "bare@example.com", password: PASSWORD }, bareBase)).body!.token as string;
    expect((await call("POST", "/v1/verification/contact/otp", t, { channel: "email", destination: "a@example.com" }, bareBase)).status).toBe(503);
    expect((await call("GET", "/v1/verification/core-link", t, undefined, bareBase)).status).toBe(503);
  });
});
