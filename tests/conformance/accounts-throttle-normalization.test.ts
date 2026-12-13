/**
 * الغرض: ملاحظتا P4 من تدقيقِ TR-8 (2026-12-13).
 *   ١. الطلبُ المحجوبُ لا يمدُّ حجبَه: كانَ عدُّ الاستعادةِ وعدُّ تسجيلِ العميلِ يشملانِ صفوفَ `blocked`، فسيلٌ من
 *      الطلباتِ المرفوضةِ يبقي صاحبَ البريدِ محجوباً بلا نهاية.
 *   ٢. كلمةُ المرورِ تُطبَّعُ بـNFKC: الشكلُ المركَّبُ والمفكَّكُ والعريضُ كلمةٌ واحدة.
 * الحالة: منفَّذ — على الذاكرةِ وعلى PostgreSQL الحقيقيّ.
 */
import { expect, it } from "vitest";
import { accountConformance, type AccountWorld } from "./account-backends.js";
import { ACCOUNT_LIMITS } from "../../src/trust/accounts.js";

const PASSWORD = "a-long-enough-password";
const CLIENT = { client: "203.0.113.9" };
const BULK_TIMEOUT_MS = 60_000;

function advance(world: AccountWorld, ms: number): void {
  world.clock.at = new Date(world.clock.at.getTime() + ms);
}

accountConformance("throttles do not extend themselves; NFKC passwords", (backend) => {
  it("a flood of throttled recovery requests does not keep the owner blocked past the window", async () => {
    const world = await backend.world();
    await world.service.register({ email: "flood@example.com", password: PASSWORD });
    for (let i = 0; i < ACCOUNT_LIMITS.maxRecoveryRequests; i += 1) {
      expect((await world.service.requestRecovery({ email: "flood@example.com" })).ok).toBe(true);
    }
    expect(world.deliveries.length).toBe(ACCOUNT_LIMITS.maxRecoveryRequests);
    // سيلٌ متأخّرٌ داخلَ الساعة: كلُّه محجوبٌ ولا يُسلَّمُ شيء.
    advance(world, ACCOUNT_LIMITS.recoveryWindowMs - 60_000);
    for (let i = 0; i < ACCOUNT_LIMITS.maxRecoveryRequests + 5; i += 1) {
      expect((await world.service.requestRecovery({ email: "flood@example.com" })).ok).toBe(true);
    }
    expect(world.deliveries.length).toBe(ACCOUNT_LIMITS.maxRecoveryRequests);
    // خرجتِ الطلباتُ المعدودةُ من النافذة؛ المحجوبةُ ما زالت فيها ولا تُحتسَب.
    advance(world, 2 * 60_000);
    expect((await world.service.requestRecovery({ email: "flood@example.com" })).ok).toBe(true);
    expect(world.deliveries.length).toBe(ACCOUNT_LIMITS.maxRecoveryRequests + 1);
  }, BULK_TIMEOUT_MS);

  it("throttled registrations from one client do not extend the client block", async () => {
    const world = await backend.world();
    for (let i = 0; i < ACCOUNT_LIMITS.maxRegistrationsPerClient; i += 1) {
      expect((await world.service.register({ email: `r${i}@example.com`, password: PASSWORD }, CLIENT)).ok).toBe(true);
    }
    advance(world, ACCOUNT_LIMITS.registrationWindowMs - 60_000);
    for (let i = 0; i < ACCOUNT_LIMITS.maxRegistrationsPerClient + 5; i += 1) {
      expect(await world.service.register({ email: `late${i}@example.com`, password: PASSWORD }, CLIENT)).toEqual({
        ok: false,
        error: "RATE_LIMITED",
      });
    }
    advance(world, 2 * 60_000);
    expect((await world.service.register({ email: "after@example.com", password: PASSWORD }, CLIENT)).ok).toBe(true);
  }, BULK_TIMEOUT_MS);

  it("a password typed composed, decomposed or full-width is the same password (NFKC)", async () => {
    const world = await backend.world();
    const composed = "caf\u00e9-pass-\uff11\uff12\uff13"; // é مركَّبة + أرقامٌ عريضة
    const decomposed = "cafe\u0301-pass-123";
    expect((await world.service.register({ email: "nfkc@example.com", password: composed })).ok).toBe(true);
    expect((await world.service.login({ email: "nfkc@example.com", password: decomposed })).ok).toBe(true);
    expect((await world.service.login({ email: "nfkc@example.com", password: composed })).ok).toBe(true);
    expect(await world.service.login({ email: "nfkc@example.com", password: "cafe-pass-123" })).toEqual({
      ok: false,
      error: "INVALID_CREDENTIALS",
    });
  });
});
