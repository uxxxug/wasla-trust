/**
 * الغرض: سياسةُ احتسابِ المحاولاتِ المحجوبةِ تحتَ التزامن (TR-8، §9.5 من التوجيه، 2026-12-13).
 *
 * ## السياسةُ المعتمَدة (ما في `main` منذ #77، لا ما في الفرعِ `fix/tr8-atomic-attempt-limits`)
 *
 * - **المحاولةُ المقبولةُ تُحتسَبُ فوراً**: `admitAttempt` يحجزُ صفّاً بنتيجةِ `failed` تحتَ قفلٍ على `(scope, key_hash)`،
 *   فلا يتجاوزُ الحدَّ طلبانِ متزامنان. والحدُّ **بالضبط** لا «على الأكثر»: الحجزُ تشاؤميٌّ فلا يضيعُ مقعدٌ أيضاً.
 * - **المحاولةُ المحجوبةُ لا تُحتسَب**: الصفُّ `blocked` يبقى للتدقيقِ والقياس، لكنّه لا يدخلُ العدَّ أبداً — لا في العدِّ
 *   المصفّى (`countResult: "failed"`: الدخولُ وحدُّ العميل) ولا في العدِّ غيرِ المصفّى (الاستعادة، تسجيلُ العميل).
 *   لو احتُسِبَ (كما في الفرعِ القديم، `countResult === undefined || …`) لصارَ سيلٌ من طلباتٍ مرفوضةٍ لا تكلّفُ المهاجمَ
 *   شيئاً يُبقي صاحبَ البريدِ محجوباً عن الاستعادةِ إلى الأبد (حرمانٌ من الخدمة)، دونَ أن يزيدَ حمايةً: المحجوبُ لم يبلغِ
 *   التحقّقَ ولم يُرسِلْ رمزاً.
 *
 * كلُّ اختبارٍ هنا متزامنٌ (`Promise.all`) وعلى المخزنين. فحصُ الطفرة: إعادةُ عدِّ `blocked` (سطرُ الفرعِ القديم) في أيٍّ
 * من المخزنين تُسقِطُ اختباراتِ «لا يمدُّ نفسَه» على ذلك المخزن؛ وإسقاطُ القفل/الحجزِ يُسقِطُ اختباراتِ «بالضبط».
 * الحالة: منفَّذ — على الذاكرةِ وعلى PostgreSQL الحقيقيّ.
 */
import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { accountConformance, type AccountWorld } from "./account-backends.js";
import { ACCOUNT_LIMITS } from "../../src/trust/accounts.js";

const PASSWORD = "a-long-enough-password";
const BULK_TIMEOUT_MS = 90_000;
const MINUTE = 60_000;

function advance(world: AccountWorld, ms: number): void {
  world.clock.at = new Date(world.clock.at.getTime() + ms);
}

const key = (s: string): string => createHash("sha256").update(s).digest("hex");

accountConformance("blocked-attempt policy under concurrency", (backend) => {
  it(
    "store: concurrent unfiltered admissions admit exactly `limit`; the blocked flood is recorded but never counted",
    async () => {
      const world = await backend.world();
      const limit = 5;
      const windowMs = 60 * MINUTE;
      const admit = () =>
        world.store.admitAttempt({
          scope: "recovery",
          keyHash: key("store-flood"),
          since: new Date(world.clock.at.getTime() - windowMs),
          limit,
          at: world.clock.at,
          blockedAudit: { event: "recovery.throttled", account_id: null, actor_account_id: null, detail: "rate_limited" },
        });
      const first = await Promise.all(Array.from({ length: 30 }, admit));
      expect(first.every((r) => r.ok)).toBe(true);
      expect(first.filter((r) => r.ok && r.value.admitted).length).toBe(limit);

      // سيلٌ متزامنٌ ثانٍ قربَ نهايةِ النافذة: كلُّه محجوب.
      advance(world, windowMs - MINUTE);
      const flood = await Promise.all(Array.from({ length: 40 }, admit));
      expect(flood.filter((r) => r.ok && r.value.admitted).length).toBe(0);

      // خرجَ المقبولُ من النافذة، والمحجوبُ (70 صفّاً، 40 منها داخلَ النافذة) لا يُحتسَب: يُقبَلُ `limit` بالضبطِ مرّةً أخرى.
      advance(world, 2 * MINUTE);
      const after = await Promise.all(Array.from({ length: 12 }, admit));
      expect(after.filter((r) => r.ok && r.value.admitted).length).toBe(limit);
    },
    BULK_TIMEOUT_MS,
  );

  it(
    "recovery: a concurrent flood delivers exactly maxRecoveryRequests tokens, and a concurrent late flood does not extend the block",
    async () => {
      const world = await backend.world();
      expect((await world.service.register({ email: "owner@example.com", password: PASSWORD })).ok).toBe(true);
      const ask = () => world.service.requestRecovery({ email: "owner@example.com" });

      const burst = await Promise.all(Array.from({ length: 25 }, ask));
      // الجوابُ نفسُه للجميع (لا يُكشَفُ الحجبُ ولا وجودُ البريد)، والتسليمُ بالحدِّ بالضبط.
      expect(burst.every((r) => r.ok)).toBe(true);
      expect(world.deliveries.length).toBe(ACCOUNT_LIMITS.maxRecoveryRequests);

      advance(world, ACCOUNT_LIMITS.recoveryWindowMs - MINUTE);
      await Promise.all(Array.from({ length: 30 }, ask));
      expect(world.deliveries.length).toBe(ACCOUNT_LIMITS.maxRecoveryRequests);

      // المقبولُ الأوّلُ خرجَ من النافذة؛ ثلاثون محجوباً ما زالت فيها ولا تُحتسَب.
      advance(world, 2 * MINUTE);
      await Promise.all(Array.from({ length: 10 }, ask));
      expect(world.deliveries.length).toBe(2 * ACCOUNT_LIMITS.maxRecoveryRequests);
    },
    BULK_TIMEOUT_MS,
  );

  it(
    "registration per client: concurrent bursts create exactly maxRegistrationsPerClient, and blocked ones do not extend the client block",
    async () => {
      const world = await backend.world();
      const client = { client: "198.51.100.77" };
      const reg = (tag: string) => (_: unknown, i: number) =>
        world.service.register({ email: `${tag}-${i}@example.com`, password: PASSWORD }, client);

      const first = await Promise.all(Array.from({ length: ACCOUNT_LIMITS.maxRegistrationsPerClient + 15 }, reg("a")));
      expect(first.filter((r) => r.ok).length).toBe(ACCOUNT_LIMITS.maxRegistrationsPerClient);
      expect(first.filter((r) => !r.ok).every((r) => !r.ok && r.error === "RATE_LIMITED")).toBe(true);

      advance(world, ACCOUNT_LIMITS.registrationWindowMs - MINUTE);
      const late = await Promise.all(Array.from({ length: ACCOUNT_LIMITS.maxRegistrationsPerClient + 5 }, reg("b")));
      expect(late.filter((r) => r.ok).length).toBe(0);

      advance(world, 2 * MINUTE);
      const after = await Promise.all(Array.from({ length: ACCOUNT_LIMITS.maxRegistrationsPerClient + 5 }, reg("c")));
      expect(after.filter((r) => r.ok).length).toBe(ACCOUNT_LIMITS.maxRegistrationsPerClient);
    },
    BULK_TIMEOUT_MS,
  );

  it(
    "login: exactly maxFailedLogins concurrent guesses reach the password check; blocked guesses do not extend the lockout",
    async () => {
      const world = await backend.world();
      expect((await world.service.register({ email: "lock@example.com", password: PASSWORD })).ok).toBe(true);
      const guess = () => world.service.login({ email: "lock@example.com", password: "definitely-wrong-password" });

      const first = await Promise.all(Array.from({ length: 20 }, guess));
      const checked = first.filter((r) => !r.ok && r.error === "INVALID_CREDENTIALS").length;
      expect(checked).toBe(ACCOUNT_LIMITS.maxFailedLogins);
      expect(first.filter((r) => !r.ok && r.error === "RATE_LIMITED").length).toBe(20 - checked);

      advance(world, ACCOUNT_LIMITS.loginWindowMs - MINUTE);
      const late = await Promise.all(Array.from({ length: 20 }, guess));
      expect(late.every((r) => !r.ok && r.error === "RATE_LIMITED")).toBe(true);

      // الفاشلةُ الأولى خرجت؛ العشرونَ المحجوبةُ لا تُحتسَب ⇒ كلمةُ المرورِ الصحيحةُ تدخلُ، وبالتوازي معها لا تتجاوزُ الخاطئةُ الحدّ.
      advance(world, 2 * MINUTE);
      const mixed = await Promise.all([
        world.service.login({ email: "lock@example.com", password: PASSWORD }),
        ...Array.from({ length: 12 }, guess),
      ]);
      const wrongChecked = mixed.slice(1).filter((r) => !r.ok && r.error === "INVALID_CREDENTIALS").length;
      expect(wrongChecked).toBeLessThanOrEqual(ACCOUNT_LIMITS.maxFailedLogins);
      // الصحيحةُ إمّا تدخلُ وإمّا تصلُ بعدَ امتلاءِ الحدِّ فتُحجَب؛ لا تُرفَضُ أبداً بـINVALID_CREDENTIALS.
      if (!mixed[0]!.ok) expect(mixed[0]).toEqual({ ok: false, error: "RATE_LIMITED" });
    },
    BULK_TIMEOUT_MS,
  );

  it(
    "login after the window: with no new failures, the correct password logs in even though blocked rows are still inside the window",
    async () => {
      const world = await backend.world();
      expect((await world.service.register({ email: "owner2@example.com", password: PASSWORD })).ok).toBe(true);
      await Promise.all(
        Array.from({ length: 15 }, () => world.service.login({ email: "owner2@example.com", password: "wrong-password-zz" })),
      );
      advance(world, ACCOUNT_LIMITS.loginWindowMs - MINUTE);
      await Promise.all(
        Array.from({ length: 30 }, () => world.service.login({ email: "owner2@example.com", password: "wrong-password-zz" })),
      );
      advance(world, 2 * MINUTE);
      expect((await world.service.login({ email: "owner2@example.com", password: PASSWORD })).ok).toBe(true);
    },
    BULK_TIMEOUT_MS,
  );
});
