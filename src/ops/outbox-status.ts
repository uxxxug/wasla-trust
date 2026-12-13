/**
 * الغرض: حالةُ ناقلِ الصادرِ للمراقب: ما ينتظرُ وما يستحقُّ الآنَ وما يُعادُ وما ماتَ وما يحجبُه الميّت، وأقدمُ منتظِر،
 *   وآخرُ تسليمٍ وآخرُ محاولة، والحكم (`src/events/outbox-ops.ts` `evaluateOutboxHealth`). قراءةٌ فقط، بلا قفل.
 * الحالة: منفَّذ. لم يُنشَر.
 * ينتمي إلى: ops
 *
 * الاستعمال: `DATABASE_URL=… [TRUST_OUTBOX_STALE_AFTER_MS=900000] node dist/ops/outbox-status.js`
 * المخرجُ سطرُ JSON: `{"health","reasons","oldest_pending_age_ms","status":{…}}`.
 * رمزُ الخروج: 0 `ok` · 4 `degraded` · 5 `failing` · 1 تعذّرُ القاعدة · 2 استعمالٌ خاطئ — فيصلحُ فحصاً مباشراً لمراقبٍ
 * (Nagios/systemd/cron) بلا تحليلٍ للمخرج.
 */

import pg from "pg";
import { createPgOutboxOps } from "../events/outbox-relay-pg.js";
import { evaluateOutboxHealth } from "../events/outbox-ops.js";
import { staleAfterFromEnv, UsageError } from "./outbox-relay.js";

export const HEALTH_EXIT = { ok: 0, degraded: 4, failing: 5 } as const;

export async function outboxStatusMain(
  env: Readonly<Record<string, string | undefined>>,
  options: { readonly poolExtra?: Readonly<pg.PoolConfig>; readonly now?: () => Date; readonly out?: (l: string) => void; readonly errOut?: (l: string) => void } = {},
): Promise<number> {
  const out = options.out ?? ((l) => process.stdout.write(`${l}\n`));
  const errOut = options.errOut ?? ((l) => process.stderr.write(`${l}\n`));
  let staleAfterMs: number;
  try {
    staleAfterMs = staleAfterFromEnv(env.TRUST_OUTBOX_STALE_AFTER_MS);
  } catch (error) {
    if (error instanceof UsageError) {
      errOut(`outbox-status: ${error.message}`);
      return 2;
    }
    throw error;
  }
  if (!env.DATABASE_URL) {
    errOut("usage: DATABASE_URL=… outbox-status");
    return 2;
  }
  const now = options.now ?? (() => new Date());
  const pool = new pg.Pool({ ...options.poolExtra, connectionString: env.DATABASE_URL, max: 1 });
  pool.on("error", () => undefined);
  try {
    const s = await createPgOutboxOps(pool).status(now());
    if (!s.ok) {
      errOut("outbox-status: outbox store unavailable");
      return 1;
    }
    const h = evaluateOutboxHealth(s.value, now(), staleAfterMs);
    out(JSON.stringify({ ...h, status: s.value }));
    return HEALTH_EXIT[h.health];
  } finally {
    await pool.end();
  }
}

if (process.argv[1] !== undefined && /outbox-status\.(js|ts)$/.test(process.argv[1])) {
  outboxStatusMain(process.env).then(
    (code) => process.exit(code),
    () => process.exit(1),
  );
}
