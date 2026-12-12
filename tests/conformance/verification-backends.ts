/**
 * الغرض: عالمُ اختبارِ التحقّقِ (TR-9) على المخزنين — الذاكرةِ دائماً، وPostgreSQL حينَ توجدُ قاعدة.
 *   الحساباتُ حقيقيّةٌ (TR-8) لأنَّ قضايا التحقّقِ مفاتيحُها الأجنبيّةُ إلى `trust_account`.
 * الحالة: منفَّذ.
 *
 * سجلُّ القراراتِ وسجلُّ الوصولِ يرفضانِ `truncate` (هذا ما نختبرُه)، فلا نُفرِّغُ الجداولَ بينَ
 * الاختبارات: مخطّطٌ واحدٌ لكلِّ ملفّ، وكلُّ عالمٍ ينشئُ حساباتٍ جديدةً ببريدٍ فريد. السلسلةُ مشتركةٌ
 * بينَ العوالمِ في الملفِّ نفسِه — وهي تبقى سليمةً، وهذا بذاتِه فحص.
 */
import { afterAll, beforeAll, describe } from "vitest";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { createMemoryTrustStore } from "../../src/trust/store/memory.js";
import { createPgTrustStore } from "../../src/trust/store/pg.js";
import { createAccountService, type AccountRole, type AccountStore } from "../../src/trust/accounts.js";
import { createMemoryVerificationStore } from "../../src/verification/store.js";
import { createPgVerificationStore } from "../../src/verification/store-pg.js";
import type { OutboxEventInput, VerificationStore } from "../../src/verification/store.js";
import { createDeterministicTestKycProvider } from "../../src/verification/kyc.js";
import {
  createVerificationService,
  type LevelChange,
  type Principal,
  type VerificationService,
  type VerificationServiceOptions,
} from "../../src/verification/service.js";
import { DATABASE_URL, scratchSchema, type Scratch } from "../pg/harness.js";
import { T0 } from "../helpers.js";

export interface VerificationWorld {
  readonly backend: "memory" | "postgres";
  readonly service: VerificationService;
  readonly store: VerificationStore;
  readonly accounts: AccountStore;
  readonly clock: { at: Date };
  readonly provider: ReturnType<typeof createDeterministicTestKycProvider> & { down: boolean };
  readonly changes: LevelChange[];
  /** حسابٌ حقيقيٌّ جديدٌ بالدورِ المطلوب. */
  account(role?: AccountRole): Promise<Principal>;
  /** الاتّصالُ الخامُ — PostgreSQL وحدَه (اختباراتُ العبث). */
  readonly pool: pg.Pool | null;
  /** المخطّطُ المؤقّتُ — PostgreSQL وحدَه (أدواتُ العمليّاتِ تفتحُ اتّصالَها). */
  readonly schema: string | null;
  /** خدمةٌ ثانيةٌ على المخزنِ نفسِه (تزامن: عمليّتانِ مستقلّتان). */
  sibling(): VerificationService;
}

export interface VerificationBackend {
  readonly name: "memory" | "postgres";
  world(): Promise<VerificationWorld>;
}

const PASSWORD = "a-long-enough-password";

function build(
  backend: "memory" | "postgres",
  accounts: AccountStore,
  store: VerificationStore,
  pool: pg.Pool | null,
  schema: string | null = null,
): VerificationWorld {
  const clock = { at: T0 };
  let down = false;
  const kyc = createDeterministicTestKycProvider({ unavailable: () => down });
  const provider = Object.defineProperty(kyc, "down", {
    get: () => down,
    set: (v: boolean) => {
      down = v;
    },
  }) as VerificationWorld["provider"];
  const accountService = createAccountService({ store: accounts, now: () => clock.at, deliverRecovery: () => undefined });
  const changes: LevelChange[] = [];
  const options: VerificationServiceOptions = {
    store,
    provider,
    now: () => clock.at,
    accountRole: async (id) => {
      const found = await accounts.accountById(id);
      if (!found.ok || found.value === null) return null;
      return { role: found.value.role, active: found.value.status === "active" };
    },
    onLevelChange: (change): OutboxEventInput[] => {
      changes.push(change);
      return [];
    },
  };
  const service = createVerificationService(options);
  return {
    backend,
    service,
    store,
    accounts,
    clock,
    provider,
    changes,
    pool,
    schema,
    sibling: () => createVerificationService(options),
    async account(role: AccountRole = "member") {
      const email = `v-${randomUUID().slice(0, 12)}@example.com`;
      const reg = await accountService.register({ email, password: PASSWORD });
      if (!reg.ok) throw new Error(`register failed: ${reg.error}`);
      const id = reg.value.account.account_id;
      if (role !== "member") {
        const updated = await accounts.updateAccount({
          accountId: id,
          role,
          at: clock.at,
          audit: { event: "account.role_changed", account_id: id, actor_account_id: null, detail: role },
        });
        if (!updated.ok) throw new Error("role update failed");
      }
      return { account_id: id, role };
    },
  };
}

const memory: VerificationBackend = {
  name: "memory",
  async world() {
    const accounts = createMemoryTrustStore({ now: () => T0 });
    return build("memory", accounts, createMemoryVerificationStore(), null);
  },
};

/** PostgreSQL وحدَه — لاختباراتِ العبثِ والتزامن (`tests/pg/verification-integrity.test.ts`). */
export function postgres(): VerificationBackend {
  let scratch: Scratch;
  let pool: pg.Pool;
  beforeAll(async () => {
    scratch = await scratchSchema();
    pool = new pg.Pool({ connectionString: DATABASE_URL, options: `-c search_path=${scratch.schema},public`, max: 6 });
  });
  afterAll(async () => {
    await pool?.end();
    // الحذفُ بـcascade يُسقطُ الجداولَ لا يُفرِّغُها؛ مشغّلاتُ منعِ الحذفِ لا تعترض.
    await scratch?.close();
  });
  return {
    name: "postgres",
    async world() {
      const accounts = createPgTrustStore(pool, { now: () => T0 });
      return build("postgres", accounts, createPgVerificationStore(pool, { onError: (e) => console.error("[pg verification]", (e as Error).message, (e as {detail?: string}).detail) }), pool, scratch.schema);
    },
  };
}

export function verificationConformance(name: string, body: (backend: VerificationBackend) => void): void {
  describe(`${name} [memory]`, () => body(memory));
  describe.skipIf(!DATABASE_URL)(`${name} [postgres]`, () => body(postgres()));
}
