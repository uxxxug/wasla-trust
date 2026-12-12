/**
 * الغرض: سلوكُ خدمةِ الحساباتِ الأصيلةِ (TR-8) — تسجيلٌ ودخولٌ وجلساتٌ وحياةٌ وأدوارٌ واستعادةٌ
 *   وحدُّ محاولاتٍ وسجلٌّ تدقيقيٌّ. يُشغَّلُ على الذاكرةِ وعلى PostgreSQL معاً؛ الاختلافُ عيب.
 * الحالة: منفَّذ.
 */
import { expect, it } from "vitest";
import { accountConformance, type AccountWorld } from "./account-backends.js";
import type { SessionGrant } from "../../src/trust/accounts.js";

const PASSWORD = "a-long-enough-password";

async function register(world: AccountWorld, email: string, password = PASSWORD): Promise<SessionGrant> {
  const result = await world.service.register({ email, password });
  if (!result.ok) throw new Error(`register failed: ${result.error}`);
  return result.value;
}

async function makeAdmin(world: AccountWorld, accountId: string): Promise<void> {
  const result = await world.store.updateAccount({
    accountId,
    role: "admin",
    at: world.clock.at,
    audit: {
      event: "account.role_changed",
      account_id: accountId,
      actor_account_id: null,
      detail: "admin",
    },
  });
  expect(result.ok).toBe(true);
}

accountConformance("native accounts", (backend) => {
  it("registers an account, issues a session, and never exposes the password hash", async () => {
    const world = await backend.world();
    const grant = await register(world, "  Mixed@Case.COM ");

    expect(grant.account.email).toBe("mixed@case.com");
    expect(grant.account.role).toBe("member");
    expect(grant.account.status).toBe("active");
    expect(grant.token.length).toBeGreaterThanOrEqual(32);
    expect("password_hash" in grant.account).toBe(false);

    const view = await world.service.session(grant.token);
    expect(view.ok).toBe(true);
    if (view.ok) {
      expect(view.value.account.account_id).toBe(grant.account.account_id);
      expect("password_hash" in view.value.account).toBe(false);
    }

    const audit = await world.store.auditEntries(grant.account.account_id);
    expect(audit.ok).toBe(true);
    if (audit.ok) {
      const events = audit.value.map((entry) => entry.event);
      expect(events).toContain("account.registered");
      expect(events).toContain("session.issued");
      const serialized = JSON.stringify(audit.value);
      expect(serialized).not.toContain(PASSWORD);
      expect(serialized).not.toContain(grant.token);
    }
  });

  it("rejects duplicate emails case-insensitively, weak passwords, and bad shapes", async () => {
    const world = await backend.world();
    await register(world, "person@example.com");

    expect(await world.service.register({ email: "PERSON@example.com", password: PASSWORD })).toEqual({
      ok: false,
      error: "EMAIL_TAKEN",
    });
    expect(await world.service.register({ email: "person2@example.com", password: "short" })).toEqual({
      ok: false,
      error: "WEAK_PASSWORD",
    });
    expect(await world.service.register({ email: "not-an-email", password: PASSWORD })).toEqual({
      ok: false,
      error: "INVALID_EMAIL",
    });
    expect(await world.service.register({ email: "x@example.com", password: PASSWORD, role: "admin" })).toEqual({
      ok: false,
      error: "INVALID_REQUEST",
    });
    expect(await world.service.register(null)).toEqual({ ok: false, error: "INVALID_REQUEST" });
  });

  it("logs in with the right password and refuses the wrong one without leaking account existence", async () => {
    const world = await backend.world();
    await register(world, "login@example.com");

    const good = await world.service.login({ email: "LOGIN@example.com", password: PASSWORD });
    expect(good.ok).toBe(true);
    if (good.ok) expect(good.value.account.email).toBe("login@example.com");

    expect(await world.service.login({ email: "login@example.com", password: "wrong-password-value" })).toEqual({
      ok: false,
      error: "INVALID_CREDENTIALS",
    });
    expect(await world.service.login({ email: "absent@example.com", password: "wrong-password-value" })).toEqual({
      ok: false,
      error: "INVALID_CREDENTIALS",
    });
    expect(await world.service.login({ email: "bad", password: PASSWORD })).toEqual({
      ok: false,
      error: "INVALID_REQUEST",
    });
  });

  it("throttles repeated failed logins and recovers after the window", async () => {
    const world = await backend.world();
    await register(world, "brute@example.com");

    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect(await world.service.login({ email: "brute@example.com", password: "wrong-password-value" })).toEqual({
        ok: false,
        error: "INVALID_CREDENTIALS",
      });
    }
    expect(await world.service.login({ email: "brute@example.com", password: PASSWORD })).toEqual({
      ok: false,
      error: "RATE_LIMITED",
    });

    world.clock.at = new Date(world.clock.at.getTime() + 16 * 60 * 1000);
    expect((await world.service.login({ email: "brute@example.com", password: PASSWORD })).ok).toBe(true);
  });

  it("revokes a session on logout", async () => {
    const world = await backend.world();
    const grant = await register(world, "logout@example.com");

    expect((await world.service.logout(grant.token)).ok).toBe(true);
    expect(await world.service.session(grant.token)).toEqual({ ok: false, error: "UNAUTHENTICATED" });
    expect(await world.service.logout(grant.token)).toEqual({ ok: false, error: "UNAUTHENTICATED" });
    expect(await world.service.session(null)).toEqual({ ok: false, error: "UNAUTHENTICATED" });
  });

  it("suspends and reactivates accounts, invalidating live sessions while suspended", async () => {
    const world = await backend.world();
    const admin = await register(world, "admin@example.com");
    await makeAdmin(world, admin.account.account_id);
    const target = await register(world, "target@example.com");

    const suspended = await world.service.updateAccount(admin.token, target.account.account_id, { status: "suspended" });
    expect(suspended.ok).toBe(true);
    if (suspended.ok) expect(suspended.value.status).toBe("suspended");

    expect(await world.service.session(target.token)).toEqual({ ok: false, error: "UNAUTHENTICATED" });
    expect(await world.service.login({ email: "target@example.com", password: PASSWORD })).toEqual({
      ok: false,
      error: "ACCOUNT_SUSPENDED",
    });

    const reactivated = await world.service.updateAccount(admin.token, target.account.account_id, { status: "active" });
    expect(reactivated.ok).toBe(true);
    expect((await world.service.login({ email: "target@example.com", password: PASSWORD })).ok).toBe(true);
  });

  it("reserves role and status changes for admins and refuses self-lockout", async () => {
    const world = await backend.world();
    const member = await register(world, "member@example.com");
    const other = await register(world, "other@example.com");

    expect(await world.service.updateAccount(member.token, other.account.account_id, { status: "suspended" })).toEqual({
      ok: false,
      error: "FORBIDDEN",
    });
    expect(await world.service.updateAccount("not-a-real-token-value-at-all", other.account.account_id, { status: "suspended" })).toEqual({
      ok: false,
      error: "UNAUTHENTICATED",
    });

    await makeAdmin(world, member.account.account_id);
    expect(await world.service.updateAccount(member.token, member.account.account_id, { role: "member" })).toEqual({
      ok: false,
      error: "INVALID_REQUEST",
    });
    expect(await world.service.updateAccount(member.token, "00000000-0000-4000-8000-000000000000", { role: "reviewer" })).toEqual({
      ok: false,
      error: "NOT_FOUND",
    });
    expect(await world.service.updateAccount(member.token, "not-a-uuid", { role: "reviewer" })).toEqual({
      ok: false,
      error: "NOT_FOUND",
    });
    expect(await world.service.updateAccount(member.token, other.account.account_id, { status: "deleted" })).toEqual({
      ok: false,
      error: "INVALID_REQUEST",
    });
    expect(await world.service.updateAccount(member.token, other.account.account_id, {})).toEqual({
      ok: false,
      error: "INVALID_REQUEST",
    });

    const promoted = await world.service.updateAccount(member.token, other.account.account_id, { role: "reviewer" });
    expect(promoted.ok).toBe(true);
    if (promoted.ok) {
      expect(promoted.value.role).toBe("reviewer");
      expect("password_hash" in promoted.value).toBe(false);
    }
  });

  it("runs an access recovery: single-use token, password change, all sessions revoked", async () => {
    const world = await backend.world();
    const grant = await register(world, "recover@example.com");

    expect((await world.service.requestRecovery({ email: "recover@example.com" })).ok).toBe(true);
    expect(world.deliveries).toHaveLength(1);
    const delivered = world.deliveries[0]!;
    expect(delivered.email).toBe("recover@example.com");
    expect(delivered.account_id).toBe(grant.account.account_id);

    expect(await world.service.confirmRecovery({ token: delivered.token, new_password: "short" })).toEqual({
      ok: false,
      error: "WEAK_PASSWORD",
    });
    expect((await world.service.confirmRecovery({ token: delivered.token, new_password: "a-brand-new-password" })).ok).toBe(true);

    expect(await world.service.session(grant.token)).toEqual({ ok: false, error: "UNAUTHENTICATED" });
    expect(await world.service.login({ email: "recover@example.com", password: PASSWORD })).toEqual({
      ok: false,
      error: "INVALID_CREDENTIALS",
    });
    expect((await world.service.login({ email: "recover@example.com", password: "a-brand-new-password" })).ok).toBe(true);

    expect(await world.service.confirmRecovery({ token: delivered.token, new_password: "another-long-password" })).toEqual({
      ok: false,
      error: "RECOVERY_TOKEN_INVALID",
    });
    expect(await world.service.confirmRecovery({ token: "not-a-valid-token-shape", new_password: "another-long-password" })).toEqual({
      ok: false,
      error: "RECOVERY_TOKEN_INVALID",
    });
  });

  it("does not deliver recovery for unknown accounts and rejects expired tokens", async () => {
    const world = await backend.world();
    await register(world, "expire@example.com");

    expect((await world.service.requestRecovery({ email: "nobody@example.com" })).ok).toBe(true);
    expect(world.deliveries).toHaveLength(0);

    expect((await world.service.requestRecovery({ email: "expire@example.com" })).ok).toBe(true);
    const delivered = world.deliveries[0]!;
    world.clock.at = new Date(world.clock.at.getTime() + 31 * 60 * 1000);
    expect(await world.service.confirmRecovery({ token: delivered.token, new_password: "a-later-long-password" })).toEqual({
      ok: false,
      error: "RECOVERY_TOKEN_INVALID",
    });
    expect(await world.service.requestRecovery({ email: "bad" })).toEqual({ ok: false, error: "INVALID_EMAIL" });
  });
});
