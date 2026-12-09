/**
 * الغرض: تشغيلُ خدمةِ الثقة — نقطةُ الدخولِ وحدَها؛ القراراتُ كلُّها في `boot.ts`.
 * الحالة: منفَّذ (TR-2 ثمّ TR-6): يرفضُ الإقلاعَ بلا مصادقةٍ محسومةٍ (`CORE_BASE_URL` أو، خارجَ الإنتاج،
 *   `TRUST_DEV_AUTH=1`)، ويستمعُ على `127.0.0.1` افتراضياً. تحقّقُ جلسةِ Core مُنفَّذٌ ومختبَرٌ؛ النشرُ
 *   الفعليُّ لم يُنفَّذ ولا يُدَّعى.
 * ينتمي إلى: http
 */

import { bootFromEnv } from "./boot.js";
import { DevAuthRefused } from "./auth.js";

const port = Number(process.env.PORT ?? 8090);
const host = process.env.HOST ?? "127.0.0.1";

try {
  const { server, banner } = bootFromEnv(process.env);
  server.listen(port, host, () => {
    process.stderr.write(`${banner}\n`);
    process.stdout.write(`wasla-trust listening on http://${host}:${port}\n`);
  });
} catch (error) {
  if (error instanceof DevAuthRefused) {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
  throw error;
}
