/**
 * الغرض: مجموعةُ حساباتِ Trust الأصيلةِ (TR-8) على المخزنين — الذاكرةِ دائماً، وPostgreSQL حينَ
 *   توجدُ قاعدة. الحكمُ هنا لا في HTTP: التسجيلُ والدخولُ والجلساتُ والحياةُ والأدوارُ والاستعادةُ
 *   وحدُّ المحاولات. إذا اختلفَ المخزنانِ فالاختبارُ المشتركُ هو الحكم.
 * الحالة: منفَّذ.
 */
import { afterAll, beforeAll, describe } from "vitest";
import pg from "pg";
import { createMemoryTrustStore } from "../../src/trust/store/memory.js";
import { createPgTrustStore } from "../../src/trust/store/pg.js";
import {
  createAccountService,
  type AccountService,
  type AccountStore,
  type RecoveryDelivery,
} from "../../src/trust/accounts.js";
import type { TrustNetworkStore } from "../../src/trust/contracts.js";
import { DATABASE_URL, scratchSchema, type Scratch } from "../pg/harness.js";
import { T0 } from "../helpers.js";

export interface AccountWorld {
  readonly service: AccountService;
  readonly store: AccountStore;
  /** المخزنُ نفسُه من جهةِ الشبكة: التسجيلُ يُنشئُ الشخص، فيُرى هنا. */
  readonly network: TrustNetworkStore;
  readonly clock: { at: Date };
  readonly deliveries: RecoveryDelivery[];
}

export interface AccountBackend {
  readonly name: "memory" | "postgres";
  world(): Promise<AccountWorld>;
}

function build(store: AccountStore & TrustNetworkStore, clock: { at: Date }): AccountWorld {
  const deliveries: RecoveryDelivery[] = [];
  const service = createAccountService({
    store,
    now: () => clock.at,
    deliverRecovery: (delivery) => {
      deliveries.push(delivery);
    },
  });
  return { service, store, network: store, clock, deliveries };
}

const memory: AccountBackend = {
  name: "memory",
  async world() {
    const clock = { at: T0 };
    const store = createMemoryTrustStore({ now: () => clock.at });
    return build(store, clock);
  },
};

const ACCOUNT_TABLES =
  "trust_account_audit, trust_auth_attempt, trust_account_recovery_token, trust_account_session, trust_account, trust_person";

function postgres(): AccountBackend {
  let scratch: Scratch;
  let pool: pg.Pool;
  beforeAll(async () => {
    scratch = await scratchSchema();
    pool = new pg.Pool({
      connectionString: DATABASE_URL,
      options: `-c search_path=${scratch.schema},public`,
      max: 4,
    });
  });
  afterAll(async () => {
    await pool?.end();
    await scratch?.close();
  });
  return {
    name: "postgres",
    async world() {
      await pool.query(`truncate ${ACCOUNT_TABLES} restart identity cascade`);
      const clock = { at: T0 };
      const store = createPgTrustStore(pool, { now: () => clock.at });
      return build(store, clock);
    },
  };
}

export function accountConformance(name: string, body: (backend: AccountBackend) => void): void {
  describe(`${name} [memory]`, () => body(memory));
  describe.skipIf(!DATABASE_URL)(`${name} [postgres]`, () => body(postgres()));
}
