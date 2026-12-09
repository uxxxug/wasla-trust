/**
 * TR-6: التحقّقُ الحقيقيُّ من جلسةِ Core (`docs/SECURITY.md` S-1).
 * Core هنا خادمُ HTTP حقيقيٌّ على منفذٍ عشوائيٍّ يحاكي عقدَ `GET /v1/sessions/current` (لا mock للدالّة):
 * الاختباراتُ تُثبتُ أنّ الهويّةَ تأتي من جوابِ Core وحدَه، وأنّ كلَّ فشلٍ يُغلِقُ البابَ.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { AuthUnavailable, authFromEnv, type Authenticator, coreSessionAuthenticator, DevAuthRefused } from "../src/http/auth.js";
import { bootFromEnv } from "../src/http/boot.js";
import { createTrustServer } from "../src/http/app.js";
import { createMemoryTrustStore } from "../src/trust/store/memory.js";

const ALICE = "11111111-1111-4111-8111-111111111111";
const MALLORY = "22222222-2222-4222-8222-222222222222";
const SESSION = "33333333-3333-4333-8333-333333333333";
const TOKEN_ALICE = "alice-token-0123456789abcdef";
const TOKEN_REVOKED = "revoked-token-0123456789abcdef";
const TOKEN_SERVICE = "service-token-0123456789abcdef";
const TOKEN_BROKEN = "broken-token-0123456789abcdef";
const TOKEN_5XX = "five-hundred-token-0123456789";
const TOKEN_SLOW = "slow-token-0123456789abcdef0";
const TOKEN_REDIRECT = "redirect-token-0123456789abc";

let core: Server;
let coreUrl: string;
let coreCalls: Array<{ auth: string | undefined; identityHeader: string | undefined }> = [];

function principal(identity: string, extra: Record<string, unknown> = {}) {
  return {
    principal_id: identity,
    identity_id: identity,
    session_id: SESSION,
    organization_ids: [],
    roles: [],
    permissions: [],
    service_name: null,
    ...extra,
  };
}

function fakeCore(request: IncomingMessage, response: ServerResponse): void {
  coreCalls.push({
    auth: request.headers.authorization,
    identityHeader: request.headers["x-identity-id"] as string | undefined,
  });
  const json = (status: number, body: unknown) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  };
  if (request.url !== "/v1/sessions/current" || request.method !== "GET") return json(404, {});
  const token = /^Bearer (.+)$/.exec(request.headers.authorization ?? "")?.[1];
  if (token === TOKEN_ALICE) return json(200, principal(ALICE));
  if (token === TOKEN_REVOKED) return json(401, { code: "unauthenticated", retryable: false });
  if (token === TOKEN_SERVICE) return json(200, principal(ALICE, { service_name: "market" }));
  if (token === TOKEN_BROKEN) return json(200, { identity_id: "not-a-uuid" });
  if (token === TOKEN_5XX) return json(500, { code: "internal" });
  if (token === TOKEN_REDIRECT) {
    response.writeHead(302, { location: "http://127.0.0.1:1/elsewhere" });
    return void response.end();
  }
  if (token === TOKEN_SLOW) return; // never answers
  return json(401, { code: "unauthenticated" });
}

beforeAll(async () => {
  core = createServer(fakeCore);
  await new Promise<void>((resolve) => core.listen(0, "127.0.0.1", resolve));
  coreUrl = `http://127.0.0.1:${(core.address() as AddressInfo).port}`;
});
afterAll(async () => {
  core.closeAllConnections();
  await new Promise((resolve) => core.close(resolve));
});

const fakeRequest = (headers: Record<string, string>) => ({ headers }) as unknown as IncomingMessage;

describe("coreSessionAuthenticator", () => {
  // Core's port is only known after `beforeAll`, so the authenticator is built lazily, not at collection time.
  const auth: Authenticator = (request) => coreSessionAuthenticator({ baseUrl: coreUrl, timeoutMs: 400 })(request);

  it("takes the identity from Core's answer and forwards only the bearer token", async () => {
    coreCalls = [];
    const who = await auth(fakeRequest({ authorization: `Bearer ${TOKEN_ALICE}`, "x-identity-id": MALLORY }));
    expect(who).toBe(ALICE);
    expect(coreCalls).toHaveLength(1);
    expect(coreCalls[0]!.auth).toBe(`Bearer ${TOKEN_ALICE}`);
    expect(coreCalls[0]!.identityHeader).toBeUndefined();
  });

  it("ignores a forged x-identity-id when there is no token, and does not even call Core", async () => {
    coreCalls = [];
    expect(await auth(fakeRequest({ "x-identity-id": ALICE }))).toBeNull();
    expect(coreCalls).toHaveLength(0);
  });

  it.each([
    ["not a bearer scheme", "Basic abcdefghijklmnopqrstuv"],
    ["too short", "Bearer short"],
    ["control characters", "Bearer abcdefghijklmnop\r\nX-Evil: 1"],
    ["empty", "Bearer "],
  ])("rejects a malformed Authorization header locally (%s)", async (_name, header) => {
    coreCalls = [];
    expect(await auth(fakeRequest({ authorization: header }))).toBeNull();
    expect(coreCalls).toHaveLength(0);
  });

  it("answers null (401) for an expired, revoked or unknown session", async () => {
    expect(await auth(fakeRequest({ authorization: `Bearer ${TOKEN_REVOKED}` }))).toBeNull();
    expect(await auth(fakeRequest({ authorization: "Bearer unknown-token-0123456789abc" }))).toBeNull();
  });

  it("refuses a service credential: a service is not a person", async () => {
    expect(await auth(fakeRequest({ authorization: `Bearer ${TOKEN_SERVICE}` }))).toBeNull();
  });

  it.each([
    ["Core answers 5xx", TOKEN_5XX],
    ["Core answers a body that breaks the contract", TOKEN_BROKEN],
    ["Core answers with a redirect", TOKEN_REDIRECT],
    ["Core never answers (timeout)", TOKEN_SLOW],
  ])("fails closed with AuthUnavailable when %s", async (_name, token) => {
    await expect(auth(fakeRequest({ authorization: `Bearer ${token}` }))).rejects.toBeInstanceOf(AuthUnavailable);
  });

  it("fails closed when Core is unreachable", async () => {
    const dead = coreSessionAuthenticator({ baseUrl: "http://127.0.0.1:1", timeoutMs: 400 });
    await expect(dead(fakeRequest({ authorization: `Bearer ${TOKEN_ALICE}` }))).rejects.toBeInstanceOf(AuthUnavailable);
  });
});

describe("Trust HTTP behind Core session auth", () => {
  let trust: Server;
  let trustUrl: string;
  beforeAll(async () => {
    const store = createMemoryTrustStore();
    trust = createTrustServer({
      deps: { store, signer: () => null },
      authenticate: coreSessionAuthenticator({ baseUrl: coreUrl, timeoutMs: 400 }),
    });
    await new Promise<void>((resolve) => trust.listen(0, "127.0.0.1", resolve));
    trustUrl = `http://127.0.0.1:${(trust.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    trust.closeAllConnections();
    await new Promise((resolve) => trust.close(resolve));
  });

  it("x-identity-id alone is 401 — the header is no longer an identity", async () => {
    const res = await fetch(`${trustUrl}/v1/me/card`, { headers: { "x-identity-id": ALICE } });
    expect(res.status).toBe(401);
  });

  it("a revoked session is 401", async () => {
    const res = await fetch(`${trustUrl}/v1/me/export`, { headers: { authorization: `Bearer ${TOKEN_REVOKED}` } });
    expect(res.status).toBe(401);
  });

  it("a valid session reaches the route as the identity Core named (unknown person => 409, not 401)", async () => {
    const res = await fetch(`${trustUrl}/v1/me/card`, { headers: { authorization: `Bearer ${TOKEN_ALICE}` } });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ code: "ACTOR_UNAVAILABLE" });
  });

  it("a forged x-identity-id next to a valid token cannot change who the caller is", async () => {
    const res = await fetch(`${trustUrl}/v1/me/card`, {
      headers: { authorization: `Bearer ${TOKEN_ALICE}`, "x-identity-id": MALLORY },
    });
    expect(res.status).toBe(409); // resolved as ALICE (unknown person), never as MALLORY
  });

  it("Core outage is 503 auth_unavailable, never a pass-through and never a 500", async () => {
    const res = await fetch(`${trustUrl}/v1/network/overview`, { headers: { authorization: `Bearer ${TOKEN_5XX}` } });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ code: "auth_unavailable" });
  });

  it("/health needs no session (liveness only) and says nothing about identity", async () => {
    const res = await fetch(`${trustUrl}/health`);
    expect(res.status).toBe(200);
  });
});

describe("authFromEnv / bootFromEnv — fail-closed boot", () => {
  it.each([
    [{}],
    [{ NODE_ENV: "production" }],
    [{ NODE_ENV: "production", TRUST_DEV_AUTH: "1", CORE_BASE_URL: "https://core.example" }],
    [{ NODE_ENV: "production", TRUST_DEV_AUTH: "1" }],
    [{ TRUST_DEV_AUTH: "1", CORE_BASE_URL: "https://core.example" }],
    [{ CORE_BASE_URL: "not a url" }],
    [{ CORE_BASE_URL: "ftp://core.example" }],
    [{ NODE_ENV: "production", CORE_BASE_URL: "http://core.example", DATABASE_URL: "postgresql://x@127.0.0.1:1/x" }],
    [{ CORE_BASE_URL: "https://core.example", CORE_TIMEOUT_MS: "5" }],
    [{ CORE_BASE_URL: "https://core.example", CORE_TIMEOUT_MS: "abc" }],
  ])("refuses to start with %o", (env) => {
    expect(() => bootFromEnv(env)).toThrow(DevAuthRefused);
  });

  it("production without DATABASE_URL is refused even with valid Core auth", () => {
    expect(() => bootFromEnv({ NODE_ENV: "production", CORE_BASE_URL: "https://core.example" })).toThrow(/DATABASE_URL/);
  });

  it("core mode boots with no dev enrollment and no dev page, and says so", async () => {
    const { server, banner } = bootFromEnv({ CORE_BASE_URL: coreUrl });
    expect(banner).toMatch(/core session auth/);
    expect(banner).not.toMatch(/UNSAFE/);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const enroll = await fetch(`${base}/v1/dev/enrollments`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN_ALICE}` },
        body: JSON.stringify({ display_name: "x" }),
      });
      expect(enroll.status).toBe(404);
      expect((await fetch(`${base}/`)).status).toBe(401); // no dev page: falls to the authenticated router
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("authFromEnv reports the mode", () => {
    expect(authFromEnv({ CORE_BASE_URL: "https://core.example" }).mode).toBe("core");
    expect(authFromEnv({ TRUST_DEV_AUTH: "1" }).mode).toBe("dev");
  });
});
