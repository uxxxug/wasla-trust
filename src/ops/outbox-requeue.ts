/**
 * الغرض: إعادةُ جدولةِ حدثِ صادرٍ **ميّت** بعدَ إصلاحِ سببِه — المخرجُ الموثَّقُ الوحيدُ من الموت (`docs/EVENTS.md` §3.3).
 *   يُدرِجُ صفّاً في `trust_outbox_requeue` (إلحاقيّ، باسمِ المشغّلِ وسببِه)؛ الناقلُ يعيدُ المحاولةَ في دورِه التالي
 *   بميزانيّةِ محاولاتٍ جديدة، وأحداثُ الحسابِ المحجوبةُ خلفَه تتبعُه بالترتيب. لا يتخطّى حدثاً ولا يُعدِّلُ ظرفاً.
 * الحالة: منفَّذ. لم يُنشَر.
 * ينتمي إلى: ops
 *
 * الاستعمال: `DATABASE_URL=… node dist/ops/outbox-requeue.js --event <uuid> --actor <name> --reason "<8+ chars>"`
 * المخرجُ سطرُ JSON بالسجلّ. رمزُ الخروج: 0 أُعيد · 4 رُفِض (`REQUEUE_NOT_DEAD`/`REQUEUE_ALREADY_PENDING`/
 * `REQUEUE_UNKNOWN_EVENT`/`REQUEUE_INVALID`) · 1 تعذّرُ القاعدة · 2 استعمالٌ خاطئ.
 */

import pg from "pg";
import { createPgOutboxOps } from "../events/outbox-relay-pg.js";

export function parseRequeueArgs(args: readonly string[]): { event: string; actor: string; reason: string } | string {
  const v: Record<string, string> = {};
  for (let i = 0; i < args.length; i += 2) {
    const k = args[i]!;
    if (!["--event", "--actor", "--reason"].includes(k)) return `unknown argument ${k}`;
    const val = args[i + 1];
    if (val === undefined) return `missing value for ${k}`;
    v[k.slice(2)] = val;
  }
  if (!v.event || !v.actor || !v.reason) return "--event, --actor and --reason are required";
  return { event: v.event, actor: v.actor, reason: v.reason };
}

export async function outboxRequeueMain(
  env: Readonly<Record<string, string | undefined>>,
  args: readonly string[],
  options: { readonly poolExtra?: Readonly<pg.PoolConfig>; readonly now?: () => Date; readonly out?: (l: string) => void; readonly errOut?: (l: string) => void } = {},
): Promise<number> {
  const out = options.out ?? ((l) => process.stdout.write(`${l}\n`));
  const errOut = options.errOut ?? ((l) => process.stderr.write(`${l}\n`));
  const parsed = parseRequeueArgs(args);
  if (typeof parsed === "string" || !env.DATABASE_URL) {
    errOut(`outbox-requeue: ${typeof parsed === "string" ? parsed : "DATABASE_URL is required"}; usage: DATABASE_URL=… outbox-requeue --event <uuid> --actor <name> --reason "<text>"`);
    return 2;
  }
  const pool = new pg.Pool({ ...options.poolExtra, connectionString: env.DATABASE_URL, max: 1 });
  pool.on("error", () => undefined);
  try {
    const r = await createPgOutboxOps(pool).requeue({ event_id: parsed.event, actor: parsed.actor, reason: parsed.reason, at: (options.now ?? (() => new Date()))() });
    if (r.ok) {
      out(JSON.stringify({ requeued: r.value }));
      return 0;
    }
    if (r.error.code === "OUTBOX_STORE_FAILED") {
      errOut("outbox-requeue: outbox store unavailable");
      return 1;
    }
    out(JSON.stringify({ refused: r.error }));
    return 4;
  } finally {
    await pool.end();
  }
}

if (process.argv[1] !== undefined && /outbox-requeue\.(js|ts)$/.test(process.argv[1])) {
  outboxRequeueMain(process.env, process.argv.slice(2)).then(
    (code) => process.exit(code),
    () => process.exit(1),
  );
}
