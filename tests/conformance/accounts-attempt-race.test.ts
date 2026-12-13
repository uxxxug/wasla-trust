/**
 * الغرض: حدُّ المحاولاتِ يصمدُ أمامَ الطلباتِ المتزامنة (تدقيقُ TR-8، 2026-12-13).
 *   كان الحدُّ «عُدَّ ثمّ تحقَّقْ ثمّ سجِّلْ» في معاملاتٍ منفصلة وبينَها scrypt، فعشرون محاولةً متوازيةً
 *   كلُّها ترى العدَّ صفراً وتُجرّبُ كلمةَ مرور. الآن تُحجَزُ المحاولةُ ذرّياً قبلَ التحقّق.
 * الحالة: منفَّذ — على الذاكرةِ وعلى PostgreSQL الحقيقيّ.
 */
import { expect, it } from "vitest";
import { accountConformance } from "./account-backends.js";
import { ACCOUNT_LIMITS } from "../../src/trust/accounts.js";

const PASSWORD = "a-long-enough-password";
const PARALLEL = 20;
const BULK_TIMEOUT_MS = 60_000;

accountConformance("attempt limits under concurrency", (backend) => {
  it(
    "parallel wrong-password logins for one email: at most maxFailedLogins reach the password check",
    async () => {
      const world = await backend.world();
      const reg = await world.service.register({ email: "race@example.com", password: PASSWORD });
      expect(reg.ok).toBe(true);
      const results = await Promise.all(
        Array.from({ length: PARALLEL }, () =>
          world.service.login({ email: "race@example.com", password: "definitely-wrong-password" }),
        ),
      );
      const errors = results.map((r) => (r.ok ? "OK" : r.error));
      const guessed = errors.filter((e) => e === "INVALID_CREDENTIALS").length;
      expect(errors.every((e) => e === "INVALID_CREDENTIALS" || e === "RATE_LIMITED")).toBe(true);
      expect(guessed).toBeLessThanOrEqual(ACCOUNT_LIMITS.maxFailedLogins);
      expect(guessed).toBeGreaterThan(0);
      // والحسابُ مقفلٌ الآنَ حتّى بكلمةِ المرورِ الصحيحة داخلَ النافذة.
      expect(await world.service.login({ email: "race@example.com", password: PASSWORD })).toEqual({
        ok: false,
        error: "RATE_LIMITED",
      });
    },
    BULK_TIMEOUT_MS,
  );

  it(
    "parallel wrong-password logins from one client across many emails: at most maxFailedLoginsPerClient checked",
    async () => {
      const world = await backend.world();
      const total = ACCOUNT_LIMITS.maxFailedLoginsPerClient + 15;
      const results = await Promise.all(
        Array.from({ length: total }, (_, i) =>
          world.service.login(
            { email: `spray-${i}@example.com`, password: "some-common-password" },
            { client: "198.51.100.9" },
          ),
        ),
      );
      const guessed = results.filter((r) => !r.ok && r.error === "INVALID_CREDENTIALS").length;
      expect(guessed).toBeLessThanOrEqual(ACCOUNT_LIMITS.maxFailedLoginsPerClient);
      expect(results.filter((r) => !r.ok && r.error === "RATE_LIMITED").length).toBe(total - guessed);
    },
    BULK_TIMEOUT_MS,
  );

  it(
    "a correct password inside the limit still logs in, and its reservation is not counted as a failure",
    async () => {
      const world = await backend.world();
      await world.service.register({ email: "ok@example.com", password: PASSWORD });
      for (let i = 0; i < ACCOUNT_LIMITS.maxFailedLogins - 1; i++) {
        await world.service.login({ email: "ok@example.com", password: "wrong-password-xx" });
      }
      const good = await world.service.login({ email: "ok@example.com", password: PASSWORD });
      expect(good.ok).toBe(true);
      // أربعُ فاشلاتٍ + ناجحةٌ واحدة: الناجحةُ لم تُحتسَبْ فشلاً، فتبقى محاولةٌ خاطئةٌ واحدةٌ قبلَ القفل.
      expect(await world.service.login({ email: "ok@example.com", password: "wrong-password-xx" })).toEqual({
        ok: false,
        error: "INVALID_CREDENTIALS",
      });
      expect(await world.service.login({ email: "ok@example.com", password: PASSWORD })).toEqual({
        ok: false,
        error: "RATE_LIMITED",
      });
    },
    BULK_TIMEOUT_MS,
  );

  it(
    "parallel registrations from one client: at most maxRegistrationsPerClient accounts are created",
    async () => {
      const world = await backend.world();
      const total = ACCOUNT_LIMITS.maxRegistrationsPerClient + 10;
      const results = await Promise.all(
        Array.from({ length: total }, (_, i) =>
          world.service.register({ email: `bulk-${i}@example.com`, password: PASSWORD }, { client: "192.0.2.44" }),
        ),
      );
      const created = results.filter((r) => r.ok).length;
      expect(created).toBeLessThanOrEqual(ACCOUNT_LIMITS.maxRegistrationsPerClient);
      expect(results.filter((r) => !r.ok && r.error === "RATE_LIMITED").length).toBe(total - created);
    },
    BULK_TIMEOUT_MS,
  );
});
