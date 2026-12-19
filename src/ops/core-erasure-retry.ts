/**
 * Purpose: retry Trust's pending/retained/failed Core erasures (Core #153, `POST /v1/account-links/erase`)
 *   from a scheduler. Ops path, not HTTP.
 * Status: implemented, tested on PostgreSQL (tests/pg/core-erasure.test.ts).
 * Belongs to: ops
 *
 * Usage: `DATABASE_URL=… TRUST_CORE_LINKS_URL=… TRUST_CORE_SERVICE_TOKEN=… node dist/ops/core-erasure-retry.js [--limit N]`.
 * Safe to repeat and to run concurrently: rows are claimed with `for update skip locked`, Core's
 * endpoint is idempotent, and `complete` is terminal in the database.
 * Output: one JSON line `{"attempted":n,"complete":n,"retained":n,"pending":n,"failed":n}` (counts only).
 * Exit codes: 0 ok; 2 usage/configuration (including no Core client); 1 ledger unavailable.
 */

import pg from "pg";
import { coreErasureClientFromEnv, createCoreErasureService, type CoreErasureClient } from "../verification/core-erasure.js";
import { createPgCoreErasureStore } from "../verification/core-erasure-pg.js";

export async function coreErasureRetryMain(
  env: Readonly<Record<string, string | undefined>>,
  argv: readonly string[] = [],
  /** Tests only: extra pool settings (e.g. `search_path` for a scratch schema) and a fake Core. */
  poolExtra: Readonly<pg.PoolConfig> = {},
  overrides: { readonly core?: CoreErasureClient; readonly now?: () => Date } = {},
): Promise<number> {
  let limit = 50;
  if (argv.length > 0) {
    if (argv.length !== 2 || argv[0] !== "--limit" || !/^[1-9][0-9]{0,2}$/.test(argv[1]!)) {
      process.stderr.write("usage: core-erasure-retry [--limit 1..500]\n");
      return 2;
    }
    limit = Math.min(500, Number(argv[1]));
  }
  if (!env.DATABASE_URL) {
    process.stderr.write("usage: DATABASE_URL=… TRUST_CORE_LINKS_URL=… TRUST_CORE_SERVICE_TOKEN=… core-erasure-retry\n");
    return 2;
  }
  let core: CoreErasureClient | null;
  try {
    core = overrides.core ?? coreErasureClientFromEnv(env);
  } catch (error) {
    // The message names variables only, never their values.
    process.stderr.write(`core-erasure-retry: ${(error as Error).message}\n`);
    return 2;
  }
  if (core === null) {
    process.stderr.write("core-erasure-retry: TRUST_CORE_LINKS_URL and TRUST_CORE_SERVICE_TOKEN are required\n");
    return 2;
  }
  const pool = new pg.Pool({ ...poolExtra, connectionString: env.DATABASE_URL, max: 2 });
  try {
    const service = createCoreErasureService({
      store: createPgCoreErasureStore(pool),
      core,
      ...(overrides.now ? { now: overrides.now } : {}),
    });
    const pass = await service.retryDue(limit);
    if (!pass.ok) {
      process.stderr.write("core-erasure-retry: core erasure ledger unavailable\n");
      return 1;
    }
    process.stdout.write(`${JSON.stringify(pass.value)}\n`);
    return 0;
  } finally {
    await pool.end();
  }
}

if (process.argv[1] !== undefined && /core-erasure-retry\.(js|ts)$/.test(process.argv[1])) {
  coreErasureRetryMain(process.env, process.argv.slice(2)).then(
    (code) => process.exit(code),
    () => process.exit(1),
  );
}
