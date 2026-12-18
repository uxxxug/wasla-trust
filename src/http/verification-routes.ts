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
import type { ContactErrorCode, ContactFailure, ContactService } from "../verification/contact.js";
import type { CoreLinkErrorCode, CoreLinkService } from "../verification/core-links.js";
import type { CoreErasureService, CoreErasureView } from "../verification/core-erasure.js";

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

export function contactStatusOf(code: ContactErrorCode): number {
  switch (code) {
    case "INVALID_REQUEST":
      return 400;
    case "NOT_FOUND":
      return 404;
    case "OTP_USED":
    case "OTP_LOCKED":
      return 409;
    case "OTP_EXPIRED":
      return 410;
    case "OTP_MISMATCH":
      return 422;
    case "RATE_LIMITED":
      return 429;
    case "SENDER_UNAVAILABLE":
    case "CONTACT_STORE_UNAVAILABLE":
    case "VERIFICATION_UNAVAILABLE":
      return 503;
  }
}

export function coreLinkStatusOf(code: CoreLinkErrorCode): number {
  switch (code) {
    case "INVALID_REQUEST":
      return 400;
    case "CHANNEL_NOT_VERIFIED":
      return 409;
    case "CORE_REFUSED":
    case "CORE_CONTRACT_VIOLATION":
    case "CORE_INVALID_REQUEST":
      return 502;
    case "CORE_LINKS_DISABLED":
    case "CORE_LINK_STORE_UNAVAILABLE":
    case "CORE_UNAVAILABLE":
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
  /** TR-10: توثيقُ القنواتِ برمز. غيابُه ⇒ `503 contact_unavailable`. */
  readonly contact?: ContactService;
  /** TR-10: ربطُ Core وعرضُ قضيّةِ المراجعةِ للقراءة. غيابُه ⇒ `503 CORE_LINKS_DISABLED`. */
  readonly coreLinks?: CoreLinkService;
  /**
   * Trust's party in Core's account-link erasure (Core #153, `POST /v1/account-links/erase`).
   * Absent ⇒ the erase response carries `core_erasure: null` (not requested; NOT complete).
   */
  readonly coreErasure?: CoreErasureService;
  readonly send: (response: ServerResponse, status: number, body: unknown) => void;
  readonly body: (request: IncomingMessage) => Promise<unknown | null>;
  /** مصدرُ الطلبِ لحدِّ المصدرِ في إصدارِ OTP (F-16) — `clientOf` في `app.ts`، أو `null` بلا إشارة. */
  readonly client?: (request: IncomingMessage) => string | null;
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

  // ── قنواتُ الاتّصالِ وربطُ Core (TR-10) ──
  if (path.startsWith("/v1/verification/contact/") || path === "/v1/verification/core-link") {
    const contact = deps.contact;
    const links = deps.coreLinks;
    const replyContact = <T>(result: { ok: true; value: T } | { ok: false; error: ContactFailure }, status = 200, wrap?: (v: T) => unknown): void => {
      if (!result.ok) send(response, contactStatusOf(result.error.code), result.error);
      else send(response, status, wrap ? wrap(result.value) : result.value);
    };
    if (path === "/v1/verification/core-link") {
      if (links === undefined) send(response, 503, { code: "CORE_LINKS_DISABLED" });
      else if (method === "GET" || method === "POST") {
        const result = method === "GET" ? await links.status(p.account_id) : await links.link(p.account_id, await deps.body(request));
        if (!result.ok) send(response, coreLinkStatusOf(result.error), { code: result.error });
        else send(response, 200, result.value);
      } else send(response, 404, { code: "not_found" });
      return true;
    }
    if (contact === undefined) {
      send(response, 503, { code: "contact_unavailable" });
      return true;
    }
    if (path === "/v1/verification/contact/otp" && method === "POST") replyContact(await contact.issue(p.account_id, await deps.body(request), { client: deps.client?.(request) ?? null }), 202);
    else if (path === "/v1/verification/contact/otp/confirm" && method === "POST") replyContact(await contact.confirm(p.account_id, await deps.body(request)));
    else if (path === "/v1/verification/contact/channels" && method === "GET") replyContact(await contact.channels(p.account_id), 200, (channels) => ({ channels }));
    else if (path === "/v1/verification/contact/approve" && method === "POST") replyContact(await contact.approve(p.account_id));
    else send(response, 404, { code: "not_found" });
    return true;
  }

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
    const erased = await verification.erase(p, erase[1]!, await deps.body(request));
    if (!erased.ok || deps.contact === undefined) {
      reply(erased);
      return true;
    }
    // F-13: المحوُ يشملُ قنواتِ الاتّصالِ ورموزَها. إخفاقُه ⇒ 503 ويُعادُ الطلبُ بأمان (المحوُ متكرّر).
    const contact = await deps.contact.erase(erase[1]!);
    if (!contact.ok) {
      send(response, contactStatusOf(contact.error.code), contact.error);
      return true;
    }
    // Trust's local erasure is done; now Core's copy of the basis (account_link.basis_external_id).
    // The ledger row is written before Core is called, so a crash here is retried by
    // `npm run ops:core-erasure-retry`. Only `core_erasure.state === "complete"` means Core is done;
    // `pending`/`retained`/`failed` are reported as they are. A ledger failure ⇒ 503, and the whole
    // request can be repeated safely (every step is idempotent).
    let coreErasure: CoreErasureView | null = null;
    if (deps.coreErasure !== undefined) {
      const core = await deps.coreErasure.request(erase[1]!.toLowerCase());
      if (!core.ok) {
        send(response, 503, { code: core.error.code });
        return true;
      }
      coreErasure = core.value;
    }
    send(response, 200, {
      cases: erased.value.cases,
      contact_channels: contact.value.channels,
      contact_codes: contact.value.codes,
      core_erasure: coreErasure,
    });
    return true;
  }
  send(response, 404, { code: "not_found" });
  return true;
}
