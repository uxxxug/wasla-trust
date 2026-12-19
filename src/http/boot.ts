/**
 * الغرض: تركيبُ الخادمِ من البيئة — كلُّ قرارِ إقلاعٍ هنا ليُختبَرَ بلا عملية.
 * الحالة: منفَّذ (TR-2 ثمّ TR-6). المصادقةُ تُقرَّرُ في `authFromEnv`: `CORE_BASE_URL` ⇒ تحقّقٌ حقيقيٌّ
 *   من جلسةِ Core ولا مسارَ تسجيلٍ تطويريّاً ولا صفحةَ تطوير؛ `TRUST_DEV_AUTH=1` ⇒ وضعُ تطويرٍ غيرُ آمنٍ
 *   مرفوضٌ في `NODE_ENV=production`؛ لا أيٌّ منهما ⇒ رفضُ الإقلاع (`docs/SECURITY.md` S-1).
 *   المخزنُ PostgreSQL حينَ يوجدُ `DATABASE_URL` (TR-3)، وإلّا الذاكرة — والإنتاجُ بلا `DATABASE_URL` مرفوض.
 *   `CORE_EVENT_SIGNING_SECRET` (و`_PREVIOUS` أثناءَ التدوير) يركّبُ مستلمَ أحداثِ Core (TR-7).
 * ينتمي إلى: http
 */

import { createPgOutboxOps } from "../events/outbox-relay-pg.js";
import { staleAfterFromEnv, UsageError } from "../ops/outbox-relay.js";
import type { Server } from "node:http";
import { createTrustServer } from "./app.js";
import { authFromEnv, DevAuthRefused, nativeSessionAuthenticator } from "./auth.js";
import pg from "pg";
import { createMemoryTrustStore } from "../trust/store/memory.js";
import { createPgTrustStore } from "../trust/store/pg.js";
import { createHmacQrSigner } from "../trust/qr.js";
import { createCoreEventReceiver, CoreEventSecretRefused } from "../events/receiver.js";
import { createAccountService } from "../trust/accounts.js";
import { createVerificationService } from "../verification/service.js";
import { createMemoryVerificationStore } from "../verification/store.js";
import { createPgVerificationStore } from "../verification/store-pg.js";
import { kycProviderFromEnv, KycProviderRefused } from "../verification/kyc.js";
import { createContactService, createMemoryContactStore, otpIssueLimitsFromEnv, OtpLimitsRefused, otpSecretFromEnv, otpSendersFromEnv, OtpSenderRefused, type OtpIssueLimits } from "../verification/contact.js";
import { coreErasureClientFromEnv, createCoreErasureService, createMemoryCoreErasureStore } from "../verification/core-erasure.js";
import { createPgCoreErasureStore } from "../verification/core-erasure-pg.js";
import { coreLinksClientFromEnv, CoreLinksConfigRefused, createCoreLinkService, createMemoryCoreLinkStore } from "../verification/core-links.js";
import { createPgContactStore, createPgCoreLinkStore, writeTrustOutbox } from "../verification/contact-pg.js";
import { verificationChangedEvent } from "../events/trust-verification.js";

export interface Booted {
  readonly server: Server;
  /** سطرٌ واحدٌ يقولُ ما الذي يعملُ فعلاً وما الذي ما زالَ مؤقّتاً. */
  readonly banner: string;
}

/** يرمي `DevAuthRefused` إن لم تُحسَمِ المصادقةُ بأمان؛ لا خادمَ نصفَ مفتوح. */
export function bootFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  fetchImpl?: typeof fetch,
): Booted {
  const auth = authFromEnv(env, fetchImpl);
  const production = env.NODE_ENV === "production";
  const url = env.DATABASE_URL;
  if (production && !url) {
    // مخزنُ الذاكرةِ في الإنتاجِ ينسى كلَّ كتابةٍ ويقولُ إنّه جاهز (H-1 في Core).
    throw new DevAuthRefused("NODE_ENV=production requires DATABASE_URL (an in-memory store would forget every write).");
  }
  const secret = env.WASLA_QR_SECRET;
  const pool = url ? new pg.Pool({ connectionString: url, max: 10 }) : null;
  // عميلٌ خاملٌ تنقطعُ صلتُه (إعادةُ تشغيلِ القاعدة، إنهاءُ المدير) يُطلِقُ `error` على المجمَّع؛ بلا مستمعٍ يصيرُ استثناءً
  // غيرَ ملتقَطٍ يُسقِطُ العمليّةَ ويطبعُ معاملاتِ الاتّصالِ بكلمةِ المرور. المجمَّعُ يُسقِطُ ذلك العميلَ ويفتحُ غيرَه عندَ الحاجة،
  // فيكفي سطرٌ برمزِ SQLSTATE وحدَه — لا رسالةَ ولا عنوانَ اتّصال.
  pool?.on("error", (error: Error & { code?: unknown }) => {
    const code = typeof error.code === "string" && /^[0-9A-Z]{5}$/.test(error.code) ? error.code : "unknown";
    process.stderr.write(`wasla-trust: database connection error (${code}); the pool reconnects on next use.\n`);
  });
  const store = pool ? createPgTrustStore(pool) : createMemoryTrustStore();
  const dev = auth.mode === "dev";
  // TR-7: مستلمُ `core.identity.verified` لا يُركَّبُ إلّا بسرِّ الاشتراك؛ سرٌّ أقصرُ من 32 حرفاً يرفضُ الإقلاع.
  const secrets = [env.CORE_EVENT_SIGNING_SECRET, env.CORE_EVENT_SIGNING_SECRET_PREVIOUS].filter(
    (s): s is string => typeof s === "string" && s.length > 0,
  );
  let coreEvents;
  try {
    coreEvents = env.CORE_EVENT_SIGNING_SECRET ? createCoreEventReceiver({ secrets, sink: store }) : undefined;
  } catch (error) {
    if (error instanceof CoreEventSecretRefused) throw new DevAuthRefused(error.message);
    throw error;
  }
  // TR-8: الحساباتُ الأصيلةُ تعملُ على المخزنِ نفسِه ولا تحتاجُ Core؛ تسليمُ رمزِ الاستعادةِ منفذٌ
  // يُحقَنُ بمزوّدِ بريدٍ حقيقيٍّ حينَ يُعتمَد (EXT-OTP) — لا يُعادُ الرمزُ في أيِّ جواب.
  const accounts = createAccountService({ store });
  // TR-9: التحقّقُ على المخزنِ نفسِه. مزوّدُ KYC من `TRUST_KYC_PROVIDER` (اختبارٌ حتميٌّ خارجَ الإنتاجِ
  // وحدَه؛ لا مزوّدَ إنتاجيٌّ معتمَدٌ بعد ⇒ التقديمُ يعودُ `PROVIDER_UNAVAILABLE`).
  let kyc;
  try {
    kyc = kycProviderFromEnv(env);
  } catch (error) {
    if (error instanceof KycProviderRefused) throw new DevAuthRefused(error.message);
    throw error;
  }
  const logStoreError = (what: string) => (e: unknown) => console.error(`wasla-trust: ${what} store error:`, (e as { code?: string }).code ?? "unknown");
  // TR-10: تغيّرُ المستوى يكتبُ `trust.verification.changed` v1 في `trust_outbox` بمعاملةِ الانتقالِ نفسِها.
  const verificationStore = pool
    ? createPgVerificationStore(pool, { onError: logStoreError("verification"), writeOutbox: writeTrustOutbox })
    : createMemoryVerificationStore();
  // TR-10: منفذا الإرسالِ (`fake` خارجَ الإنتاجِ وحدَه) ومفتاحُ HMAC للرموز، وعميلُ Core لربطِ الحساب.
  let senders;
  let otpSecret;
  let otpLimits: OtpIssueLimits;
  let coreLinksClient;
  let coreErasureClient;
  try {
    senders = otpSendersFromEnv(env);
    otpSecret = otpSecretFromEnv(env, senders.email !== null || senders.sms !== null);
    otpLimits = otpIssueLimitsFromEnv(env);
    coreLinksClient = coreLinksClientFromEnv(env, fetchImpl);
    coreErasureClient = coreErasureClientFromEnv(env, fetchImpl);
  } catch (error) {
    if (error instanceof OtpSenderRefused || error instanceof OtpLimitsRefused || error instanceof CoreLinksConfigRefused) throw new DevAuthRefused(error.message);
    throw error;
  }
  const verification = createVerificationService({
    store: verificationStore,
    provider: kyc,
    accountRole: async (id) => {
      const found = await store.accountById(id);
      if (!found.ok || found.value === null) return null;
      return { role: found.value.role, active: found.value.status === "active" };
    },
    onLevelChange: (change) => [verificationChangedEvent(change)],
  });
  const contactStore = pool ? createPgContactStore(pool, { onError: logStoreError("contact") }) : createMemoryContactStore();
  const contact = createContactService({ store: contactStore, verification, senders, secret: otpSecret, limits: otpLimits });
  const coreLinks = createCoreLinkService({
    contact: contactStore,
    links: pool ? createPgCoreLinkStore(pool, { onError: logStoreError("core link") }) : createMemoryCoreLinkStore(),
    core: coreLinksClient,
  });
  // Trust's party in Core's erasure: ledger on the database when there is one. Without a Core
  // client the row stays `pending` (CORE_ERASURE_DISABLED) and is sent by the first configured run.
  const coreErasure = createCoreErasureService({
    store: pool ? createPgCoreErasureStore(pool, { onError: logStoreError("core erasure") }) : createMemoryCoreErasureStore(),
    core: coreErasureClient,
  });
  // حالةُ الصادرِ لمدير: على القاعدةِ وحدَها (الذاكرةُ لا صادرَ دائمَ لها ⇒ 503).
  let outboxStaleAfterMs;
  try {
    outboxStaleAfterMs = staleAfterFromEnv(env.TRUST_OUTBOX_STALE_AFTER_MS);
  } catch (error) {
    if (error instanceof UsageError) throw new DevAuthRefused(error.message);
    throw error;
  }
  const outbox = pool ? createPgOutboxOps(pool, { onError: logStoreError("outbox") }) : undefined;
  const authenticate = auth.mode === "native" ? nativeSessionAuthenticator(accounts) : auth.authenticate;
  if (authenticate === null) throw new DevAuthRefused("authentication mode resolved without an authenticator.");
  if (env.TRUST_TRUSTED_PROXY !== undefined && env.TRUST_TRUSTED_PROXY !== "" && env.TRUST_TRUSTED_PROXY !== "1") {
    throw new DevAuthRefused("TRUST_TRUSTED_PROXY must be exactly 1 when set.");
  }
  const server = createTrustServer({
    deps: { store, signer: secret ? () => createHmacQrSigner(secret) : () => null },
    authenticate,
    accounts,
    verification,
    contact,
    coreLinks,
    coreErasure,
    outboxStaleAfterMs,
    ...(outbox ? { outbox } : {}),
    trustProxy: env.TRUST_TRUSTED_PROXY === "1",
    ...(coreEvents ? { coreEvents } : {}),
    // التسجيلُ والصفحةُ التطويريّانِ لا يوجدانِ إلّا في وضعِ التطوير؛ في وضعِ Core يعودانِ مساراً مجهولاً.
    ...(dev ? { devEnrollment: store, web: { dir: env.TRUST_WEB_DIR ?? "web" } } : {}),
    // صفحةُ الحسابِ الأصيل (F-T02): لا تُرسِلُ `x-identity-id` ولا تملكُ تسجيلاً تطويريّاً؛ تُصادِقُ بـ`Bearer` وحدَه.
    ...(auth.mode === "native" ? { web: { dir: env.TRUST_WEB_DIR ?? "web", variant: "account" as const } } : {}),
  });
  if (pool) server.on("close", () => void pool.end());
  const storeText = pool ? "postgres store" : "memory store";
  const qrText =
    (secret ? ", qr signing" : ", qr off") +
    (coreEvents ? ", core events on" : ", core events off") +
    (kyc ? `, kyc ${kyc.name}${kyc.productionGrade ? "" : " (test only)"}` : ", kyc none") +
    `, otp email ${senders.email ? `${senders.email.name} (test only)` : "none"}, otp sms ${senders.sms ? `${senders.sms.name} (test only)` : "none"}` +
    (coreLinksClient ? ", core account-links on" : ", core account-links off");
  return {
    server,
    banner: auth.mode === "native"
      ? `wasla-trust: native Trust accounts and sessions (fail-closed), ${storeText}${qrText}, no dev enrollment, account page on /.`
      : dev
      ? `wasla-trust: DEV MODE — UNSAFE x-identity-id auth, dev enrollment on, ${storeText}${qrText}, dev page on /. Never expose this process to a network.`
      : `wasla-trust: core session auth (fail-closed), ${storeText}${qrText}, no dev enrollment, no dev page.`,
  };
}
