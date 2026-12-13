/**
 * الغرض: رموزُ الاستعادةِ بعدَ الاستعمال (تدقيقُ TR-8، 2026-12-13). كان الرمزُ نفسُه لمرّةٍ واحدة، لكنّ
 *   رموزَ الحسابِ الأخرى المعلَّقةَ تبقى صالحةً بعدَ استعادةٍ أو تغييرِ كلمةِ مرور، فرابطٌ قديمٌ مسرَّبٌ
 *   يعيدُ تعيينَها ثانية؛ وحسابٌ موقوفٌ كان يغيّرُ كلمةَ مرورِه برمزٍ صدرَ قبلَ إيقافه.
 * الحالة: منفَّذ — على الذاكرةِ وعلى PostgreSQL الحقيقيّ.
 */
import { expect, it } from "vitest";
import { accountConformance, type AccountWorld } from "./account-backends.js";

const PASSWORD = "a-long-enough-password";

async function tokenFor(world: AccountWorld, email: string): Promise<string> {
  const before = world.deliveries.length;
  expect(await world.service.requestRecovery({ email })).toEqual({ ok: true, value: undefined });
  expect(world.deliveries.length).toBe(before + 1);
  return world.deliveries[world.deliveries.length - 1]!.token;
}

accountConformance("recovery tokens after use", (backend) => {
  it("completing recovery voids every other outstanding token of the account", async () => {
    const world = await backend.world();
    await world.service.register({ email: "r@example.com", password: PASSWORD });
    const older = await tokenFor(world, "r@example.com");
    const newer = await tokenFor(world, "r@example.com");
    expect(await world.service.confirmRecovery({ token: newer, new_password: "second-long-password" })).toEqual({ ok: true, value: undefined });
    expect(await world.service.confirmRecovery({ token: older, new_password: "attacker-long-password" })).toEqual({
      ok: false,
      error: "RECOVERY_TOKEN_INVALID",
    });
    expect((await world.service.login({ email: "r@example.com", password: "second-long-password" })).ok).toBe(true);
  });

  it("changing the password voids outstanding recovery tokens", async () => {
    const world = await backend.world();
    const reg = await world.service.register({ email: "c@example.com", password: PASSWORD });
    if (!reg.ok) throw new Error(reg.error);
    const pending = await tokenFor(world, "c@example.com");
    expect(
      await world.service.changePassword(reg.value.token, { current_password: PASSWORD, new_password: "changed-long-password" }),
    ).toEqual({ ok: true, value: undefined });
    expect(await world.service.confirmRecovery({ token: pending, new_password: "attacker-long-password" })).toEqual({
      ok: false,
      error: "RECOVERY_TOKEN_INVALID",
    });
  });

  it("a token issued before suspension cannot change a suspended account's password", async () => {
    const world = await backend.world();
    await world.service.register({ email: "s@example.com", password: PASSWORD });
    const found = await world.store.accountByEmail("s@example.com");
    if (!found.ok || found.value === null) throw new Error("account missing");
    const token = await tokenFor(world, "s@example.com");
    const suspended = await world.store.updateAccount({
      accountId: found.value.account_id,
      status: "suspended",
      at: world.clock.at,
      audit: { event: "account.suspended", account_id: found.value.account_id, actor_account_id: null, detail: "test" },
    });
    expect(suspended.ok).toBe(true);
    expect(await world.service.confirmRecovery({ token, new_password: "attacker-long-password" })).toEqual({
      ok: false,
      error: "RECOVERY_TOKEN_INVALID",
    });
    const after = await world.store.accountByEmail("s@example.com");
    expect(after.ok && after.value?.password_hash).toBe(found.value.password_hash);
  });
});
