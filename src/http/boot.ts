/**
 * الغرض: تركيبُ الخادمِ من البيئة — كلُّ قرارِ إقلاعٍ هنا ليُختبَرَ بلا عملية.
 * الحالة: منفَّذ (TR-2). يرفضُ الإقلاعَ بلا `TRUST_DEV_AUTH=1` لأنّ المصادقةَ الوحيدةَ تطويريّة
 *   (`docs/SECURITY.md` S-1). والمخزنُ في الذاكرةِ حتى TR-3.
 * ينتمي إلى: http
 */

import type { Server } from "node:http";
import { createTrustServer } from "./app.js";
import { devAuthenticatorFromEnv } from "./auth.js";
import { createMemoryTrustStore } from "../trust/store/memory.js";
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
  const store = createMemoryTrustStore();
  const server = createTrustServer({
    deps: { store, signer: secret ? () => createHmacQrSigner(secret) : () => null },
    authenticate,
    devEnrollment: store,
  });
  return {
    server,
    banner:
      "wasla-trust: DEV MODE — UNSAFE x-identity-id auth, dev enrollment on, memory store" +
      (secret ? ", qr signing" : ", qr off") +
      ". Never expose this process to a network.",
  };
}
