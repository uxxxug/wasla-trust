/**
 * الغرض: مسارُ إدارةٍ للقراءةِ فقط — حالةُ صندوقِ الصادر `GET /v1/admin/outbox/status` (EVENTS §3.3).
 *   المصادقةُ رمزُ الحسابِ الأصيل (TR-8)، والدورُ `admin` القائمُ نفسُه (لا سياسةَ صلاحيّاتٍ جديدة).
 * الحالة: منفَّذ. التوثيقُ: `docs/API.md` §٦.٣.
 * ينتمي إلى: http
 *
 * الجوابُ أعدادٌ وأزمنةٌ فقط (لا ظرفَ ولا معرّفَ شخص)، فلا يُسجَّلُ في سجلِّ الوصولِ الحسّاس.
 * الحكمُ `failing` لا يجعلُ الجوابَ `503`: هذا تقريرٌ لمدير، والفحصُ الآليُّ منفذُ العاملِ أو `ops:outbox-status`.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { bearerToken, type AccountService } from "../trust/accounts.js";
import { evaluateOutboxHealth, type OutboxOpsStore } from "../events/outbox-ops.js";

export interface AdminOpsRouteDeps {
  readonly accounts: AccountService;
  /** غيابُه (لا قاعدة) ⇒ `503 OUTBOX_UNAVAILABLE`؛ الذاكرةُ لا صادرَ دائمَ لها. */
  readonly outbox?: OutboxOpsStore;
  readonly staleAfterMs: number;
  readonly now?: () => Date;
  readonly send: (response: ServerResponse, status: number, body: unknown) => void;
}

/** يعيدُ `true` إن عالجَ الطلب. ما خارجَ `/v1/admin/outbox/` لا يُمَسّ. */
export async function handleAdminOpsRoute(
  deps: AdminOpsRouteDeps,
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
): Promise<boolean> {
  if (!path.startsWith("/v1/admin/outbox/")) return false;
  const { send } = deps;
  const principal = await deps.accounts.principal(bearerToken(request.headers.authorization));
  if (!principal.ok) {
    const code = principal.error;
    if (code === "ACCOUNT_SUSPENDED" || code === "FORBIDDEN") send(response, 403, { code });
    else if (code === "ACCOUNT_STORE_UNAVAILABLE") send(response, 503, { code });
    else send(response, 401, { code: "UNAUTHENTICATED" });
    return true;
  }
  if (principal.value.role !== "admin") {
    send(response, 403, { code: "FORBIDDEN" });
    return true;
  }
  if (path !== "/v1/admin/outbox/status" || request.method !== "GET") {
    send(response, 404, { code: "not_found" });
    return true;
  }
  if (deps.outbox === undefined) {
    send(response, 503, { code: "OUTBOX_UNAVAILABLE" });
    return true;
  }
  const now = (deps.now ?? (() => new Date()))();
  const status = await deps.outbox.status(now);
  if (!status.ok) {
    send(response, 503, { code: "OUTBOX_UNAVAILABLE" });
    return true;
  }
  send(response, 200, { status: status.value, health: evaluateOutboxHealth(status.value, now, deps.staleAfterMs) });
  return true;
}
