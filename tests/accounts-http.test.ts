/**
 * الغرض: واجهةُ الحساباتِ الأصيلةِ (TR-8) عبرَ HTTP — الحالاتُ والأشكالُ ورؤوسُ المصادقة.
 *   القواعدُ نفسُها محكومةٌ في اختبارِ التوافق؛ هنا الشكلُ فقط: 201/200/204/202 و`Bearer` ورفضٌ صريح.
 * الحالة: منفَّذ.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import { createTrustServer } from "../src/http/app.js";
import { unsafeDevHeaderAuthenticator } from "../src/http/auth.js";
import { createMemoryTrustStore } from "../src/trust/store/memory.js";
import {
  createAccountService,
  type RecoveryDelivery,
} from "../src/trust/accounts.js";

const PASSWORD = "a-long-enough-password";

let server: Server;
let base = "";
let store: ReturnType<typeof createMemoryTrustStore>;
const deliveries: RecoveryDelivery[] = [];

beforeAll(async () => {
  store = createMemoryTrustStore();
  const accounts = createAccountService({
    store,
    deliverRecovery: (delivery) => {
      deliveries.push(delivery);
    },
  });
  server = createTrustServer({
    deps: { store, signer: () => null },
    authenticate: unsafeDevHeaderAuthenticator(),
    accounts,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  base = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
});

interface Grant {
  token: string;
  expires_at: string;
  account: { account_id: string; email: string; role: string; status: string };
}

async function post(path: string, body: unknown, token?: string): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token !== undefined) headers.authorization = `Bearer ${token}`;
  return fetch(`${base}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
}

async function register(email: string): Promise<Grant> {
  const response = await post("/v1/auth/register", { email, password: PASSWORD });
  expect(response.status).toBe(201);
  return (await response.json()) as Grant;
}

describe("native account http", () => {
  it("registers with 201 and serves the session with a bearer token", async () => {
    const response = await post("/v1/auth/register", { email: "http@example.com", password: PASSWORD });
    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const grant = (await response.json()) as Grant;
    expect(grant.account.email).toBe("http@example.com");
    expect(grant.account.role).toBe("member");
    expect("password_hash" in grant.account).toBe(false);

    const session = await fetch(`${base}/v1/auth/session`, {
      headers: { authorization: `Bearer ${grant.token}` },
    });
    expect(session.status).toBe(200);
    const view = (await session.json()) as { session_id: string; account: { email: string } };
    expect(view.account.email).toBe("http@example.com");
    expect(view.session_id.length).toBeGreaterThan(0);
  });

  it("rejects bad registration payloads with explicit codes", async () => {
    const duplicate = await post("/v1/auth/register", { email: "http@example.com", password: PASSWORD });
    expect(duplicate.status).toBe(409);
    expect(await duplicate.json()).toEqual({ code: "EMAIL_TAKEN" });

    const weak = await post("/v1/auth/register", { email: "weak@example.com", password: "short" });
    expect(weak.status).toBe(400);
    expect(await weak.json()).toEqual({ code: "WEAK_PASSWORD" });

    const invalid = await post("/v1/auth/register", { email: "nope", password: PASSWORD });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual({ code: "INVALID_EMAIL" });
  });

  it("logs in, refuses a wrong password, and refuses a missing bearer token", async () => {
    const good = await post("/v1/auth/login", { email: "http@example.com", password: PASSWORD });
    expect(good.status).toBe(200);
    expect(((await good.json()) as Grant).token.length).toBeGreaterThanOrEqual(32);

    const bad = await post("/v1/auth/login", { email: "http@example.com", password: "wrong-password-value" });
    expect(bad.status).toBe(401);
    expect(await bad.json()).toEqual({ code: "INVALID_CREDENTIALS" });

    const anonymous = await fetch(`${base}/v1/auth/session`);
    expect(anonymous.status).toBe(401);
    expect(await anonymous.json()).toEqual({ code: "UNAUTHENTICATED" });
  });

  it("throttles repeated failures with 429", async () => {
    await register("throttle@example.com");
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const failed = await post("/v1/auth/login", { email: "throttle@example.com", password: "wrong-password-value" });
      expect(failed.status).toBe(401);
    }
    const blocked = await post("/v1/auth/login", { email: "throttle@example.com", password: PASSWORD });
    expect(blocked.status).toBe(429);
    expect(await blocked.json()).toEqual({ code: "RATE_LIMITED" });
  });

  it("logs out with 204 and then refuses the revoked token", async () => {
    const grant = await register("logout-http@example.com");
    const loggedOut = await post("/v1/auth/logout", {}, grant.token);
    expect(loggedOut.status).toBe(204);
    expect(await loggedOut.text()).toBe("");

    const after = await fetch(`${base}/v1/auth/session`, {
      headers: { authorization: `Bearer ${grant.token}` },
    });
    expect(after.status).toBe(401);
  });

  it("runs the recovery flow without returning the token in the response", async () => {
    await register("recover-http@example.com");
    const requested = await post("/v1/auth/recover/request", { email: "recover-http@example.com" });
    expect(requested.status).toBe(202);
    const raw = await requested.text();
    expect(JSON.parse(raw)).toEqual({ status: "accepted" });

    const delivered = deliveries.find((item) => item.email === "recover-http@example.com");
    expect(delivered).toBeDefined();
    expect(raw).not.toContain(delivered!.token);

    const confirmed = await post("/v1/auth/recover/confirm", {
      token: delivered!.token,
      new_password: "a-brand-new-password",
    });
    expect(confirmed.status).toBe(200);
    expect(await confirmed.json()).toEqual({ ok: true });

    const oldPassword = await post("/v1/auth/login", { email: "recover-http@example.com", password: PASSWORD });
    expect(oldPassword.status).toBe(401);
    const newPassword = await post("/v1/auth/login", {
      email: "recover-http@example.com",
      password: "a-brand-new-password",
    });
    expect(newPassword.status).toBe(200);
  });

  it("lets an admin change an account through PATCH and refuses a member", async () => {
    const admin = await register("admin-http@example.com");
    const target = await register("target-http@example.com");

    const refused = await fetch(`${base}/v1/auth/accounts/${target.account.account_id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", authorization: `Bearer ${target.token}` },
      body: JSON.stringify({ status: "suspended" }),
    });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ code: "FORBIDDEN" });

    const promoted = await store.updateAccount({
      accountId: admin.account.account_id,
      role: "admin",
      at: new Date(),
      audit: {
        event: "account.role_changed",
        account_id: admin.account.account_id,
        actor_account_id: null,
        detail: "admin",
      },
    });
    expect(promoted.ok).toBe(true);

    const patched = await fetch(`${base}/v1/auth/accounts/${target.account.account_id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", authorization: `Bearer ${admin.token}` },
      body: JSON.stringify({ status: "suspended" }),
    });
    expect(patched.status).toBe(200);
    const body = (await patched.json()) as { status: string; account_id: string };
    expect(body.status).toBe("suspended");
    expect(body.account_id).toBe(target.account.account_id);
  });

  it("leaves /v1/auth to the core authenticator when no account service is mounted", async () => {
    const bare = createTrustServer({
      deps: { store: createMemoryTrustStore(), signer: () => null },
      authenticate: unsafeDevHeaderAuthenticator(),
    });
    await new Promise<void>((resolve) => bare.listen(0, "127.0.0.1", resolve));
    const address = bare.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    try {
      const response = await fetch(`http://127.0.0.1:${address.port}/v1/auth/session`, {
        headers: { authorization: `Bearer ${"a".repeat(40)}` },
      });
      expect(response.status).toBe(401);
    } finally {
      await new Promise<void>((resolve, reject) =>
        bare.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });
});
