/**
 * الغرض: تشغيلُ صيانةِ التحقّقِ (TR-9) من المجدوِل — انتهاءُ الموافقاتِ ومهلِ المعلومات، ومحوُ دليلِ
 *   القضايا المنتهيةِ بعدَ مدّةِ الاستبقاء. الفاعلُ `system` في سجلِّ القرارات. مسارُ عمليّاتٍ لا HTTP.
 * الحالة: منفَّذ. سياسةُ الاستبقاء: `docs/VERIFICATION.md` §الاستبقاء.
 * ينتمي إلى: ops
 *
 * الاستعمال: `DATABASE_URL=… node dist/ops/verification-maintenance.js` (تكرارٌ آمن: كلُّ خطوةٍ
 * مقارنةٌ-ثمَّ-كتابة، والمستحقُّ يُعالَجُ مرّةً). المخرجُ سطرُ JSON
 * `{"expired":n,"information_expired":n,"evidence_purged":n}`؛ رمزُ الخروج 0 نجاح، 2 استعمال، 1 تعذّر القاعدة.
 */

import pg from "pg";
import { createVerificationService } from "../verification/service.js";
import { createPgVerificationStore } from "../verification/store-pg.js";

export async function verificationMaintenanceMain(
  env: Readonly<Record<string, string | undefined>>,
  /** للاختبار فقط: إعداداتُ اتّصالٍ إضافيّة (مثلَ `search_path` لمخطّطٍ مؤقّت). */
  poolExtra: Readonly<pg.PoolConfig> = {},
  now: () => Date = () => new Date(),
): Promise<number> {
  if (!env.DATABASE_URL) {
    process.stderr.write("usage: DATABASE_URL=… verification-maintenance\n");
    return 2;
  }
  const pool = new pg.Pool({ ...poolExtra, connectionString: env.DATABASE_URL, max: 2 });
  try {
    const service = createVerificationService({
      store: createPgVerificationStore(pool),
      provider: null,
      // الصيانةُ لا تُسنِدُ قضايا.
      accountRole: async () => null,
      now,
    });
    const result = await service.maintenance("system");
    if (!result.ok) {
      process.stderr.write("verification-maintenance: verification store unavailable\n");
      return 1;
    }
    process.stdout.write(`${JSON.stringify(result.value)}\n`);
    return 0;
  } finally {
    await pool.end();
  }
}

if (process.argv[1] !== undefined && /verification-maintenance\.(js|ts)$/.test(process.argv[1])) {
  verificationMaintenanceMain(process.env).then(
    (code) => process.exit(code),
    () => process.exit(1),
  );
}
