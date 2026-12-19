/**
 * الغرض: تكميلُ TR-8 — الشخصُ يُنشأُ مع الحساب، وإدارةُ الجلسات، وتغييرُ كلمةِ المرور، وحدُّ العميل،
 *   وقائمةُ المدير وسجلُّه، وترقيةُ أوّلِ مدير. يُشغَّلُ على الذاكرةِ وعلى PostgreSQL معاً.
 * الحالة: منفَّذ.
 */
import { expect, it } from "vitest";
import { accountConformance, type AccountWorld } from "./account-backends.js";
import { ACCOUNT_LIMITS, type RegistrationGrant } from "../../src/trust/accounts.js";

const PASSWORD = "a-long-enough-password";
const CLIENT = { client: "203.0.113.7" };
/** هذانِ الاختباران يجريانِ عشراتِ تحقّقاتِ `scrypt` عمداً (كلفةُ الحدِّ نفسِه)، فميزانُهما الزمنيُّ صريح. */
const BULK_TIMEOUT_MS = 30_000;

async function register(world: AccountWorld, email: string, extra: Record<string, unknown> = {}): Promise<RegistrationGrant> {
  const result = await world.service.register({ email, password: PASSWORD, ...extra });
  if (!result.ok) throw new Error(`register failed: ${result.error}`);
  return result.value;
}

async function login(world: AccountWorld, email: string, password = PASSWORD): Promise<string> {
  const result = await world.service.login({ email, password });
  if (!result.ok) throw new Error(`login failed: ${result.error}`);
  return result.value.token;
}

accountConformance("native accounts hardening", (backend) => {
  it("creates the Trust person with the account and returns its public code", async () => {
    const world = await backend.world();
    const grant = await register(world, "person@example.com", { display_name: "  Sara  " });
    expect(grant.person.wasla_code).toMatch(/^WSL-/);
    // الشخصُ مفتاحُه معرّفُ الحساب: بطاقةُ «أنا» تُقرأُ بالمعرّفِ نفسِه.
    expect(await world.network.me(grant.account.account_id)).toEqual({
      ok: true,
      value: expect.objectContaining({ found: true, wasla_code: grant.person.wasla_code, full_name: "Sara", identity_verified: false }),
    });
    const anonymous = await register(world, "anon@example.com");
    expect(await world.network.me(anonymous.account.account_id)).toEqual({
      ok: true,
      value: expect.objectContaining({ found: true, wasla_code: anonymous.person.wasla_code, full_name: null }),
    });
    expect(anonymous.person.wasla_code).not.toBe(grant.person.wasla_code);
    for (const name of ["", "x".repeat(81), "bad\u0007name", 7]) {
      expect(await world.service.register({ email: "x@example.com", password: PASSWORD, display_name: name })).toEqual({
        ok: false,
        error: "INVALID_REQUEST",
      });
    }
  });

  it("lists own sessions without tokens and revokes one or all others", async () => {
    const world = await backend.world();
    const first = await register(world, "sessions@example.com");
    const second = await login(world, "sessions@example.com");
    const third = await login(world, "sessions@example.com");

    const listed = await world.service.sessions(second);
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    expect(listed.value).toHaveLength(3);
    expect(listed.value.filter((s) => s.current)).toHaveLength(1);
    expect(JSON.stringify(listed.value)).not.toContain(second);
    expect(Object.keys(listed.value[0]!).sort()).toEqual(["created_at", "current", "expires_at", "session_id"]);

    const firstView = await world.service.session(first.token);
    if (!firstView.ok) throw new Error("first session missing");
    expect((await world.service.revokeSession(second, firstView.value.session_id)).ok).toBe(true);
    expect(await world.service.session(first.token)).toEqual({ ok: false, error: "UNAUTHENTICATED" });
    expect(await world.service.revokeSession(second, firstView.value.session_id)).toEqual({ ok: false, error: "NOT_FOUND" });
    expect(await world.service.revokeSession(second, "not-a-uuid")).toEqual({ ok: false, error: "NOT_FOUND" });

    expect(await world.service.revokeOtherSessions(second)).toEqual({ ok: true, value: { revoked: 1 } });
    expect(await world.service.session(third)).toEqual({ ok: false, error: "UNAUTHENTICATED" });
    expect((await world.service.session(second)).ok).toBe(true);
  });

  it("never lets one account revoke another account's session", async () => {
    const world = await backend.world();
    const victim = await register(world, "victim@example.com");
    const attacker = await register(world, "attacker@example.com");
    const view = await world.service.session(victim.token);
    if (!view.ok) throw new Error("victim session missing");
    expect(await world.service.revokeSession(attacker.token, view.value.session_id)).toEqual({ ok: false, error: "NOT_FOUND" });
    expect((await world.service.session(victim.token)).ok).toBe(true);
  });

  it("changes the password only with the current one and revokes the other sessions", async () => {
    const world = await backend.world();
    const grant = await register(world, "change@example.com");
    const other = await login(world, "change@example.com");

    expect(await world.service.changePassword(grant.token, { current_password: "wrong-password!", new_password: "a-new-long-password" })).toEqual({
      ok: false,
      error: "CURRENT_PASSWORD_INVALID",
    });
    expect(await world.service.changePassword(grant.token, { current_password: PASSWORD, new_password: "short" })).toEqual({
      ok: false,
      error: "WEAK_PASSWORD",
    });
    expect(await world.service.changePassword(grant.token, { current_password: PASSWORD, new_password: "a-new-long-password", extra: 1 })).toEqual({
      ok: false,
      error: "INVALID_REQUEST",
    });
    expect((await world.service.changePassword(grant.token, { current_password: PASSWORD, new_password: "a-new-long-password" })).ok).toBe(true);

    expect((await world.service.session(grant.token)).ok).toBe(true);
    expect(await world.service.session(other)).toEqual({ ok: false, error: "UNAUTHENTICATED" });
    expect(await world.service.login({ email: "change@example.com", password: PASSWORD })).toEqual({ ok: false, error: "INVALID_CREDENTIALS" });
    expect((await world.service.login({ email: "change@example.com", password: "a-new-long-password" })).ok).toBe(true);

    const audit = await world.store.auditEntries(grant.account.account_id);
    expect(audit.ok && audit.value.map((e) => e.event)).toEqual(expect.arrayContaining(["account.password_change_failed", "account.password_changed"]));
    expect(JSON.stringify(audit.ok ? audit.value : [])).not.toContain("a-new-long-password");
  });

  it("counts wrong current passwords toward the login limit", async () => {
    const world = await backend.world();
    const grant = await register(world, "guess@example.com");
    // تغييرُ كلمةِ المرورِ يُحتسَبُ في سقفِ البريد (10 في 15 دقيقة، قرارُ المالك).
    for (let i = 0; i < ACCOUNT_LIMITS.maxFailedLoginsPerEmail; i += 1) {
      expect((await world.service.changePassword(grant.token, { current_password: `guess-${i}-xxxx`, new_password: "a-new-long-password" })).ok).toBe(false);
    }
    expect(await world.service.changePassword(grant.token, { current_password: PASSWORD, new_password: "a-new-long-password" })).toEqual({
      ok: false,
      error: "RATE_LIMITED",
    });
  });

  it("throttles one client spraying many emails, independently of the per-email limit", async () => {
    const world = await backend.world();
    for (let i = 0; i < ACCOUNT_LIMITS.maxFailedLoginsPerClient; i += 1) {
      expect(await world.service.login({ email: `spray${i}@example.com`, password: PASSWORD }, CLIENT)).toEqual({
        ok: false,
        error: "INVALID_CREDENTIALS",
      });
    }
    expect(await world.service.login({ email: "fresh@example.com", password: PASSWORD }, CLIENT)).toEqual({ ok: false, error: "RATE_LIMITED" });
    // عميلٌ آخرُ لا يرثُ الحدّ، والنافذةُ تنقضي.
    expect(await world.service.login({ email: "fresh@example.com", password: PASSWORD }, { client: "198.51.100.1" })).toEqual({
      ok: false,
      error: "INVALID_CREDENTIALS",
    });
    world.clock.at = new Date(world.clock.at.getTime() + ACCOUNT_LIMITS.loginWindowMs + 1);
    expect(await world.service.login({ email: "fresh@example.com", password: PASSWORD }, CLIENT)).toEqual({ ok: false, error: "INVALID_CREDENTIALS" });
  }, BULK_TIMEOUT_MS);

  it("throttles mass registration from one client", async () => {
    const world = await backend.world();
    for (let i = 0; i < ACCOUNT_LIMITS.maxRegistrationsPerClient; i += 1) {
      expect((await world.service.register({ email: `bulk${i}@example.com`, password: PASSWORD }, CLIENT)).ok).toBe(true);
    }
    expect(await world.service.register({ email: "one-more@example.com", password: PASSWORD }, CLIENT)).toEqual({ ok: false, error: "RATE_LIMITED" });
    expect(await world.store.accountByEmail("one-more@example.com")).toEqual({ ok: true, value: null });
    const audit = await world.store.auditEntries();
    expect(audit.ok && audit.value.some((e) => e.event === "account.registration_blocked")).toBe(true);
  }, BULK_TIMEOUT_MS);

  it("lets only admins page through accounts and read the audit log", async () => {
    const world = await backend.world();
    const member = await register(world, "b-member@example.com");
    await register(world, "c-member@example.com");
    const admin = await register(world, "a-admin@example.com");
    expect(await world.store.bootstrapAdmin({ email: "a-admin@example.com", at: world.clock.at })).toEqual({ ok: true, value: "promoted" });

    expect(await world.service.listAccounts(member.token, {})).toEqual({ ok: false, error: "FORBIDDEN" });
    expect(await world.service.auditLog(member.token, null)).toEqual({ ok: false, error: "FORBIDDEN" });

    const page = await world.service.listAccounts(admin.token, { limit: "2" });
    expect(page.ok).toBe(true);
    if (!page.ok) return;
    expect(page.value.accounts.map((a) => a.email)).toEqual(["a-admin@example.com", "b-member@example.com"]);
    expect(page.value.next_after).toBe("b-member@example.com");
    expect(JSON.stringify(page.value)).not.toContain("scrypt$");
    const rest = await world.service.listAccounts(admin.token, { limit: "2", after: "b-member@example.com" });
    expect(rest.ok && rest.value).toEqual({ accounts: [expect.objectContaining({ email: "c-member@example.com" })], next_after: null });
    for (const limit of ["0", "201", "abc", "-1"]) {
      expect(await world.service.listAccounts(admin.token, { limit })).toEqual({ ok: false, error: "INVALID_REQUEST" });
    }

    const audit = await world.service.auditLog(admin.token, member.account.account_id);
    expect(audit.ok && audit.value.entries.every((e) => e.account_id === member.account.account_id)).toBe(true);
    expect(audit.ok && audit.value.entries.length).toBeGreaterThan(0);
    expect(await world.service.auditLog(admin.token, "not-a-uuid")).toEqual({ ok: false, error: "INVALID_REQUEST" });
  });

  it("bootstraps the first admin exactly once", async () => {
    const world = await backend.world();
    await register(world, "first@example.com");
    await register(world, "second@example.com");
    expect(await world.store.bootstrapAdmin({ email: "nobody@example.com", at: world.clock.at })).toEqual({ ok: true, value: "not_found" });
    expect(await world.store.bootstrapAdmin({ email: "first@example.com", at: world.clock.at })).toEqual({ ok: true, value: "promoted" });
    expect(await world.store.bootstrapAdmin({ email: "second@example.com", at: world.clock.at })).toEqual({ ok: true, value: "admin_exists" });
    const first = await world.store.accountByEmail("first@example.com");
    expect(first.ok && first.value?.role).toBe("admin");
    const second = await world.store.accountByEmail("second@example.com");
    expect(second.ok && second.value?.role).toBe("member");
    const audit = await world.store.auditEntries(first.ok ? first.value!.account_id : undefined);
    expect(audit.ok && audit.value.some((e) => e.event === "account.bootstrap_admin")).toBe(true);
  });

  it("refuses to bootstrap a suspended account", async () => {
    const world = await backend.world();
    const grant = await register(world, "suspended@example.com");
    await world.store.updateAccount({
      accountId: grant.account.account_id,
      status: "suspended",
      at: world.clock.at,
      audit: { event: "account.suspended", account_id: grant.account.account_id, actor_account_id: null, detail: null },
    });
    expect(await world.store.bootstrapAdmin({ email: "suspended@example.com", at: world.clock.at })).toEqual({ ok: true, value: "not_active" });
  });
});
