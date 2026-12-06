/**
 * الغرض: عزلُ كلِّ ملفِّ اختبارٍ على PostgreSQL في مخطّطٍ (schema) جديدٍ بهجراتِ Trust كاملة.
 * الحالة: منفَّذ — يعملُ حينَ يوجدُ `DATABASE_URL`، ويُتخطّى بلا قاعدة. وفي وظيفةِ CI
 *   «Verify against PostgreSQL» يُضبَطُ `TRUST_REQUIRE_DATABASE=1` فيصيرُ غيابُ القاعدةِ فشلاً لا تخطّياً.
 */
import pg from "pg";

export const DATABASE_URL = process.env.DATABASE_URL;
export const REQUIRE_DATABASE = process.env.TRUST_REQUIRE_DATABASE === "1";

type Migrate = (client: pg.Client, options?: { log?: (line: string) => void }) => Promise<void>;

export async function loadMigrate(): Promise<Migrate> {
  const path = "../../scripts/db-migrate.mjs";
  const mod = (await import(path)) as { migrate: Migrate };
  return mod.migrate;
}

export interface Scratch {
  readonly client: pg.Client;
  readonly schema: string;
  close(): Promise<void>;
}

/** مخطّطٌ مؤقّتٌ باسمٍ عشوائيّ؛ `search_path` يبدأُ به فتنشأُ الجداولُ فيه، و`public` بعده للامتداد. */
export async function scratchSchema(): Promise<Scratch> {
  if (!DATABASE_URL) throw new Error("DATABASE_URL is required");
  const schema = `trust_test_${Math.random().toString(36).slice(2, 10)}`;
  const client = new pg.Client({ connectionString: DATABASE_URL });
  await client.connect();
  await client.query(`create schema ${schema}`);
  await client.query(`set search_path to ${schema}, public`);
  const migrate = await loadMigrate();
  await migrate(client);
  return {
    client,
    schema,
    async close() {
      await client.query(`drop schema ${schema} cascade`);
      await client.end();
    },
  };
}
