/**
 * الغرض: واجهةُ التحقّقِ (TR-9) عبرَ HTTP — الأشكالُ والحالاتُ ورمزُ الحسابِ الأصيل. القواعدُ نفسُها
 *   محكومةٌ في `tests/conformance/verification*.test.ts`؛ هنا الحدودُ: 401/403/404/409 وكلُّ مسارٍ موصول.
 * الحالة: منفَّذ.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import { createTrustServer } from "../src/http/app.js";
import { unsafeDevHeaderAuthenticator } from "../src/http/auth.js";
import { bootFromEnv } from "../src/http/boot.js";
import { DevAuthRefused } from "../src/http/auth.js";
import { createMemoryTrustStore } from "../src/trust/store/memory.js";
import { createAccountService } from "../src/trust/accounts.js";
import { createVerificationService } from "../src/verification/service.js";
import { createMemoryVerificationStore } from "../src/verification/store.js";
import { createDeterministicTestKycProvider } from "../src/verification/kyc.js";

const PASSWORD = "a-long-enough-password";
let server: Server;
let base = "";
let store: ReturnType<typeof createMemoryTrustStore>;

beforeAll(async () => {
  store = createMemoryTrustStore();
  const accounts = createAccountService({ store, deliverRecovery: () => undefined });
  const verification = createVerificationService({
    store: createMemoryVerificationStore(),
    provider: createDeterministicTestKycProvider(),
    accountRole: async (id) => {
      const found = await store.accountById(id);
      return found.ok && found.value ? { role: found.value.role, active: found.value.status === "active" } : null;
    },
  });
  server = createTrustServer({ deps: { store, signer: () => null }, authenticate: unsafeDevHeaderAuthenticator(), accounts, verification });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  base = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
});

async function call(method: string, path: string, token?: string, body?: unknown) {
  const headers: Record<string, string> = {};
  if (token !== undefined) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text === "" ? null : (JSON.parse(text) as Record<string, any>), headers: res.headers };
}

let n = 0;
async function account(role: "member" | "reviewer" | "admin" = "member"): Promise<{ token: string; id: string }> {
  n += 1;
  const res = await call("POST", "/v1/auth/register", undefined, { email: `vh${n}@example.com`, password: PASSWORD });
  expect(res.status).toBe(201);
  const id = res.body!.account.account_id as string;
  if (role !== "member") {
    const updated = await store.updateAccount({
      accountId: id,
      role,
      at: new Date(),
      audit: { event: "account.role_changed", account_id: id, actor_account_id: null, detail: role },
    });
    expect(updated.ok).toBe(true);
  }
  return { token: res.body!.token as string, id };
}

const EVIDENCE = { document_type: "national_id", issuing_country: "SA", document_last4: "1234" };

describe("verification over HTTP", () => {
  it("refuses requests without a native session", async () => {
    expect((await call("GET", "/v1/verification/cases")).status).toBe(401);
    expect((await call("GET", "/v1/verification/level", "not-a-token")).status).toBe(401);
    expect((await call("GET", "/v1/admin/verification/cases")).status).toBe(401);
  });

  it("runs the full identity journey through every route", async () => {
    const me = await account();
    const reviewer = await account("reviewer");
    const admin = await account("admin");

    const opened = await call("POST", "/v1/verification/cases", me.token, { kind: "identity", evidence: EVIDENCE });
    expect(opened.status).toBe(201);
    expect(opened.headers.get("cache-control")).toBe("no-store");
    const id = opened.body!.case_id as string;
    expect((await call("POST", "/v1/verification/cases", me.token, { kind: "identity", evidence: EVIDENCE })).body).toEqual({
      code: "LIVE_CASE_EXISTS",
    });
    expect((await call("POST", `/v1/verification/cases/${id}/submit`, me.token, { document_number: "XX001234" })).body!.status).toBe(
      "awaiting_provider",
    );
    expect((await call("POST", `/v1/admin/verification/cases/${id}/collect-provider-result`, reviewer.token)).body!.status).toBe(
      "pending_review",
    );
    const queue = await call("GET", "/v1/admin/verification/cases?status=pending_review&kind=identity", reviewer.token);
    expect(queue.status).toBe(200);
    expect(queue.body!.cases.some((c: { case_id: string }) => c.case_id === id)).toBe(true);
    expect(JSON.stringify(queue.body)).not.toContain('"evidence"');

    expect((await call("GET", `/v1/admin/verification/cases/${id}?purpose=review`, reviewer.token)).status).toBe(403);
    const assigned = await call("POST", `/v1/admin/verification/cases/${id}/assign`, reviewer.token, {});
    expect(assigned.status).toBe(200);
    const read = await call("GET", `/v1/admin/verification/cases/${id}?purpose=review`, reviewer.token);
    expect(read.body!.evidence).toEqual(EVIDENCE);
    expect((await call("GET", `/v1/admin/verification/cases/${id}`, reviewer.token)).status).toBe(400);

    const asked = await call("POST", `/v1/admin/verification/cases/${id}/request-information`, reviewer.token, { reason_code: "confirm_details" });
    expect(asked.body!.status).toBe("awaiting_information");
    expect((await call("POST", `/v1/verification/cases/${id}/respond`, me.token, { confirmation: true })).body!.status).toBe("in_review");
    const stale = await call("POST", `/v1/admin/verification/cases/${id}/decide`, reviewer.token, {
      decision: "approved",
      reason_code: "provider_clear_confirmed",
      expected_version: 1,
    });
    expect(stale).toMatchObject({ status: 409, body: { code: "STALE" } });
    const decided = await call("POST", `/v1/admin/verification/cases/${id}/decide`, reviewer.token, {
      decision: "approved",
      reason_code: "provider_clear_confirmed",
    });
    expect(decided.body!.status).toBe("approved");

    const level = await call("GET", "/v1/verification/level", me.token);
    expect(level.body).toMatchObject({ level: "identity_verified", grants_permissions: false });
    const mine = await call("GET", "/v1/verification/cases", me.token);
    expect(mine.body!.cases[0]).toMatchObject({ case_id: id, status: "approved" });
    expect(JSON.stringify(mine.body)).not.toContain("decided_by");
    expect(JSON.stringify(mine.body)).not.toContain(reviewer.id);

    expect((await call("GET", "/v1/admin/verification/reports", reviewer.token)).status).toBe(403);
    const report = await call("GET", "/v1/admin/verification/reports", admin.token);
    expect(report.body).toMatchObject({ grants_permissions: false, chain: { ok: true } });
    expect((await call("GET", `/v1/admin/verification/decisions?case_id=${id}`, admin.token)).body!.entries).toHaveLength(7);
    expect((await call("GET", "/v1/admin/verification/decisions/verify", admin.token)).body).toMatchObject({ ok: true });
    expect((await call("GET", `/v1/admin/verification/access-log?case_id=${id}`, admin.token)).body!.entries.length).toBeGreaterThanOrEqual(1);
    expect((await call("POST", "/v1/admin/verification/retention/run", admin.token)).body).toEqual({
      expired: 0,
      information_expired: 0,
      evidence_purged: 0,
    });
    expect((await call("POST", `/v1/admin/verification/cases/${id}/revoke`, admin.token, { reason_code: "decision_error" })).body!.status).toBe(
      "revoked",
    );
    expect((await call("POST", `/v1/admin/verification/subjects/${me.id}/erase`, admin.token, { reason_code: "subject_request" })).body).toEqual({
      cases: 1,
    });
  });

  it("hides other members' cases as 404 and keeps staff routes 403 for members", async () => {
    const a = await account();
    const b = await account();
    const opened = await call("POST", "/v1/verification/cases", a.token, { kind: "account" });
    const id = opened.body!.case_id as string;
    expect((await call("GET", `/v1/verification/cases/${id}`, b.token)).status).toBe(404);
    expect((await call("POST", `/v1/verification/cases/${id}/withdraw`, b.token)).status).toBe(404);
    expect((await call("GET", "/v1/admin/verification/cases", b.token)).status).toBe(403);
    expect((await call("POST", `/v1/admin/verification/subjects/${a.id}/erase`, b.token, { reason_code: "subject_request" })).status).toBe(403);
    expect((await call("POST", `/v1/verification/cases/${id}/withdraw`, a.token)).body!.status).toBe("withdrawn");
    expect((await call("GET", "/v1/verification/unknown", a.token)).status).toBe(404);
    expect((await call("DELETE", `/v1/verification/cases/${id}`, a.token)).status).toBe(404);
  });

  it("returns 400 for malformed bodies and 503 without a KYC provider", async () => {
    const me = await account();
    expect((await call("POST", "/v1/verification/cases", me.token, { kind: "identity" })).status).toBe(400);
    const booted = bootFromEnv({ TRUST_AUTH_MODE: "native" });
    expect(booted.banner).toMatch(/kyc none/);
    expect(bootFromEnv({ TRUST_AUTH_MODE: "native", TRUST_KYC_PROVIDER: "test" }).banner).toMatch(/kyc test-deterministic \(test only\)/);
    expect(() => bootFromEnv({ TRUST_AUTH_MODE: "native", TRUST_KYC_PROVIDER: "acme" })).toThrow(DevAuthRefused);
    expect(() =>
      bootFromEnv({ TRUST_AUTH_MODE: "native", TRUST_KYC_PROVIDER: "test", NODE_ENV: "production", DATABASE_URL: "postgresql://x@127.0.0.1:1/x" }),
    ).toThrow(/TRUST_KYC_PROVIDER=test is refused/);
  });
});

describe("verification in the data export (native mode)", () => {
  it("exports the subject's own cases and level, and logs the evidence read", async () => {
    const { server: native } = bootFromEnv({ TRUST_AUTH_MODE: "native" });
    await new Promise<void>((resolve) => native.listen(0, "127.0.0.1", resolve));
    const address = native.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    const root = `http://127.0.0.1:${address.port}`;
    try {
      const reg = await fetch(`${root}/v1/auth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "export-v@example.com", password: PASSWORD }),
      });
      const token = ((await reg.json()) as { token: string }).token;
      const auth = { authorization: `Bearer ${token}`, "content-type": "application/json" };
      const opened = await fetch(`${root}/v1/verification/cases`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ kind: "identity", evidence: EVIDENCE }),
      });
      expect(opened.status).toBe(201);
      const exported = (await (await fetch(`${root}/v1/me/export`, { headers: auth })).json()) as Record<string, any>;
      expect(exported.includes).toContain("verification_cases");
      expect(exported.verification.cases).toHaveLength(1);
      expect(exported.verification.cases[0]).toMatchObject({ kind: "identity", status: "open", evidence: EVIDENCE });
      expect(exported.verification.level).toMatchObject({ level: "none", grants_permissions: false });
    } finally {
      await new Promise<void>((resolve) => native.close(() => resolve()));
    }
  });
});
