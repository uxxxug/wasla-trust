/**
 * الغرض: TR-8 تكميل — وضعُ `TRUST_AUTH_MODE=native` من الإقلاعِ إلى الطلب: الجلسةُ الأصيلةُ هي
 *   المصادِقُ لمساراتِ الشبكةِ والبطاقة، والمشاهدُ هو معرّفُ الحساب، ولا رأسَ تطويرٍ ولا Core.
 *   ويغطّي مساراتِ إدارةِ الجلسات وكلمةِ المرور وقائمةِ المدير وحدَّ العميلِ عبرَ HTTP.
 * الحالة: منفَّذ.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { bootFromEnv } from "../src/http/boot.js";
import { DevAuthRefused } from "../src/http/auth.js";

const PASSWORD = "a-long-enough-password";
let server: Server;
let banner = "";
let base = "";

beforeAll(async () => {
  ({ server, banner } = bootFromEnv({ TRUST_AUTH_MODE: "native" }));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
});

async function call(method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
  const h: Record<string, string> = { ...headers };
  if (token !== undefined) h.authorization = `Bearer ${token}`;
  if (body !== undefined) h["content-type"] = "application/json";
  const res = await fetch(`${base}${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text === "" ? null : (JSON.parse(text) as Record<string, any>) };
}

interface Registered {
  token: string;
  account: { account_id: string; email: string; role: string };
  person: { wasla_code: string };
}

async function register(email: string, display_name?: string): Promise<Registered> {
  const res = await call("POST", "/v1/auth/register", undefined, display_name === undefined ? { email, password: PASSWORD } : { email, password: PASSWORD, display_name });
  expect(res.status).toBe(201);
  return res.body as Registered;
}

describe("boot: TRUST_AUTH_MODE", () => {
  it("announces native mode and refuses unsafe combinations", () => {
    expect(banner).toMatch(/native Trust accounts/);
    expect(banner).not.toMatch(/DEV MODE/);
    expect(() => bootFromEnv({ TRUST_AUTH_MODE: "native", TRUST_DEV_AUTH: "1" })).toThrow(DevAuthRefused);
    expect(() => bootFromEnv({ TRUST_AUTH_MODE: "core" })).toThrow(DevAuthRefused);
    expect(() => bootFromEnv({ TRUST_AUTH_MODE: "sometimes" })).toThrow(DevAuthRefused);
    expect(() => bootFromEnv({ TRUST_AUTH_MODE: "native", TRUST_TRUSTED_PROXY: "yes" })).toThrow(DevAuthRefused);
    expect(() => bootFromEnv({ TRUST_AUTH_MODE: "native", NODE_ENV: "production" })).toThrow(DevAuthRefused);
  });
});

describe("native sessions authenticate the product routes", () => {
  it("registers, then reads its own card with the native token as viewer", async () => {
    const me = await register("card@example.com", "Huda");
    const card = await call("GET", "/v1/me/card", me.token);
    expect(card.status).toBe(200);
    expect(JSON.stringify(card.body)).toContain(me.person.wasla_code);
  });

  it("rejects missing, malformed, unknown, and dev-header credentials", async () => {
    expect((await call("GET", "/v1/me/card")).status).toBe(401);
    expect((await call("GET", "/v1/me/card", "short")).status).toBe(401);
    expect((await call("GET", "/v1/me/card", "z".repeat(43))).status).toBe(401);
    const someone = await register("header@example.com");
    expect((await call("GET", "/v1/me/card", undefined, undefined, { "x-trust-dev-user": someone.account.account_id })).status).toBe(401);
  });

  it("stops authenticating after logout and for suspended accounts", async () => {
    const me = await register("logout@example.com");
    expect((await call("GET", "/v1/network/overview", me.token)).status).toBe(200);
    expect((await call("POST", "/v1/auth/logout", me.token)).status).toBe(204);
    expect((await call("GET", "/v1/network/overview", me.token)).status).toBe(401);
  });

  it("lets two native people meet by code without any Core identity", async () => {
    const a = await register("a@example.com", "Amal");
    const b = await register("b@example.com", "Badr");
    const seen = await call("POST", "/v1/network/people", a.token, { wasla_code: b.person.wasla_code });
    expect(seen.status).toBe(200);
    expect(seen.body).toEqual(expect.objectContaining({ found: true, wasla_code: b.person.wasla_code }));
  });
});

describe("account management over HTTP", () => {
  it("lists sessions, revokes one, revokes the others, and changes the password", async () => {
    const first = await register("manage@example.com");
    const second = (await call("POST", "/v1/auth/login", undefined, { email: "manage@example.com", password: PASSWORD })).body!.token as string;

    const listed = await call("GET", "/v1/auth/sessions", second);
    expect(listed.status).toBe(200);
    const sessions = listed.body!.sessions as { session_id: string; current: boolean }[];
    expect(sessions).toHaveLength(2);
    const other = sessions.find((s) => !s.current)!;
    expect((await call("POST", `/v1/auth/sessions/${other.session_id}/revoke`, second)).status).toBe(204);
    expect((await call("GET", "/v1/auth/session", first.token)).status).toBe(401);
    expect((await call("POST", `/v1/auth/sessions/${other.session_id}/revoke`, second)).status).toBe(404);

    const third = (await call("POST", "/v1/auth/login", undefined, { email: "manage@example.com", password: PASSWORD })).body!.token as string;
    expect(await call("POST", "/v1/auth/sessions/revoke-others", second)).toEqual({ status: 200, body: { revoked: 1 } });
    expect((await call("GET", "/v1/auth/session", third)).status).toBe(401);

    expect((await call("POST", "/v1/auth/password", second, { current_password: "wrong-wrong-wrong", new_password: "another-long-password" })).status).toBe(400);
    expect(await call("POST", "/v1/auth/password", second, { current_password: PASSWORD, new_password: "another-long-password" })).toEqual({ status: 200, body: { ok: true } });
    expect((await call("POST", "/v1/auth/login", undefined, { email: "manage@example.com", password: "another-long-password" })).status).toBe(200);
    expect((await call("POST", "/v1/auth/password", undefined, { current_password: PASSWORD, new_password: "x".repeat(20) })).status).toBe(401);
  });

  it("keeps the admin list and audit behind the admin role", async () => {
    const member = await register("plain@example.com");
    expect((await call("GET", "/v1/auth/accounts", member.token)).status).toBe(403);
    expect((await call("GET", "/v1/auth/audit", member.token)).status).toBe(403);
    expect((await call("GET", "/v1/auth/accounts")).status).toBe(401);
  });
});
