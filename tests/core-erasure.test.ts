/**
 * Purpose: Trust's party in Core's account-link erasure (Core #153, `POST /v1/account-links/erase`).
 *   Contract parsing, retry/idempotency rules, `retained` ≠ `complete`, no raw contact data in the
 *   ledger/view/request, and the admin erase route wiring. PostgreSQL ledger: tests/pg/core-erasure.test.ts.
 * Status: implemented.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import {
  CORE_ERASE_PATH,
  CORE_ERASE_REASON,
  coreErasureClientFromEnv,
  createCoreErasureClient,
  createCoreErasureService,
  createMemoryCoreErasureStore,
  parseAccountBasisErasure,
  type CoreErasureClient,
} from "../src/verification/core-erasure.js";
import { CoreLinksConfigRefused } from "../src/verification/core-links.js";
import { createTrustServer } from "../src/http/app.js";
import { nativeSessionAuthenticator } from "../src/http/auth.js";
import { createMemoryTrustStore } from "../src/trust/store/memory.js";
import { createAccountService } from "../src/trust/accounts.js";
import { createVerificationService } from "../src/verification/service.js";
import { createMemoryVerificationStore } from "../src/verification/store.js";
import { createContactService, createFakeOtpSender, createMemoryContactStore } from "../src/verification/contact.js";

const ACC = "0f8fad5b-d9cb-469f-a165-70867728950e";
const LINK = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const PHONE = "+966500004321";

function body(over: Record<string, unknown> = {}) {
  return {
    account_id: ACC,
    system: "wasla-trust",
    link_ended: true,
    erased_account_links: 1,
    erased_review_cases: 0,
    erasure_complete: true,
    erased_identity_links: [{ identity_link_id: LINK, channel_type: "phone" }],
    retained_identity_links: [],
    ...over,
  };
}
const retainedBody = () =>
  body({ erasure_complete: false, erased_identity_links: [], retained_identity_links: [{ identity_link_id: LINK, channel_type: "phone", reason: "active_link:wasla-market" }] });
const zero = () => body({ link_ended: false, erased_account_links: 0, erased_identity_links: [] });

function fakeFetch(responses: Array<{ status: number; body?: unknown; headers?: Record<string, string> } | "network">) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const impl = (async (url: URL | string, init: RequestInit) => {
    calls.push({ url: String(url), init });
    const next = responses.length > 1 ? responses.shift()! : responses[0]!;
    if (next === "network") throw new TypeError("fetch failed");
    return new Response(next.body === undefined ? "" : JSON.stringify(next.body), { status: next.status, headers: next.headers ?? {} });
  }) as unknown as typeof fetch;
  return { impl, calls, responses };
}

function clock(start = "2026-12-01T00:00:00.000Z") {
  let t = Date.parse(start);
  return { now: () => new Date(t), advance: (ms: number) => (t += ms) };
}

describe("AccountBasisErasure parser (Core #153 contract)", () => {
  it("accepts the documented shape and keeps only ids, enums and counts", () => {
    const parsed = parseAccountBasisErasure({ ...body(), basis_external_id: PHONE, extra: { destination: PHONE } }, ACC);
    expect(parsed).toEqual({ account_id: ACC, link_ended: true, erased_account_links: 1, erased_review_cases: 0, erased_identity_links: 1, erasure_complete: true, retained: [] });
    expect(JSON.stringify(parsed)).not.toContain("4321");
  });
  it("refuses a missing field, a wrong account or system, bad enums and negative counts", () => {
    const { retained_identity_links: _, ...missing } = body();
    expect(parseAccountBasisErasure(missing, ACC)).toBeNull();
    expect(parseAccountBasisErasure(body({ account_id: LINK }), ACC)).toBeNull();
    expect(parseAccountBasisErasure(body({ system: "wasla-market" }), ACC)).toBeNull();
    expect(parseAccountBasisErasure(body({ erased_account_links: -1 }), ACC)).toBeNull();
    expect(parseAccountBasisErasure(body({ erased_identity_links: [{ identity_link_id: LINK, channel_type: "fax" }] }), ACC)).toBeNull();
    expect(
      parseAccountBasisErasure(body({ erasure_complete: false, retained_identity_links: [{ identity_link_id: LINK, channel_type: "phone", reason: "because" }] }), ACC),
    ).toBeNull();
    expect(parseAccountBasisErasure(null, ACC)).toBeNull();
  });
  it("refuses erasure_complete that disagrees with retained_identity_links (both directions)", () => {
    expect(parseAccountBasisErasure(body({ erasure_complete: false }), ACC)).toBeNull();
    expect(parseAccountBasisErasure({ ...retainedBody(), erasure_complete: true }, ACC)).toBeNull();
  });
  it("refuses a retained entry whose reason Trust does not accept (fail closed, owner decision §6.2)", () => {
    for (const reason of ["retired_reason", "", "ACTIVE_LINK:wasla-market"]) {
      expect(parseAccountBasisErasure(body({ erasure_complete: false, retained_identity_links: [{ identity_link_id: LINK, channel_type: "phone", reason }] }), ACC)).toBeNull();
    }
  });
  it("never copies a raw value even if Core puts one in a retained entry", () => {
    const parsed = parseAccountBasisErasure(
      body({ erasure_complete: false, retained_identity_links: [{ identity_link_id: LINK, channel_type: "phone", reason: "active_link:wasla-market", external_id: PHONE }] }),
      ACC,
    );
    expect(parsed?.retained).toEqual([{ identity_link_id: LINK, channel_type: "phone", reason: "active_link:wasla-market" }]);
  });
});

describe("Core erasure client", () => {
  it("POSTs {account_id, reason} with the service bearer to the documented path — no contact data", async () => {
    const f = fakeFetch([{ status: 200, body: body() }]);
    const client = createCoreErasureClient({ baseUrl: "https://core.example", serviceToken: "svc-token", fetch: f.impl });
    expect((await client.erase(ACC)).ok).toBe(true);
    expect(f.calls[0]!.url).toBe(`https://core.example${CORE_ERASE_PATH}`);
    expect(f.calls[0]!.init.method).toBe("POST");
    expect(JSON.parse(String(f.calls[0]!.init.body))).toEqual({ account_id: ACC, reason: CORE_ERASE_REASON });
    expect((f.calls[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer svc-token");
  });
  it("maps statuses: 429 (+retry-after), 503/500/408/network, 401/403, 400/422, other, bad JSON", async () => {
    const code = async (r: Parameters<typeof fakeFetch>[0][number]) => {
      const res = await createCoreErasureClient({ baseUrl: "https://core.example", serviceToken: "t", fetch: fakeFetch([r]).impl }).erase(ACC);
      return res.ok ? "ok" : res.error;
    };
    expect(await code({ status: 429, body: { code: "rate_limited" }, headers: { "retry-after": "17" } })).toEqual({ code: "CORE_RATE_LIMITED", retryAfterSeconds: 17 });
    expect(await code({ status: 429, headers: { "retry-after": "0" } })).toEqual({ code: "CORE_RATE_LIMITED", retryAfterSeconds: 1 });
    expect(await code({ status: 429, headers: { "retry-after": "soon" } })).toEqual({ code: "CORE_RATE_LIMITED" });
    for (const s of [503, 500, 408]) expect(await code({ status: s, body: { code: "unavailable" } })).toEqual({ code: "CORE_UNAVAILABLE" });
    expect(await code("network")).toEqual({ code: "CORE_UNAVAILABLE" });
    for (const s of [401, 403]) expect(await code({ status: s })).toEqual({ code: "CORE_REFUSED" });
    for (const s of [400, 422]) expect(await code({ status: s })).toEqual({ code: "CORE_INVALID_REQUEST" });
    expect(await code({ status: 404 })).toEqual({ code: "CORE_CONTRACT_VIOLATION" });
    expect(await code({ status: 200, body: { nope: true } })).toEqual({ code: "CORE_CONTRACT_VIOLATION" });
  });
  it("shares the account-links configuration rules (both or neither; https in production)", () => {
    expect(coreErasureClientFromEnv({})).toBeNull();
    expect(() => coreErasureClientFromEnv({ TRUST_CORE_LINKS_URL: "https://core.example" })).toThrow(CoreLinksConfigRefused);
    expect(() => coreErasureClientFromEnv({ NODE_ENV: "production", TRUST_CORE_LINKS_URL: "http://core.example", TRUST_CORE_SERVICE_TOKEN: "t" })).toThrow(CoreLinksConfigRefused);
    expect(coreErasureClientFromEnv({ TRUST_CORE_LINKS_URL: "https://core.example", TRUST_CORE_SERVICE_TOKEN: "t" })).not.toBeNull();
  });
});

function scripted(results: Array<Awaited<ReturnType<CoreErasureClient["erase"]>>>): CoreErasureClient & { calls: number } {
  const c = {
    calls: 0,
    async erase() {
      c.calls += 1;
      return results.length > 1 ? results.shift()! : results[0]!;
    },
  };
  return c;
}
const okOf = (b: unknown) => ({ ok: true as const, value: parseAccountBasisErasure(b, ACC)! });
const errOf = (code: "CORE_UNAVAILABLE" | "CORE_RATE_LIMITED" | "CORE_REFUSED", retryAfterSeconds?: number) => ({
  ok: false as const,
  error: { code, ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }) },
});

describe("Core erasure service (ledger state machine)", () => {
  it("complete on first answer; a repeat request does not call Core again and stays complete", async () => {
    const store = createMemoryCoreErasureStore();
    const core = scripted([okOf(body())]);
    const s = createCoreErasureService({ store, core });
    const first = await s.request(ACC);
    expect(first.ok && first.value).toMatchObject({ state: "complete", complete: true, attempts: 1, link_ended: true, erased: { account_links: 1, identity_links: 1 }, owner: "wasla-core" });
    const again = await s.request(ACC);
    expect(again.ok && again.value.state).toBe("complete");
    expect(core.calls).toBe(1);
  });

  it("an unknown account (Core: 200, zero counts, complete) is complete", async () => {
    const s = createCoreErasureService({ store: createMemoryCoreErasureStore(), core: scripted([okOf(body({ link_ended: false, erased_account_links: 0, erased_identity_links: [] }))]) });
    const r = await s.request(ACC);
    expect(r.ok && r.value).toMatchObject({ state: "complete", complete: true, link_ended: false, erased: { account_links: 0, review_cases: 0, identity_links: 0 } });
  });

  it("retained is NOT complete, is re-checked later, and completes with zero counts once Core releases it", async () => {
    const c = clock();
    const store = createMemoryCoreErasureStore();
    const core = scripted([okOf(retainedBody()), okOf(zero())]);
    const s = createCoreErasureService({ store, core, now: c.now, cadence: { baseBackoffMs: 1000, maxBackoffMs: 8000, retainedRecheckMs: 60_000 } });
    const first = await s.request(ACC);
    expect(first.ok && first.value).toMatchObject({ state: "retained", complete: false, retained: [{ identity_link_id: LINK, channel_type: "phone", reason: "active_link:wasla-market" }] });
    expect(first.ok && first.value.next_attempt_at).toBe("2026-12-01T00:01:00.000Z");
    expect((await s.retryDue()).ok && core.calls).toBe(1); // not due yet
    c.advance(60_000);
    const pass = await s.retryDue();
    expect(pass.ok && pass.value).toEqual({ attempted: 1, complete: 1, retained: 0, pending: 0, failed: 0 });
    const v = await s.status(ACC);
    // Counts accumulate across attempts: the later zero-count answer keeps the earlier erasure counts.
    expect(v.ok && v.value).toMatchObject({ state: "complete", attempts: 2, retained: [], erased: { account_links: 1 } });
  });

  it("503/network stays pending with exponential backoff; 429 honours retry-after when longer", async () => {
    const c = clock();
    const core = scripted([errOf("CORE_UNAVAILABLE"), errOf("CORE_UNAVAILABLE"), errOf("CORE_RATE_LIMITED", 30), okOf(body())]);
    const s = createCoreErasureService({ store: createMemoryCoreErasureStore(), core, now: c.now, cadence: { baseBackoffMs: 1000, maxBackoffMs: 8000, retainedRecheckMs: 60_000 } });
    const r1 = await s.request(ACC);
    expect(r1.ok && r1.value).toMatchObject({ state: "pending", complete: false, last_error: "CORE_UNAVAILABLE", next_attempt_at: "2026-12-01T00:00:01.000Z" });
    c.advance(1000);
    await s.retryDue();
    let v = await s.status(ACC);
    expect(v.ok && v.value).toMatchObject({ state: "pending", attempts: 2, next_attempt_at: "2026-12-01T00:00:03.000Z" });
    c.advance(2000);
    await s.retryDue();
    v = await s.status(ACC);
    expect(v.ok && v.value).toMatchObject({ state: "pending", attempts: 3, last_error: "CORE_RATE_LIMITED", next_attempt_at: "2026-12-01T00:00:33.000Z" });
    c.advance(29_000);
    expect((await s.retryDue()).ok && core.calls).toBe(3);
    c.advance(1000);
    await s.retryDue();
    v = await s.status(ACC);
    expect(v.ok && v.value).toMatchObject({ state: "complete", attempts: 4, last_error: null, next_attempt_at: null });
  });

  it("a refusal (401/403) is failed, not complete, and still retried at the max backoff", async () => {
    const c = clock();
    const core = scripted([errOf("CORE_REFUSED"), okOf(body())]);
    const s = createCoreErasureService({ store: createMemoryCoreErasureStore(), core, now: c.now, cadence: { baseBackoffMs: 1000, maxBackoffMs: 8000, retainedRecheckMs: 60_000 } });
    const r = await s.request(ACC);
    expect(r.ok && r.value).toMatchObject({ state: "failed", complete: false, last_error: "CORE_REFUSED", next_attempt_at: "2026-12-01T00:00:08.000Z" });
    c.advance(8000);
    await s.retryDue();
    const v = await s.status(ACC);
    expect(v.ok && v.value?.state).toBe("complete");
  });

  it("without a Core client the row is pending (CORE_ERASURE_DISABLED), never complete, and is sent by the first configured run", async () => {
    const store = createMemoryCoreErasureStore();
    const off = createCoreErasureService({ store, core: null });
    const r = await off.request(ACC);
    expect(r.ok && r.value).toMatchObject({ state: "pending", complete: false, attempts: 0, last_error: "CORE_ERASURE_DISABLED" });
    expect((await off.retryDue()).ok).toBe(true);
    const on = createCoreErasureService({ store, core: scripted([okOf(body())]) });
    const pass = await on.retryDue();
    expect(pass.ok && pass.value.complete).toBe(1);
  });

  it("complete is terminal in the store: a late write cannot downgrade it", async () => {
    const store = createMemoryCoreErasureStore();
    const s = createCoreErasureService({ store, core: scripted([okOf(body())]) });
    await s.request(ACC);
    const cur = await store.get(ACC);
    const late = await store.record({ ...cur.ok && cur.value!, state: "pending", completed_at: null, next_attempt_at: new Date().toISOString() } as never, (cur.ok && cur.value!) as never);
    expect(late.ok && late.value.state).toBe("complete");
  });

  it("a stale attempt (inline request racing the retry worker) cannot downgrade retained or lose counts", async () => {
    // The inline attempt in request() and a retry worker can hold the same due row at once: open()
    // makes it due now. The slower answer must not overwrite the newer recorded one.
    const store = createMemoryCoreErasureStore();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let inFlight!: () => void;
    const started = new Promise<void>((r) => (inFlight = r));
    let n = 0;
    const core: CoreErasureClient = {
      async erase() {
        n += 1;
        if (n === 1) {
          inFlight();
          await gate;
          return errOf("CORE_UNAVAILABLE");
        }
        return okOf(retainedBody());
      },
    };
    const s = createCoreErasureService({ store, core, cadence: { baseBackoffMs: 1000, maxBackoffMs: 8000, retainedRecheckMs: 60_000 } });
    const inline = s.request(ACC);
    await started;
    const pass = await s.retryDue();
    expect(pass.ok && pass.value.retained).toBe(1);
    release();
    const late = await inline;
    expect(late.ok && late.value).toMatchObject({ state: "retained", attempts: 2, erased: { account_links: 1 }, retained: [{ identity_link_id: LINK }] });
    const v = await s.status(ACC);
    expect(v.ok && v.value).toMatchObject({ state: "retained", attempts: 2, erased: { account_links: 1 }, retained: [{ identity_link_id: LINK }] });
    const ev = await store.events(ACC);
    // Every attempt is in the trail, and from_state is the stored state, not the stale one.
    expect(ev.ok && ev.value.map((e) => `${e.from_state}->${e.to_state}:${e.error ?? "-"}`)).toEqual([
      "null->pending:-",
      "pending->retained:-",
      "retained->retained:CORE_UNAVAILABLE",
    ]);
  });

  it("a stale successful answer adds its own counts instead of overwriting newer ones", async () => {
    const store = createMemoryCoreErasureStore();
    const s = createCoreErasureService({ store, core: scripted([okOf(retainedBody())]) });
    await s.request(ACC);
    const base = await store.get(ACC);
    if (!base.ok || base.value === null) throw new Error("missing");
    // A newer attempt records 1 erased account link; then a stale one (same base) records 0 more.
    const newer = await store.record({ ...base.value, attempts: base.value.attempts + 1, erased_account_links: base.value.erased_account_links + 1, updated_at: "2030-01-01T00:00:00.000Z" }, base.value);
    expect(newer.ok && newer.value.erased_account_links).toBe(base.value.erased_account_links + 1);
    const stale = await store.record({ ...base.value, attempts: base.value.attempts + 1, updated_at: "2030-01-01T00:00:01.000Z" }, base.value);
    expect(stale.ok && stale.value).toMatchObject({ state: "retained", erased_account_links: base.value.erased_account_links + 1 });
  });

  it("refuses a non-UUID account id before touching the ledger or Core", async () => {
    const core = scripted([okOf(body())]);
    const s = createCoreErasureService({ store: createMemoryCoreErasureStore(), core });
    expect((await s.request(PHONE)).ok).toBe(false);
    expect(core.calls).toBe(0);
  });

  it("the ledger and its events never hold a raw value", async () => {
    const store = createMemoryCoreErasureStore();
    const f = fakeFetch([{ status: 200, body: { ...retainedBody(), basis_external_id: PHONE, retained_identity_links: [{ identity_link_id: LINK, channel_type: "phone", reason: "active_link:wasla-market", external_id: PHONE }] } }]);
    const s = createCoreErasureService({ store, core: createCoreErasureClient({ baseUrl: "https://core.example", serviceToken: "t", fetch: f.impl }) });
    const view = await s.request(ACC);
    const row = await store.get(ACC);
    const events = await store.events(ACC);
    const all = JSON.stringify([view, row, events]);
    expect(all).not.toContain("4321");
    expect(all).not.toContain("external_id");
    expect(events.ok && events.value.map((e) => e.to_state)).toEqual(["pending", "retained"]);
  });
});

// ── Admin erase route wiring ────────────────────────────────────────────────────
const PASSWORD = "a-long-enough-password";
let server: Server;
let base = "";
const coreFetch = fakeFetch([{ status: 503, body: { code: "unavailable" } }]);
let trustStore: ReturnType<typeof createMemoryTrustStore>;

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
  const email = createFakeOtpSender("email");
  const contact = createContactService({ store: createMemoryContactStore(), verification, senders: { email, sms: null }, secret: "test-otp-secret-0123456789abcdef0123456789" });
  const coreErasure = createCoreErasureService({
    store: createMemoryCoreErasureStore(),
    core: createCoreErasureClient({ baseUrl: "https://core.example", serviceToken: "t", fetch: coreFetch.impl }),
  });
  server = createTrustServer({ deps: { store, signer: () => null }, authenticate: nativeSessionAuthenticator(accounts), accounts, verification, contact, coreErasure });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const a = server.address();
  if (a === null || typeof a === "string") throw new Error("no port");
  base = `http://127.0.0.1:${a.port}`;
});
afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
});

async function call(method: string, path: string, token?: string, b?: unknown) {
  const headers: Record<string, string> = {};
  if (token !== undefined) headers.authorization = `Bearer ${token}`;
  if (b !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${base}${path}`, { method, headers, body: b === undefined ? undefined : JSON.stringify(b) });
  const text = await res.text();
  return { status: res.status, text, body: text === "" ? null : (JSON.parse(text) as Record<string, any>) };
}

describe("admin erase → Core erasure", () => {
  it("reports Core's part honestly: 503 from Core ⇒ 200 with core_erasure pending (not complete); a repeat completes it", async () => {
    const reg = await call("POST", "/v1/auth/register", undefined, { email: "core-erase-me@example.com", password: PASSWORD });
    const id = reg.body!.account.account_id as string;
    const admin = await call("POST", "/v1/auth/register", undefined, { email: "core-erase-admin@example.com", password: PASSWORD });
    const adminId = admin.body!.account.account_id as string;
    expect(
      (await trustStore.updateAccount({ accountId: adminId, role: "admin", at: new Date(), audit: { event: "account.role_changed", account_id: adminId, actor_account_id: null, detail: "admin" } })).ok,
    ).toBe(true);
    const t = admin.body!.token as string;
    const first = await call("POST", `/v1/admin/verification/subjects/${id}/erase`, t, { reason_code: "subject_request" });
    expect(first.status).toBe(200);
    expect(first.body!.core_erasure).toMatchObject({ state: "pending", complete: false, last_error: "CORE_UNAVAILABLE", owner: "wasla-core" });
    expect(JSON.parse(String(coreFetch.calls.at(-1)!.init.body))).toEqual({ account_id: id, reason: CORE_ERASE_REASON });
    expect(String(coreFetch.calls.at(-1)!.init.body)).not.toContain("example.com");

    // Core recovers: the same request (idempotent end to end) now completes Core's part.
    coreFetch.responses.splice(0, coreFetch.responses.length, { status: 200, body: { ...body(), account_id: id } });
    const again = await call("POST", `/v1/admin/verification/subjects/${id}/erase`, t, { reason_code: "subject_request" });
    expect(again.status).toBe(200);
    expect(again.body!.core_erasure).toMatchObject({ state: "complete", complete: true, attempts: 2 });
  });
});
