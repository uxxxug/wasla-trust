/**
 * الغرض: أداةُ العمليّات `bootstrap-admin` على PostgreSQL حقيقيّ — ترقّي أوّلَ مديرٍ مرّةً واحدة،
 *   وتطبعُ نتيجةً بلا أسرار، وتخرجُ برموزٍ ثابتة.
 * الحالة: منفَّذ.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import pg from "pg";
import { bootstrapAdminMain } from "../../src/ops/bootstrap-admin.js";
import { createPgTrustStore } from "../../src/trust/store/pg.js";
import { createAccountService } from "../../src/trust/accounts.js";
import { DATABASE_URL, REQUIRE_DATABASE, scratchSchema, type Scratch } from "./harness.js";

describe("bootstrap-admin usage", () => {
  it("refuses without DATABASE_URL or --email", async () => {
    const errors = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(await bootstrapAdminMain(["--email", "a@example.com"], {})).toBe(2);
      expect(await bootstrapAdminMain([], { DATABASE_URL: "postgres://nobody@127.0.0.1:1/none" })).toBe(2);
      expect(await bootstrapAdminMain(["--email", "not-an-email"], { DATABASE_URL: "postgres://nobody@127.0.0.1:1/none" })).toBe(2);
    } finally {
      errors.mockRestore();
    }
  });
});

describe.skipIf(!DATABASE_URL && !REQUIRE_DATABASE)("bootstrap-admin [postgres]", () => {
  let scratch: Scratch;
  let pool: pg.Pool;
  let extra: pg.PoolConfig;
  beforeAll(async () => {
    scratch = await scratchSchema();
    extra = { options: `-c search_path=${scratch.schema},public` };
    pool = new pg.Pool({ connectionString: DATABASE_URL, ...extra, max: 2 });
  });
  afterAll(async () => {
    await pool?.end();
    await scratch?.close();
  });

  it("promotes the first admin once and prints only the result", async () => {
    const service = createAccountService({ store: createPgTrustStore(pool) });
    for (const email of ["ops@example.com", "late@example.com"]) {
      expect((await service.register({ email, password: "a-long-enough-password" })).ok).toBe(true);
    }
    const lines: string[] = [];
    const out = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      lines.push(String(chunk));
      return true;
    });
    try {
      const env = { DATABASE_URL };
      expect(await bootstrapAdminMain(["--email", "nobody@example.com"], env, extra)).toBe(3);
      expect(await bootstrapAdminMain(["--email", " OPS@example.com "], env, extra)).toBe(0);
      expect(await bootstrapAdminMain(["--email", "late@example.com"], env, extra)).toBe(3);
    } finally {
      out.mockRestore();
    }
    expect(lines.map((l) => JSON.parse(l))).toEqual([{ result: "not_found" }, { result: "promoted" }, { result: "admin_exists" }]);
    const { rows } = await pool.query("select email, role from trust_account order by email");
    expect(rows).toEqual([
      { email: "late@example.com", role: "member" },
      { email: "ops@example.com", role: "admin" },
    ]);
    const audit = await pool.query("select count(*)::int as n from trust_account_audit where event = 'account.bootstrap_admin'");
    expect(audit.rows[0].n).toBe(1);
  });
});
