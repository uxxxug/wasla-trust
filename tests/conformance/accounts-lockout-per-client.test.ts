/**
 * الغرض: P3 (سجلُّ الثقة) — حدُّ الدخولِ كانَ للبريدِ من كلِّ العملاءِ معاً (5 في 15 دقيقة)، فأيُّ أحدٍ يعرفُ
 *   بريداً يقفلُه على صاحبِه بخمسِ كلماتٍ خاطئة. الآن: 5 للبريدِ **من عميلٍ واحد**، وسقفٌ موزَّعٌ
 *   `maxFailedLoginsPerEmail` للبريدِ من كلِّ العملاء؛ وبلا عميلٍ معروفٍ يبقى الحدُّ 5 كما كان.
 *   على الذاكرةِ وعلى PostgreSQL، ومنه التزامن.
 * الحالة: منفَّذ.
 */
import { expect, it } from "vitest";
import { accountConformance, type AccountWorld } from "./account-backends.js";
import { ACCOUNT_LIMITS } from "../../src/trust/accounts.js";

const PASSWORD = "a-long-enough-password";
const WRONG = "definitely-wrong-password";
const VICTIM = "victim@example.com";
const BULK_TIMEOUT_MS = 60_000;
const client = (n: number) => ({ client: `198.51.100.${n}` });

async function setup(world: AccountWorld): Promise<void> {
  const registered = await world.service.register({ email: VICTIM, password: PASSWORD });
  expect(registered.ok).toBe(true);
}

async function fail(world: AccountWorld, times: number, context?: { client: string }): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    expect(await world.service.login({ email: VICTIM, password: WRONG }, context)).toEqual({ ok: false, error: "INVALID_CREDENTIALS" });
  }
}

accountConformance("login lockout is per client, with a distributed cap", (backend) => {
  it(
    "an attacker's failures from one client do not lock the owner out from another",
    async () => {
      const world = await backend.world();
      await setup(world);
      await fail(world, ACCOUNT_LIMITS.maxFailedLogins, client(66));
      // المهاجمُ نفسُه مقفل، حتّى بكلمةِ المرورِ الصحيحة: لا يعرفُ منها شيئاً.
      expect(await world.service.login({ email: VICTIM, password: PASSWORD }, client(66))).toEqual({ ok: false, error: "RATE_LIMITED" });
      expect(await world.service.login({ email: VICTIM, password: WRONG }, client(66))).toEqual({ ok: false, error: "RATE_LIMITED" });
      // صاحبُ البريدِ من عميلٍ آخرَ يدخل.
      const owner = await world.service.login({ email: VICTIM, password: PASSWORD }, client(7));
      expect(owner.ok).toBe(true);
    },
    BULK_TIMEOUT_MS,
  );

  it(
    "failures spread over many clients still hit the per-email cap",
    async () => {
      const world = await backend.world();
      await setup(world);
      const perClient = ACCOUNT_LIMITS.maxFailedLogins;
      const clients = Math.ceil(ACCOUNT_LIMITS.maxFailedLoginsPerEmail / perClient);
      for (let c = 0; c < clients; c += 1) await fail(world, perClient, client(100 + c));
      expect(await world.service.login({ email: VICTIM, password: PASSWORD }, client(7))).toEqual({ ok: false, error: "RATE_LIMITED" });
      // وبعدَ النافذةِ يعود.
      world.clock.at = new Date(world.clock.at.getTime() + ACCOUNT_LIMITS.loginWindowMs + 1000);
      expect((await world.service.login({ email: VICTIM, password: PASSWORD }, client(7))).ok).toBe(true);
    },
    BULK_TIMEOUT_MS,
  );

  it(
    "without a known client the per-email limit stays maxFailedLogins",
    async () => {
      const world = await backend.world();
      await setup(world);
      await fail(world, ACCOUNT_LIMITS.maxFailedLogins);
      expect(await world.service.login({ email: VICTIM, password: PASSWORD })).toEqual({ ok: false, error: "RATE_LIMITED" });
    },
    BULK_TIMEOUT_MS,
  );

  it(
    "blocked attempts from one client are not counted against the distributed cap",
    async () => {
      const world = await backend.world();
      await setup(world);
      await fail(world, ACCOUNT_LIMITS.maxFailedLogins, client(66));
      // المهاجمُ يواصلُ من العميلِ نفسِه: كلُّها محجوبةٌ ولا تستهلكُ سقفَ البريد.
      for (let i = 0; i < ACCOUNT_LIMITS.maxFailedLoginsPerEmail * 2; i += 1) {
        expect(await world.service.login({ email: VICTIM, password: WRONG }, client(66))).toEqual({ ok: false, error: "RATE_LIMITED" });
      }
      expect((await world.service.login({ email: VICTIM, password: PASSWORD }, client(7))).ok).toBe(true);
    },
    BULK_TIMEOUT_MS,
  );

  it(
    "parallel guesses from one client: at most maxFailedLogins reach the password check",
    async () => {
      const world = await backend.world();
      await setup(world);
      const results = await Promise.all(
        Array.from({ length: 20 }, () => world.service.login({ email: VICTIM, password: WRONG }, client(66))),
      );
      const errors = results.map((r) => (r.ok ? "OK" : r.error));
      expect(errors.every((e) => e === "INVALID_CREDENTIALS" || e === "RATE_LIMITED")).toBe(true);
      expect(errors.filter((e) => e === "INVALID_CREDENTIALS").length).toBeLessThanOrEqual(ACCOUNT_LIMITS.maxFailedLogins);
      expect((await world.service.login({ email: VICTIM, password: PASSWORD }, client(7))).ok).toBe(true);
    },
    BULK_TIMEOUT_MS,
  );
});
