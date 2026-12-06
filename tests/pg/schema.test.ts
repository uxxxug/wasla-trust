/**
 * الغرض: إثباتُ أنّ مخطّطَ Trust (`migrations/`) يُطبَّقُ على PostgreSQL حقيقيٍّ وأنّ قيودَه تعمل.
 * الحالة: منفَّذ — أوّلُ اختبارٍ على قاعدةٍ حقيقيّةٍ في هذا المستودع. لا يختبرُ المخزنَ `pg.ts`:
 *   ذلكَ ينتظرُ دُفعةَ المخزنِ (ROADMAP · TR-3).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DATABASE_URL, REQUIRE_DATABASE, loadMigrate, scratchSchema, type Scratch } from "./harness.js";

const TABLES = [
  "circle_consent_log",
  "circle_members",
  "circles",
  "network_endorsements",
  "network_relationships",
  "trust_engagement",
  "trust_person",
  "wasla_code_tombstones",
];

const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";

describe("database requirement", () => {
  it("is present whenever the job demands it", () => {
    if (REQUIRE_DATABASE) expect(DATABASE_URL, "TRUST_REQUIRE_DATABASE=1 without DATABASE_URL").toBeTruthy();
  });
});

describe.skipIf(!DATABASE_URL)("trust schema on PostgreSQL", () => {
  let db: Scratch;
  beforeAll(async () => {
    db = await scratchSchema();
  });
  afterAll(async () => {
    await db?.close();
  });

  const fails = async (sql: string, params: unknown[] = []) => {
    await db.client.query("savepoint s");
    let error: unknown = null;
    try {
      await db.client.query(sql, params);
    } catch (e) {
      error = e;
    }
    await db.client.query("rollback to savepoint s");
    return error as { code?: string } | null;
  };

  it("creates exactly the eight trust tables", async () => {
    const { rows } = await db.client.query(
      "select table_name from information_schema.tables where table_schema = $1 and table_name <> 'trust_schema_migrations' order by 1",
      [db.schema],
    );
    expect(rows.map((r) => r.table_name)).toEqual(TABLES);
  });

  it("records each migration with a checksum and is idempotent", async () => {
    const migrate = await loadMigrate();
    await migrate(db.client);
    const { rows } = await db.client.query("select version, checksum from trust_schema_migrations order by 1");
    expect(rows.length).toBeGreaterThanOrEqual(1);
    expect(rows[0].version).toBe("0001");
    expect(rows[0].checksum).toMatch(/^[0-9a-f]{64}$/);
  });

  it("refuses a non-canonical wasla code and accepts a canonical one", async () => {
    await db.client.query("begin");
    const bad = await fails(
      "insert into trust_person (identity_id, wasla_code, role, city_id, city_name_ar, city_name_en) values ($1, 'WSL-ABCD', 'rider', 'x', 'x', 'x')",
      [A],
    );
    expect(bad?.code).toBe("23514");
    await db.client.query(
      "insert into trust_person (identity_id, wasla_code, role, city_id, city_name_ar, city_name_en) values ($1, 'WSL-0000-0000-0', 'rider', 'x', 'x', 'x'), ($2, 'WSL-0000-0001-1', 'rider', 'x', 'x', 'x')",
      [A, B],
    );
    const self = await fails(
      "insert into network_relationships (owner_identity_id, counterpart_identity_id, state) values ($1, $1, 'saved')",
      [A],
    );
    expect(self?.code).toBe("23514");
    const state = await fails(
      "insert into network_relationships (owner_identity_id, counterpart_identity_id, state) values ($1, $2, 'friend')",
      [A, B],
    );
    expect(state?.code).toBe("23514");
    const endorseSelf = await fails(
      "insert into network_endorsements (endorser_identity_id, subject_identity_id) values ($1, $1)",
      [A],
    );
    expect(endorseSelf?.code).toBe("23514");
    await db.client.query("rollback");
  });

  it("enforces the invitation shape on circle_members", async () => {
    await db.client.query("begin");
    await db.client.query(
      "insert into trust_person (identity_id, wasla_code, role, city_id, city_name_ar, city_name_en) values ($1, 'WSL-0000-0000-0', 'rider', 'x', 'x', 'x'), ($2, 'WSL-0000-0001-1', 'rider', 'x', 'x', 'x')",
      [A, B],
    );
    const { rows } = await db.client.query("insert into circles (owner_identity_id, name) values ($1, 'أسرة') returning id", [A]);
    const circle = rows[0].id as string;
    const noExpiry = await fails(
      "insert into circle_members (circle_id, member_identity_id, status) values ($1, $2, 'invited')",
      [circle, B],
    );
    expect(noExpiry?.code).toBe("23514");
    await db.client.query(
      "insert into circle_members (circle_id, member_identity_id, status, expires_at) values ($1, $2, 'invited', now() + interval '7 days')",
      [circle, B],
    );
    const emptyName = await fails("insert into circles (owner_identity_id, name) values ($1, '   ')", [A]);
    expect(emptyName?.code).toBe("23514");
    await db.client.query("rollback");
  });
});
