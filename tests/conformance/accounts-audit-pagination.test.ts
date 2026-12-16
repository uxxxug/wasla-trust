/**
 * الغرض: P3 (سجلُّ الثقة) — `auditLog` كانَ يعيدُ جدولَ التدقيقِ كلَّه بلا حدّ، والجدولُ إلحاقيٌّ ينمو مع كلِّ
 *   محاولةِ دخول (ومنها المحجوبة)، فيكبرُ جوابُ المديرِ بلا سقف. الآن: صفحةٌ بمفتاحِ `id` (افتراضياً 100،
 *   سقفُها 200) و`next_after`. على الذاكرةِ وعلى PostgreSQL، وعبرَ HTTP.
 * الحالة: منفَّذ.
 */
import { expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import { accountConformance, type AccountWorld } from "./account-backends.js";
import { ACCOUNT_LIMITS } from "../../src/trust/accounts.js";
import { createMemoryTrustStore } from "../../src/trust/store/memory.js";
import { createAccountService } from "../../src/trust/accounts.js";
import { createTrustServer } from "../../src/http/app.js";
import { nativeSessionAuthenticator } from "../../src/http/auth.js";

const PASSWORD = "a-long-enough-password";

async function adminToken(world: AccountWorld, email: string): Promise<string> {
  const registered = await world.service.register({ email, password: PASSWORD });
  if (!registered.ok) throw new Error(registered.error);
  expect(await world.store.bootstrapAdmin({ email, at: world.clock.at })).toEqual({ ok: true, value: "promoted" });
  return registered.value.token;
}

/** خمسةُ إخفاقاتٍ ثمّ محاولاتٌ محجوبةٌ رخيصة (لا scrypt) — كلٌّ منها مدخلُ تدقيق. */
async function flood(world: AccountWorld, email: string, blocked: number): Promise<void> {
  for (let i = 0; i < ACCOUNT_LIMITS.maxFailedLogins; i += 1) {
    expect(await world.service.login({ email, password: "wrong-password-123" })).toEqual({ ok: false, error: "INVALID_CREDENTIALS" });
  }
  for (let i = 0; i < blocked; i += 1) {
    expect(await world.service.login({ email, password: "wrong-password-123" })).toEqual({ ok: false, error: "RATE_LIMITED" });
  }
}

accountConformance("admin audit log pagination", (backend) => {
  it("caps an unpaged read at the default page and says where to continue", async () => {
    const world = await backend.world();
    const token = await adminToken(world, "admin@example.com");
    await flood(world, "victim@example.com", ACCOUNT_LIMITS.defaultAuditLimit + 10);
    const all = await world.store.auditEntries();
    expect(all.ok && all.value.length).toBeGreaterThan(ACCOUNT_LIMITS.defaultAuditLimit);

    const first = await world.service.auditLog(token, null);
    expect(first.ok).toBe(true);
    if (!first.ok || !all.ok) return;
    expect(first.value.entries).toHaveLength(ACCOUNT_LIMITS.defaultAuditLimit);
    expect(first.value.entries.map((e) => e.id)).toEqual(all.value.slice(0, ACCOUNT_LIMITS.defaultAuditLimit).map((e) => e.id));
    expect(first.value.next_after).toBe(String(first.value.entries.at(-1)!.id));
  });

  it("walks every entry exactly once in id order, for all accounts and for one", async () => {
    const world = await backend.world();
    const token = await adminToken(world, "admin@example.com");
    const member = await world.service.register({ email: "member@example.com", password: PASSWORD });
    if (!member.ok) throw new Error(member.error);
    await flood(world, "member@example.com", 3);
    for (const accountId of [null, member.value.account.account_id]) {
      const expected = await world.store.auditEntries(accountId ?? undefined);
      if (!expected.ok) throw new Error("store");
      const seen: number[] = [];
      let after: string | null = null;
      for (let guard = 0; guard < 50; guard += 1) {
        const page = await world.service.auditLog(token, accountId, { limit: "2", after });
        if (!page.ok) throw new Error(page.error);
        expect(page.value.entries.length).toBeLessThanOrEqual(2);
        seen.push(...page.value.entries.map((e) => e.id));
        after = page.value.next_after;
        if (after === null) break;
      }
      expect(after).toBeNull();
      expect(seen).toEqual(expected.value.map((e) => e.id));
      // ترتيبٌ عدديٌّ صارم: كانَ PostgreSQL يرتّبُ `id::text` نصّاً (1، 10، 11، …، 2).
      expect(seen.length).toBeGreaterThan(accountId === null ? 9 : 2);
      expect(seen.every((id, i) => i === 0 || id > seen[i - 1]!)).toBe(true);

    }
  });

  it("store.auditEntries orders by numeric id, not by its text form", async () => {
    const world = await backend.world();
    await flood(world, "order@example.com", 10);
    const all = await world.store.auditEntries();
    if (!all.ok) throw new Error("store");
    const ids = all.value.map((e) => e.id);
    expect(ids.length).toBeGreaterThan(10);
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
  });

  it("refuses malformed page parameters, and a cursor past the end is an empty last page", async () => {
    const world = await backend.world();
    const token = await adminToken(world, "admin@example.com");
    for (const limit of ["0", "201", "abc", "-1", "1.5"]) {
      expect(await world.service.auditLog(token, null, { limit })).toEqual({ ok: false, error: "INVALID_REQUEST" });
    }
    for (const after of ["-1", "x", "1e3", "9".repeat(16)]) {
      expect(await world.service.auditLog(token, null, { after })).toEqual({ ok: false, error: "INVALID_REQUEST" });
    }
    expect(await world.service.auditLog(token, null, { after: "999999999" })).toEqual({ ok: true, value: { entries: [], next_after: null } });
  });
});

it("GET /v1/auth/audit passes limit and after through and returns next_after", async () => {
  const store = createMemoryTrustStore();
  const service = createAccountService({ store, deliverRecovery: () => undefined });
  const server = createTrustServer({
    deps: { store, signer: () => null },
    authenticate: nativeSessionAuthenticator(service),
    accounts: service,
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  try {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const registered = await service.register({ email: "admin@example.com", password: PASSWORD });
    if (!registered.ok) throw new Error(registered.error);
    await store.bootstrapAdmin({ email: "admin@example.com", at: new Date() });
    for (let i = 0; i < 3; i += 1) await service.login({ email: "admin@example.com", password: "wrong-password-123" });
    const get = async (query: string) => {
      const res = await fetch(`${base}/v1/auth/audit${query}`, { headers: { authorization: `Bearer ${registered.value.token}` } });
      return { status: res.status, body: (await res.json()) as { entries: { id: number }[]; next_after: string | null } };
    };
    const first = await get("?limit=2");
    expect(first.status).toBe(200);
    expect(first.body.entries).toHaveLength(2);
    expect(first.body.next_after).toBe(String(first.body.entries[1]!.id));
    const second = await get(`?limit=2&after=${first.body.next_after}`);
    expect(second.status).toBe(200);
    expect(second.body.entries[0]!.id).toBeGreaterThan(first.body.entries[1]!.id);
    expect((await get("?limit=999")).status).toBe(400);
  } finally {
    await new Promise((done) => server.close(done));
  }
});
