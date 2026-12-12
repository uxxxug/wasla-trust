/**
 * الغرض: مَن السائل؟ منفذُ المصادقةِ الذي يمرُّ به كلُّ مسارٍ محميّ، وتنفيذاه:
 *   (١) `coreSessionAuthenticator` — الإنتاجُ: يتحقّقُ من رمزِ الحاملِ لدى Core عبرَ العقدِ القائمِ
 *       `GET /v1/sessions/current`، ويبني هويّةَ السائلِ من جوابِ Core لا من رأسٍ يحدّدُه العميل.
 *   (٢) `unsafeDevHeaderAuthenticator` — للتطويرِ وحدَه: يصدّقُ `x-identity-id` بلا تحقّق.
 * الحالة: منفَّذ (TR-6). الإنتاجُ **Fail-Closed**: كلُّ ما عدا جوابِ `200` صالحٍ من Core يُرفَض —
 *   رمزٌ غائبٌ/معيبٌ/منتهٍ/مُلغى ⇒ `null` (فيُردُّ `401`)، وانقطاعُ Core أو مهلتُه أو جوابٌ لا يطابقُ
 *   العقدَ ⇒ `AuthUnavailable` (فيُردُّ `503`). لا ذاكرةَ مؤقّتةَ للجواب: إبطالُ الجلسةِ في Core يسري
 *   على الطلبِ التالي مباشرةً (الثمنُ نداءٌ لكلِّ طلب، وقرارُ التخزينِ المؤقّتِ يحتاجُ ADR).
 * ينتمي إلى: http
 */

import type { IncomingMessage } from "node:http";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BEARER = /^Bearer ([A-Za-z0-9._~+\/-]{16,2048}=*)$/;

/**
 * يُعيدُ `identity_id` السائلِ (UUID من Core) أو `null` فيُردُّ `401`.
 * يرمي `AuthUnavailable` حينَ يتعذّرُ الحكمُ (Core لا يجيب) فيُردُّ `503` — لا يُفتَحُ البابُ أبداً.
 */
export type Authenticator = (request: IncomingMessage) => string | null | Promise<string | null>;

/** تعذّرَ التحقّقُ الأمنيُّ لا أنّ السائلَ مرفوض؛ يُردُّ `503 {code:"auth_unavailable"}` ولا يمرُّ الطلب. */
export class AuthUnavailable extends Error {
  constructor(reason: string) {
    super(`core session verification unavailable: ${reason}`);
    this.name = "AuthUnavailable";
  }
}

/**
 * **للتطويرِ وحدَه.** يصدّقُ رأسَ `x-identity-id` بلا أيِّ تحقّق، فأيُّ عميلٍ ينتحلُ أيَّ أحد.
 * لا يُنشأُ إلّا عبرَ `devAuthenticatorFromEnv` الذي يشترطُ `TRUST_DEV_AUTH=1`، أو في الاختبارات.
 */
export function unsafeDevHeaderAuthenticator(): Authenticator {
  return (request) => {
    const value = request.headers["x-identity-id"];
    return typeof value === "string" && UUID.test(value) ? value.toLowerCase() : null;
  };
}

export class DevAuthRefused extends Error {
  constructor(reason = "") {
    super(
      "wasla-trust refuses to start: " +
        (reason ||
          "no authentication configured. Set TRUST_AUTH_MODE=native for Trust's own accounts and sessions, " +
            "CORE_BASE_URL (legacy TR-6) to verify sessions against Core, " +
            "or TRUST_DEV_AUTH=1 (outside production) for the UNSAFE x-identity-id header, local development only."),
    );
    this.name = "DevAuthRefused";
  }
}

/** `TRUST_DEV_AUTH=1` بالضبط، وإلّا يرفضُ الإقلاع (`Fail-Closed`): لا قيمةَ افتراضيّةَ تفتحُ الباب. */
export function devModeEnabled(env: Readonly<Record<string, string | undefined>>): boolean {
  return env.TRUST_DEV_AUTH === "1";
}

export function devAuthenticatorFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): Authenticator {
  if (!devModeEnabled(env)) throw new DevAuthRefused();
  return unsafeDevHeaderAuthenticator();
}

export interface CoreSessionAuthOptions {
  /** أصلُ Core بلا مسار، مثل `https://core.internal`. */
  readonly baseUrl: string;
  /** قابلٌ للحقنِ للاختبار؛ الافتراضيُّ `fetch` العامّ. */
  readonly fetch?: typeof fetch;
  /** مهلةُ النداءِ بالمللي ثانية؛ الافتراضيُّ 3000. تجاوزُها ⇒ `AuthUnavailable`. */
  readonly timeoutMs?: number;
}

/**
 * التحقّقُ الحقيقيُّ من الجلسة. لا يقرأُ هويّةً من أيِّ رأسٍ غيرِ `Authorization: Bearer`،
 * ويرفضُ بيانَ اعتمادِ خدمةٍ (`service_name` غيرُ فارغ): Trust يخدمُ الأشخاصَ، ولا تعملُ فيه خدمةٌ بصفةِ شخص.
 */
export function coreSessionAuthenticator(options: CoreSessionAuthOptions): Authenticator {
  const base = new URL(options.baseUrl);
  const endpoint = new URL("/v1/sessions/current", base).toString();
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 3000;

  return async (request) => {
    const header = request.headers.authorization;
    if (typeof header !== "string") return null;
    const match = BEARER.exec(header);
    if (match === null) return null;

    let response: Response;
    try {
      response = await doFetch(endpoint, {
        method: "GET",
        headers: { authorization: `Bearer ${match[1]}`, accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new AuthUnavailable(error instanceof Error ? error.name : "network");
    }

    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel();
      return null;
    }
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new AuthUnavailable(`status ${response.status}`);
    }

    let principal: unknown;
    try {
      principal = await response.json();
    } catch {
      throw new AuthUnavailable("unreadable body");
    }
    if (typeof principal !== "object" || principal === null) throw new AuthUnavailable("malformed principal");
    const { identity_id, session_id, service_name } = principal as Record<string, unknown>;
    if (typeof identity_id !== "string" || !UUID.test(identity_id)) throw new AuthUnavailable("malformed principal");
    if (typeof session_id !== "string" || !UUID.test(session_id)) throw new AuthUnavailable("malformed principal");
    if (service_name !== undefined && service_name !== null) return null;
    return identity_id.toLowerCase();
  };
}

/**
 * TR-8 (ADR 0001): **المصادقةُ الأصيلة** — الوضعُ الافتراضيُّ للإنتاج. رمزُ الحاملِ جلسةُ Trust المعتمة،
 * والسائلُ `account_id` حسابِ Trust (وهو `identity_id` شخصِه في الشبكة). لا نداءَ لـCore.
 * Fail-Closed: رمزٌ مجهولٌ/منتهٍ/مُبطَلٌ أو حسابٌ موقوف ⇒ `null` (401)؛ تعذّرُ المخزن ⇒ `AuthUnavailable` (503).
 */
export interface NativePrincipalSource {
  readonly principal: (
    token: string | null,
  ) => Promise<{ ok: true; value: { readonly account_id: string } } | { ok: false; error: string }>;
}

const NATIVE_BEARER = /^Bearer ([A-Za-z0-9_-]{20,512})$/;

export function nativeSessionAuthenticator(accounts: NativePrincipalSource): Authenticator {
  return async (request) => {
    const header = request.headers.authorization;
    if (typeof header !== "string") return null;
    const match = NATIVE_BEARER.exec(header);
    if (match === null) return null;
    const result = await accounts.principal(match[1]!);
    if (result.ok) return result.value.account_id;
    if (result.error === "ACCOUNT_STORE_UNAVAILABLE") throw new AuthUnavailable("account store");
    return null;
  };
}

export interface AuthConfig {
  /**
   * `native` جلسةُ Trust الأصيلة (الافتراضيُّ المعلَن)، و`core` تحقّقُ جلسةِ Core (TR-6، وضعٌ قديمٌ
   * اختياريّ)، و`dev` للرأسِ التطويريّ. في `native` يبني الإقلاعُ المصادِقَ من خدمةِ الحسابات؛
   * `authenticate` هنا `null` لأنّ الخدمةَ لا تُعرَفُ قبلَ المخزن.
   */
  readonly mode: "native" | "core" | "dev";
  readonly authenticate: Authenticator | null;
}

/**
 * قرارُ الإقلاعِ الوحيد للمصادقة (Fail-Closed):
 *  - `NODE_ENV=production` يمنعُ `TRUST_DEV_AUTH` مهما كانت قيمتُه، ويشترطُ `CORE_BASE_URL` بـ`https`.
 *  - `CORE_BASE_URL` و`TRUST_DEV_AUTH=1` معاً مرفوضان: لا يُترَكُ الرأسُ التطويريُّ بجانبِ التحقّقِ الحقيقيّ.
 *  - لا أيٌّ منهما ⇒ رفضُ الإقلاع.
 */
export function authFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  fetchImpl?: typeof fetch,
): AuthConfig {
  const production = env.NODE_ENV === "production";
  const coreUrl = env.CORE_BASE_URL;
  const dev = devModeEnabled(env);
  const mode = env.TRUST_AUTH_MODE;

  if (production && dev) throw new DevAuthRefused("TRUST_DEV_AUTH=1 is forbidden when NODE_ENV=production.");
  if (mode !== undefined && mode !== "" && mode !== "native" && mode !== "core") {
    throw new DevAuthRefused("TRUST_AUTH_MODE must be 'native' or 'core'.");
  }
  if (mode === "native") {
    // الحسابُ الأصيلُ لا يقبلُ الرأسَ التطويريَّ بجانبِه. `CORE_BASE_URL` مسموحٌ هنا لعميلِ Core
    // (account-links، TR-10) لا للمصادقة: Core لا يُصدِرُ جلساتِ Trust.
    if (dev) throw new DevAuthRefused("TRUST_AUTH_MODE=native and TRUST_DEV_AUTH=1 are mutually exclusive.");
    return { mode: "native", authenticate: null };
  }
  if (mode === "core" && (coreUrl === undefined || coreUrl === "")) {
    throw new DevAuthRefused("TRUST_AUTH_MODE=core requires CORE_BASE_URL.");
  }
  if (coreUrl !== undefined && coreUrl !== "" && dev) {
    throw new DevAuthRefused("CORE_BASE_URL and TRUST_DEV_AUTH=1 are mutually exclusive.");
  }
  if (coreUrl !== undefined && coreUrl !== "") {
    let parsed: URL;
    try {
      parsed = new URL(coreUrl);
    } catch {
      throw new DevAuthRefused("CORE_BASE_URL is not a valid URL.");
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new DevAuthRefused("CORE_BASE_URL must be http(s).");
    }
    if (production && parsed.protocol !== "https:") {
      throw new DevAuthRefused("CORE_BASE_URL must be https when NODE_ENV=production.");
    }
    const timeout = env.CORE_TIMEOUT_MS === undefined ? undefined : Number(env.CORE_TIMEOUT_MS);
    if (timeout !== undefined && (!Number.isFinite(timeout) || timeout < 100 || timeout > 30000)) {
      throw new DevAuthRefused("CORE_TIMEOUT_MS must be between 100 and 30000.");
    }
    return {
      mode: "core",
      authenticate: coreSessionAuthenticator({
        baseUrl: parsed.origin,
        ...(fetchImpl ? { fetch: fetchImpl } : {}),
        ...(timeout !== undefined ? { timeoutMs: timeout } : {}),
      }),
    };
  }
  return { mode: "dev", authenticate: devAuthenticatorFromEnv(env) };
}
