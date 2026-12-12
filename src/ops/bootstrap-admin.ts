/**
 * الغرض: ترقيةُ **أوّلِ** مديرٍ لحسابِ Trust أصيلٍ قائم — مسارُ عمليّاتٍ على القاعدةِ مباشرةً، لا HTTP.
 * الحالة: منفَّذ (TR-8 تكميل). يرقّي الحسابَ صاحبَ البريدِ فقط حينَ لا مديرَ نشطاً، تحتَ قفلٍ استشاريٍّ
 *   يمنعُ مديرَينِ متسابقَين، ويُلحِقُ `account.bootstrap_admin` بسجلِّ التدقيق. وجودُ مديرٍ ⇒ رفضٌ
 *   (`admin_exists`): كلُّ ترقيةٍ بعدَها عبرَ `PATCH /v1/auth/accounts/{id}` من مديرٍ مُصادَق.
 * ينتمي إلى: ops
 *
 * الاستعمال (لا يطبعُ سرّاً): `DATABASE_URL=… node dist/ops/bootstrap-admin.js --email person@example.com`
 * المخرجُ سطرُ JSON واحد `{"result": "promoted" | "admin_exists" | "not_found" | "not_active"}`؛
 * رمزُ الخروج 0 للترقية، 3 للرفضِ المعروف، 2 لخطأِ الاستعمال، 1 لتعذّرِ القاعدة.
 */

import pg from "pg";
import { createPgTrustStore } from "../trust/store/pg.js";
import { canonicalEmail } from "../trust/accounts.js";

export async function bootstrapAdminMain(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  /** للاختبار فقط: إعداداتُ اتّصالٍ إضافيّة (مثلَ `search_path` لمخطّطٍ مؤقّت). */
  poolExtra: Readonly<pg.PoolConfig> = {},
): Promise<number> {
  const index = argv.indexOf("--email");
  const email = index >= 0 ? canonicalEmail(argv[index + 1]) : null;
  if (email === null || !env.DATABASE_URL) {
    process.stderr.write("usage: DATABASE_URL=… bootstrap-admin --email <account email>\n");
    return 2;
  }
  const pool = new pg.Pool({ ...poolExtra, connectionString: env.DATABASE_URL, max: 1 });
  try {
    const store = createPgTrustStore(pool);
    const result = await store.bootstrapAdmin({ email, at: new Date() });
    if (!result.ok) {
      process.stderr.write("bootstrap-admin: account store unavailable\n");
      return 1;
    }
    process.stdout.write(`${JSON.stringify({ result: result.value })}\n`);
    return result.value === "promoted" ? 0 : 3;
  } finally {
    await pool.end();
  }
}

if (process.argv[1] !== undefined && /bootstrap-admin\.(js|ts)$/.test(process.argv[1])) {
  bootstrapAdminMain(process.argv.slice(2), process.env).then(
    (code) => process.exit(code),
    () => process.exit(1),
  );
}
