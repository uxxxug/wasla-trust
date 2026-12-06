#!/usr/bin/env node
// الغرض: تطبيقُ هجراتِ Trust على قاعدتِه هو وحدَه (`DATABASE_URL`) وعرضُ حالتِها.
// الحالة: منفَّذ — يُستعمَلُ في CI (وظيفة «Verify against PostgreSQL») وفي التطوير المحليّ.
// لا يُشغَّلُ على قاعدةٍ إنتاجيّة: لا تفويضَ تشغيليّاً بذلك (BRIEF · المحظورات).
//
//   node scripts/db-migrate.mjs up       يطبّقُ كلَّ ملفٍّ في migrations/ لم يُطبَّق، كلٌّ في معاملةٍ واحدة
//   node scripts/db-migrate.mjs status   يعرضُ المطبَّقَ والمعلَّق، ويفشلُ إن تغيّرَ ملفٌّ طُبِّقَ سابقاً
//
// كلُّ ملفٍّ مطبَّقٍ تُحفَظُ بصمتُه (sha256): تعديلُ هجرةٍ بعدَ تطبيقِها خطأٌ يُرفَض، لا تحديثٌ صامت.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DIR = join(ROOT, "migrations");
const FILE = /^(\d{4})_[a-z0-9_]+\.sql$/;

export function listMigrations() {
  return readdirSync(DIR)
    .filter((name) => FILE.test(name))
    .sort()
    .map((name) => {
      const sql = readFileSync(join(DIR, name), "utf8");
      return { version: name.slice(0, 4), name, sql, checksum: createHash("sha256").update(sql).digest("hex") };
    });
}

const LEDGER = `create table if not exists trust_schema_migrations (
  version    text primary key,
  name       text not null,
  checksum   text not null,
  applied_at timestamptz not null default now()
)`;

export async function migrate(client, { log = () => {} } = {}) {
  await client.query(LEDGER);
  const applied = new Map((await client.query("select version, checksum from trust_schema_migrations")).rows.map((r) => [r.version, r.checksum]));
  for (const m of listMigrations()) {
    const seen = applied.get(m.version);
    if (seen !== undefined) {
      if (seen !== m.checksum) throw new Error(`migration ${m.name} changed after it was applied`);
      continue;
    }
    await client.query("begin");
    try {
      await client.query(m.sql);
      await client.query("insert into trust_schema_migrations (version, name, checksum) values ($1, $2, $3)", [m.version, m.name, m.checksum]);
      await client.query("commit");
      log(`applied ${m.name}`);
    } catch (error) {
      await client.query("rollback");
      throw error;
    }
  }
}

async function status(client) {
  await client.query(LEDGER);
  const applied = new Map((await client.query("select version, checksum from trust_schema_migrations")).rows.map((r) => [r.version, r.checksum]));
  let drift = false;
  for (const m of listMigrations()) {
    const seen = applied.get(m.version);
    const state = seen === undefined ? "pending" : seen === m.checksum ? "applied" : "CHANGED";
    if (state === "CHANGED") drift = true;
    process.stdout.write(`${state.padEnd(8)} ${m.name}\n`);
  }
  if (drift) throw new Error("an applied migration was modified");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const command = process.argv[2];
  const url = process.env.DATABASE_URL;
  if (!url) {
    process.stderr.write("DATABASE_URL is required\n");
    process.exit(2);
  }
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    if (command === "up") await migrate(client, { log: (line) => process.stdout.write(`${line}\n`) });
    else if (command === "status") await status(client);
    else {
      process.stderr.write("usage: db-migrate.mjs up|status\n");
      process.exitCode = 2;
    }
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  } finally {
    await client.end();
  }
}
