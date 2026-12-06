/**
 * الغرض: تركيبُ الخادمِ من البيئة — كلُّ قرارِ إقلاعٍ هنا ليُختبَرَ بلا عملية.
 * الحالة: منفَّذ (TR-2). يرفضُ الإقلاعَ بلا `TRUST_DEV_AUTH=1` لأنّ المصادقةَ الوحيدةَ تطويريّة
 *   (`docs/SECURITY.md` S-1). المخزنُ PostgreSQL حينَ يوجدُ `DATABASE_URL` (TR-3)، وإلّا الذاكرة.
 * ينتمي إلى: http
 */

import type { Server } from "node:http";
import { createTrustServer } from "./app.js";
import { devAuthenticatorFromEnv } from "./auth.js";
import pg from "pg";
import { createMemoryTrustStore } from "../trust/store/memory.js";
import { createPgTrustStore } from "../trust/store/pg.js";
import { createHmacQrSigner } from "../trust/qr.js";

export interface Booted {
  readonly server: Server;
  /** سطرٌ واحدٌ يقولُ ما الذي يعملُ فعلاً وما الذي ما زالَ مؤقّتاً. */
  readonly banner: string;
}

/** يرمي `DevAuthRefused` إن لم يُعلَنْ وضعُ التطوير؛ لا خادمَ نصفَ مفتوح. */
export function bootFromEnv(env: Readonly<Record<string, string | undefined>>): Booted {
  const authenticate = devAuthenticatorFromEnv(env);
  const secret = env.WASLA_QR_SECRET;
  const url = env.DATABASE_URL;
  const pool = url ? new pg.Pool({ connectionString: url, max: 10 }) : null;
  const store = pool ? createPgTrustStore(pool) : createMemoryTrustStore();
  const server = createTrustServer({
    deps: { store, signer: secret ? () => createHmacQrSigner(secret) : () => null },
    authenticate,
    devEnrollment: store,
    web: { dir: env.TRUST_WEB_DIR ?? "web" },
  });
  if (pool) server.on("close", () => void pool.end());
  return {
    server,
    banner:
      "wasla-trust: DEV MODE — UNSAFE x-identity-id auth, dev enrollment on, " +
      (pool ? "postgres store" : "memory store") +
      (secret ? ", qr signing" : ", qr off") +
      ", dev page on /" +
      ". Never expose this process to a network.",
  };
}
