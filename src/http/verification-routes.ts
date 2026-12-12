/**
 * الغرض: مساراتُ HTTP لنظامِ التحقّق (TR-9): مساراتُ المستخدمِ `/v1/verification/*` ومساراتُ
 *   الإدارةِ والمراجعة `/v1/admin/verification/*`. المصادقةُ رمزُ حسابِ Trust الأصيل (TR-8) وحدَه.
 * الحالة: منفَّذ. التوثيقُ: `docs/API.md` §التحقّق و`docs/VERIFICATION.md`.
 * ينتمي إلى: http
 *
 * كلُّ رمزِ خطأٍ مغلقٌ في `verificationStatusOf`؛ لا رمزَ مجهولٌ يمرُّ كنجاح.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { bearerToken, type AccountErrorCode, type AccountService } from "../trust/accounts.js";
import type { Principal, VerificationErrorCode, VerificationService } from "../verification/service.js";

export function verificationStatusOf(code: VerificationErrorCode): number {
  switch (code) {
    case "INVALID_REQUEST":
    case "EVIDENCE_MISMATCH":
    case "PROVIDER_REJECTED_INPUT":
      return 400;
    case "FORBIDDEN":
    case "NOT_ASSIGNED":
      return 403;
    case "NOT_FOUND":
      return 404;
    case "LIVE_CASE_EXISTS":
    case "INVALID_TRANSITION":
    case "STALE":
    case "PREREQUISITE_MISSING":
    case "PROVIDER_FAILED":
      return 409;
    case "PROVIDER_UNAVAILABLE":
    case "VERIFICATION_STORE_UNAVAILABLE":
      return 503;
  }
}

function accountFailure(code: AccountErrorCode): { status: number; code: string } {
  if (code === "ACCOUNT_SUSPENDED" || code === "FORBIDDEN") return { status: 403, code };
  if (code === "ACCOUNT_STORE_UNAVAILABLE") return { status: 503, code };
  return { status: 401, code: "UNAUTHENTICATED" };
}

export interface VerificationRouteDeps {
  readonly accounts: AccountService;
  readonly verification: VerificationService;
  readonly send: (response: ServerResponse, status: number, body: unknown) => void;
  readonly body: (request: IncomingMessage) => Promise<unknown | null>;
}

const CASE = /^\/v1\/verification\/cases\/([^/]+)(?:\/(submit|withdraw|respond))?$/;
const ADMIN_CASE = /^\/v1\/admin\/verification\/cases\/([^/]+)(?:\/(assign|request-information|decide|revoke|collect-provider-result))?$/;
const ERASE = /^\/v1\/admin\/verification\/subjects\/([^/]+)\/erase$/;

/** يعيدُ `true` إن عالجَ الطلب. المساراتُ خارجَ البادئتينِ لا تُمَسّ. */
export async function handleVerificationRoute(
  deps: VerificationRouteDeps,
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  url: URL,
): Promise<boolean> {
  if (!path.startsWith("/v1/verification/") && !path.startsWith("/v1/admin/verification/")) return false;
  const { send, verification } = deps;
  const principalResult = await deps.accounts.principal(bearerToken(request.headers.authorization));
  if (!principalResult.ok) {
    const failure = accountFailure(principalResult.error);
    send(response, failure.status, { code: failure.code });
    return true;
  }
  const p: Principal = { account_id: principalResult.value.account_id, role: principalResult.value.role };
  const reply = <T>(result: { ok: true; value: T } | { ok: false; error: VerificationErrorCode }, status = 200, wrap?: (v: T) => unknown): void => {
    if (!result.ok) send(response, verificationStatusOf(result.error), { code: result.error });
    else send(response, status, wrap ? wrap(result.value) : result.value);
  };
  const method = request.method;

  // ── المستخدم ──
  if (path === "/v1/verification/cases" && method === "POST") {
    reply(await verification.open(p, await deps.body(request)), 201);
    return true;
  }
  if (path === "/v1/verification/cases" && method === "GET") {
    reply(await verification.mine(p));
    return true;
  }
  if (path === "/v1/verification/level" && method === "GET") {
    reply(await verification.level(p.account_id));
    return true;
  }
  const own = CASE.exec(path);
  if (own !== null) {
    const id = own[1]!;
    const action = own[2];
    if (action === undefined && method === "GET") reply(await verification.readOwn(p, id));
    else if (action === "submit" && method === "POST") reply(await verification.submit(p, id, (await deps.body(request)) ?? {}));
    else if (action === "withdraw" && method === "POST") reply(await verification.withdraw(p, id));
    else if (action === "respond" && method === "POST") reply(await verification.respond(p, id, await deps.body(request)));
    else send(response, 404, { code: "not_found" });
    return true;
  }

  // ── المراجعةُ والإدارة ──
  if (path === "/v1/admin/verification/cases" && method === "GET") {
    reply(
      await verification.queue(p, {
        status: url.searchParams.get("status"),
        kind: url.searchParams.get("kind"),
        limit: url.searchParams.get("limit"),
      }),
      200,
      (cases) => ({ cases }),
    );
    return true;
  }
  const staff = ADMIN_CASE.exec(path);
  if (staff !== null) {
    const id = staff[1]!;
    const action = staff[2];
    if (action === undefined && method === "GET") reply(await verification.readForStaff(p, id, url.searchParams.get("purpose")));
    else if (action === "assign" && method === "POST") reply(await verification.assign(p, id, (await deps.body(request)) ?? {}));
    else if (action === "request-information" && method === "POST") reply(await verification.requestInformation(p, id, await deps.body(request)));
    else if (action === "decide" && method === "POST") reply(await verification.decide(p, id, await deps.body(request)));
    else if (action === "revoke" && method === "POST") reply(await verification.revoke(p, id, await deps.body(request)));
    else if (action === "collect-provider-result" && method === "POST") {
      reply(await verification.collectProviderResult(p, id), 200, (v) => (v === "pending" ? { status: "awaiting_provider", outcome: "pending" } : v));
    } else send(response, 404, { code: "not_found" });
    return true;
  }
  if (path === "/v1/admin/verification/reports" && method === "GET") {
    reply(await verification.report(p));
    return true;
  }
  if (path === "/v1/admin/verification/decisions" && method === "GET") {
    reply(await verification.decisionLog(p, url.searchParams.get("case_id")), 200, (entries) => ({ entries }));
    return true;
  }
  if (path === "/v1/admin/verification/decisions/verify" && method === "GET") {
    reply(await verification.verifyDecisionChain(p));
    return true;
  }
  if (path === "/v1/admin/verification/access-log" && method === "GET") {
    reply(
      await verification.accessLog(p, { case_id: url.searchParams.get("case_id"), subject: url.searchParams.get("subject") }),
      200,
      (entries) => ({ entries }),
    );
    return true;
  }
  if (path === "/v1/admin/verification/retention/run" && method === "POST") {
    reply(await verification.maintenance(p));
    return true;
  }
  const erase = ERASE.exec(path);
  if (erase !== null && method === "POST") {
    reply(await verification.erase(p, erase[1]!, await deps.body(request)));
    return true;
  }
  send(response, 404, { code: "not_found" });
  return true;
}
