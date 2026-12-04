/**
 * الغرض: تشغيلُ خدمةِ الثقة — نقطةُ الدخولِ وحدَها.
 * الحالة: هيكلٌ عاملٌ للتطوير. المصادقةُ الحقيقيّةُ (جلسةُ CORE) والتخزينُ في Postgres
 *   الخطوتانِ التاليتانِ؛ هنا مخزنٌ في الذاكرةِ ومفتاحٌ من البيئةِ كي تُقاسَ الواجهة.
 * ينتمي إلى: http
 */

import { createTrustServer } from "./app.js";
import { createMemoryTrustStore } from "../trust/store/memory.js";
import { createHmacQrSigner } from "../trust/qr.js";

const port = Number(process.env.PORT ?? 8090);
const secret = process.env.WASLA_QR_SECRET;

const store = createMemoryTrustStore();
const server = createTrustServer({
  deps: { store, signer: secret ? () => createHmacQrSigner(secret) : () => null },
});

server.listen(port, () => {
  // سجلٌّ واحدٌ عند الإقلاع: ما الذي يعملُ فعلًا، وما الذي ما زالَ مؤقّتًا.
  process.stdout.write(
    `wasla-trust listening on :${port} (memory store${secret ? ", qr signing" : ", qr off"})\n`,
  );
});
