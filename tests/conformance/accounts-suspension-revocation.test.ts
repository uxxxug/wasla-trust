/**
 * الغرض: الإيقافُ يُسقِطُ الجلساتِ ورموزَ الاستعادةِ القائمة (تدقيقُ 2026-12-16، F-T01).
 *   قبلَه كانَ الإيقافُ يحجبُ الجلسةَ فقط لأنّ كلَّ طلبٍ يقرأُ الحالة، فإذا أُعيدَ تفعيلُ الحسابِ عادَت كلُّ
 *   جلسةٍ صدرَت قبلَ الإيقافِ صالحةً حتّى نهايةِ عمرِها (12 ساعة)، وكذلك رمزُ استعادةٍ صدرَ قبلَه. الإيقافُ
 *   هو ردُّ المديرِ على حسابٍ مخترَق، فرمزٌ مسروقٌ يجبُ ألّا يعودَ بإعادةِ التفعيل.
 * الحالة: منفَّذ — على الذاكرةِ وعلى PostgreSQL الحقيقيّ.
 */
import { expect, it } from "vitest";
import { accountConformance, type AccountWorld } from "./account-backends.js";

const PASSWORD = "a-long-enough-password";

async function setStatus(world: AccountWorld, accountId: string, status: "active" | "suspended"): Promise<void> {
  const updated = await world.store.updateAccount({
    accountId,
    status,
    at: world.clock.at,
    audit: {
      event: status === "suspended" ? "account.suspended" : "account.reactivated",
      account_id: accountId,
      actor_account_id: null,
      detail: status,
    },
  });
  expect(updated.ok && updated.value?.status).toBe(status);
}

async function member(world: AccountWorld, email: string): Promise<{ token: string; accountId: string }> {
  const reg = await world.service.register({ email, password: PASSWORD });
  if (!reg.ok) throw new Error(reg.error);
  return { token: reg.value.token, accountId: reg.value.account.account_id };
}

accountConformance("suspension revokes sessions and recovery tokens", (backend) => {
  it("a session issued before suspension stays dead after reactivation", async () => {
    const world = await backend.world();
    const { token, accountId } = await member(world, "stolen@example.com");
    expect((await world.service.session(token)).ok).toBe(true);

    await setStatus(world, accountId, "suspended");
    expect(await world.service.session(token)).toEqual({ ok: false, error: "UNAUTHENTICATED" });

    await setStatus(world, accountId, "active");
    expect(await world.service.session(token)).toEqual({ ok: false, error: "UNAUTHENTICATED" });
    expect((await world.service.login({ email: "stolen@example.com", password: PASSWORD })).ok).toBe(true);
  });

  it("every session of the account is revoked, other accounts keep theirs", async () => {
    const world = await backend.world();
    const a = await member(world, "a@example.com");
    const second = await world.service.login({ email: "a@example.com", password: PASSWORD });
    if (!second.ok) throw new Error(second.error);
    const b = await member(world, "b@example.com");

    await setStatus(world, a.accountId, "suspended");
    await setStatus(world, a.accountId, "active");

    expect((await world.service.session(a.token)).ok).toBe(false);
    expect((await world.service.session(second.value.token)).ok).toBe(false);
    expect((await world.service.session(b.token)).ok).toBe(true);
  });

  it("a recovery token issued before suspension cannot be used after reactivation", async () => {
    const world = await backend.world();
    const { accountId } = await member(world, "rec@example.com");
    expect(await world.service.requestRecovery({ email: "rec@example.com" })).toEqual({ ok: true, value: undefined });
    const pending = world.deliveries[world.deliveries.length - 1]!.token;

    await setStatus(world, accountId, "suspended");
    await setStatus(world, accountId, "active");

    expect(await world.service.confirmRecovery({ token: pending, new_password: "attacker-long-password" })).toEqual({
      ok: false,
      error: "RECOVERY_TOKEN_INVALID",
    });
    expect((await world.service.login({ email: "rec@example.com", password: PASSWORD })).ok).toBe(true);
  });

  it("a role change alone does not revoke sessions", async () => {
    const world = await backend.world();
    const { token, accountId } = await member(world, "role@example.com");
    const updated = await world.store.updateAccount({
      accountId,
      role: "reviewer",
      at: world.clock.at,
      audit: { event: "account.role_changed", account_id: accountId, actor_account_id: null, detail: "reviewer" },
    });
    expect(updated.ok).toBe(true);
    const session = await world.service.session(token);
    expect(session.ok && session.value.account.role).toBe("reviewer");
  });
});
