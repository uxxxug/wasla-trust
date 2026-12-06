/**
 * الغرض: مَن السائل؟ منفذُ المصادقةِ الذي يمرُّ به كلُّ مسارٍ محميّ، وتنفيذُه التطويريُّ الوحيد.
 * الحالة: منفَّذ (TR-2). **لا مصادقةَ حقيقيّةَ بعد**: التنفيذُ الوحيدُ يصدّقُ رأسَ `x-identity-id`
 *   كما هو، فلا يُسمَحُ به إلّا بإعلانِ وضعِ التطويرِ صراحةً (`TRUST_DEV_AUTH=1`).
 *   التحقّقُ من جلسةِ Core هو TR-6 (`docs/ARCHITECTURE.md §٥`، `docs/SECURITY.md` S-1).
 * ينتمي إلى: http
 */

import type { IncomingMessage } from "node:http";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** يُعيدُ `identity_id` السائلِ (UUID من Core) أو `null` فيُردُّ `401`. */
export type Authenticator = (request: IncomingMessage) => string | null;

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
  constructor() {
    super(
      "wasla-trust has no real authentication yet (Core session validation is TR-6). " +
        "Set TRUST_DEV_AUTH=1 to run with the UNSAFE x-identity-id header for local development only.",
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
