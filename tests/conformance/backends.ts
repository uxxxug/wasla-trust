/**
 * الغرض: مجموعةٌ واحدةٌ تُشغَّلُ على المخزنين (TR-3). كلُّ اختبارٍ في `tests/conformance/` يكتبُ
 *   القاعدةَ مرّةً ويُشغَّلُ على الذاكرةِ دائماً، وعلى PostgreSQL حينَ يوجدُ `DATABASE_URL`.
 * الحالة: منفَّذ. على PostgreSQL: مخطّطٌ مؤقّتٌ لكلِّ ملفّ (`tests/pg/harness.ts`)، وكلُّ `world()`
 *   يُفرغُ الجداولَ ثمّ يزرعُ الأشخاص؛ والساعةُ نفسُها تُحقَنُ في المخزنين.
 */
import { afterAll, beforeAll, describe } from "vitest";
import pg from "pg";
import type { DevEnrollment } from "../../src/trust/enrollment.js";
import type { TrustNetworkStore } from "../../src/trust/contracts.js";
import type { IdentityVerificationSink } from "../../src/events/core-identity.js";
import { createMemoryTrustStore, type Engagement, type Person } from "../../src/trust/store/memory.js";
import { createPgTrustStore } from "../../src/trust/store/pg.js";
import { DATABASE_URL, scratchSchema, type Scratch } from "../pg/harness.js";
import { T0 } from "../helpers.js";

export interface World {
  readonly store: TrustNetworkStore & DevEnrollment & IdentityVerificationSink;
  readonly clock: { at: Date };
  seedPerson(person: Person): Promise<void>;
  seedEngagement(engagement: Engagement): Promise<void>;
  membersOf(circleId: string): Promise<readonly unknown[]>;
}

export interface Backend {
  readonly name: "memory" | "postgres";
  world(...people: Person[]): Promise<World>;
}

const memory: Backend = {
  name: "memory",
  async world(...people) {
    const clock = { at: T0 };
    const store = createMemoryTrustStore({ now: () => clock.at });
    for (const p of people) store.seedPerson(p);
    return {
      store,
      clock,
      seedPerson: async (p) => store.seedPerson(p),
      seedEngagement: async (e) => store.seedEngagement(e),
      membersOf: async (id) => store.membersOf(id),
    };
  },
};

const TABLES =
  "circle_consent_log, circle_members, circles, network_endorsements, network_relationships, trust_engagement, wasla_code_tombstones, trust_identity_verification, trust_inbound_event, trust_person";

function postgres(): Backend {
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

  const seedPerson = async (p: Person) => {
    await pool.query(
      `insert into trust_person (identity_id, wasla_code, full_name, qr_token_version, identity_verified, erased_at, is_blocked, is_staff)
       values ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [p.identity_id, p.wasla_code, p.full_name, p.qr_token_version, p.identity_verified, p.erased_at, p.is_blocked, p.is_staff],
    );
  };

  return {
    name: "postgres",
    async world(...people) {
      await pool.query(`truncate ${TABLES} restart identity cascade`);
      for (const p of people) await seedPerson(p);
      const clock = { at: T0 };
      const store = createPgTrustStore(pool, { now: () => clock.at });
      return {
        store,
        clock,
        seedPerson,
        seedEngagement: async (e) => {
          await pool.query(
            `insert into trust_engagement (a_identity_id, b_identity_id, completed, active) values ($1, $2, $3, $4)
             on conflict (a_identity_id, b_identity_id)
             do update set completed = trust_engagement.completed + excluded.completed,
                           active = trust_engagement.active + excluded.active`,
            [e.a, e.b, e.completed, e.active],
          );
        },
        membersOf: async (id) =>
          (await pool.query("select * from circle_members where circle_id = $1", [id])).rows,
      };
    },
  };
}

/** يكتبُ المجموعةَ مرّةً لكلِّ مخزن: `[memory]` دائماً و`[postgres]` حينَ توجدُ القاعدة. */
export function conformance(name: string, body: (backend: Backend) => void): void {
  describe(`${name} [memory]`, () => body(memory));
  describe.skipIf(!DATABASE_URL)(`${name} [postgres]`, () => body(postgres()));
}
