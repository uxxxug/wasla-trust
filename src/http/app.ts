/**
 * الغرض: واجهةُ الثقةِ عبرَ HTTP — كلُّ المساراتِ تمرُّ بالطبقةِ نفسِها (`readNetworkPerson`
 *   و`readNetworkOverview` و`readNetworkCircle` و`runNetworkCommand` و`readMyCard`).
 *   `GET /v1/me/card/qr.svg` الاستثناءُ الوحيدُ من JSON: صورةٌ تُبنى من الرمزِ الذي تعيدُه الطبقة.
 * الحالة: منفَّذ. المصادقةُ منفذٌ يُحقَنُ (`src/http/auth.ts`)؛ الإنتاجُ يتحقّقُ من جلسةِ Core (TR-6)
 *   وانقطاعُ Core يُردُّ `503` لا تمريراً، والتطويريُّ (`TRUST_DEV_AUTH=1`) محظورٌ في الإنتاج. ومسارُ التسجيلِ التطويريِّ
 *   `POST /v1/dev/enrollments` لا يُركَّبُ إلّا إن حُقِنَ `devEnrollment`.
 * ينتمي إلى: http
 *
 * ## الحدود
 *
 * لا تُقرأُ قاعدةٌ هنا ولا يُبنى JSON يدويًّا: كلُّ شكلٍ يعودُ من طبقةِ الثقة. الخادمُ يحوّلُ
 * رمزَ الخطأِ إلى حالةٍ فقط، ولا يضيفُ حقلًا ولا يحذفُ حقلًا — كي لا يختلفَ مسارٌ عن مسار.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import QRCode from "qrcode";
import {
  NETWORK_NOT_FOUND,
  isCircleId,
  parseNetworkCommand,
  readNetworkCircle,
  readNetworkOverview,
  readNetworkPerson,
  readMyCard,
  exportMyData,
  runNetworkCommand,
  type TrustNetworkDeps,
  type TrustNetworkPublicErrorCode,
} from "../trust/contracts.js";
import { parseResolveBody } from "../trust/resolve.js";
import { parseEnrollmentBody, type DevEnrollment } from "../trust/enrollment.js";
import { bearerToken, type AccountErrorCode, type AccountService } from "../trust/accounts.js";
import type { VerificationService } from "../verification/service.js";
import type { ContactService } from "../verification/contact.js";
import type { CoreLinkService } from "../verification/core-links.js";
import type { CoreErasureService } from "../verification/core-erasure.js";
import { handleVerificationRoute } from "./verification-routes.js";
import { handleAdminOpsRoute } from "./admin-ops-routes.js";
import { DEFAULT_STALE_AFTER_MS, type OutboxOpsStore } from "../events/outbox-ops.js";
import { AuthUnavailable, type Authenticator } from "./auth.js";
import { CORE_EVENTS_PATH } from "../events/receiver.js";
const BODY_LIMIT = 8 * 1024;

/** أسماءٌ ثلاثٌ فقط: لا يُشتَقُّ مسارٌ من الطلبِ فلا هروبَ من المجلّد. */
const DEV_WEB_FILES: Readonly<Record<string, { readonly file: string; readonly type: string }>> = {
  "/": { file: "index.html", type: "text/html; charset=utf-8" },
  "/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
  "/app.css": { file: "app.css", type: "text/css; charset=utf-8" },
};

/**
 * صفحةُ الحسابِ الأصيل (`TRUST_AUTH_MODE=native`): تُصادِقُ بـ`Bearer` من `/v1/auth/*`، ولا ترسلُ
 * `x-identity-id` ولا تملكُ أدواتِ التسجيلِ التطويريّ. الأسماءُ ثابتةٌ كذلك؛ `app.css` مشترَك.
 */
const ACCOUNT_WEB_FILES: Readonly<Record<string, { readonly file: string; readonly type: string }>> = {
  "/": { file: "account/index.html", type: "text/html; charset=utf-8" },
  "/account.js": { file: "account/account.js", type: "text/javascript; charset=utf-8" },
  "/app.css": { file: "app.css", type: "text/css; charset=utf-8" },
};

export type WebVariant = "dev" | "account";

function webFiles(variant: WebVariant | undefined): Readonly<Record<string, { readonly file: string; readonly type: string }>> {
  return variant === "account" ? ACCOUNT_WEB_FILES : DEV_WEB_FILES;
}

const WEB_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

async function sendWeb(dir: string, variant: WebVariant | undefined, path: string, response: ServerResponse): Promise<void> {
  const entry = webFiles(variant)[path];
  if (entry === undefined) {
    send(response, 404, { code: "not_found" });
    return;
  }
  let content: Buffer;
  try {
    content = await readFile(join(dir, entry.file));
  } catch {
    send(response, 404, { code: "not_found" });
    return;
  }
  response.writeHead(200, {
    "content-type": entry.type,
    "content-length": content.byteLength.toString(),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "content-security-policy": WEB_CSP,
  });
  response.end(content);
}

export interface TrustAppOptions {
  readonly deps: TrustNetworkDeps;
  /** مَن السائل؟ إلزاميٌّ: لا قيمةَ افتراضيّةَ تصدّقُ رأساً بلا قرارٍ صريح. */
  readonly authenticate: Authenticator;
  /** للتطويرِ وحدَه؛ غيابُه يجعلُ `POST /v1/dev/enrollments` يعودُ `404` كأيِّ مسارٍ مجهول. */
  readonly devEnrollment?: DevEnrollment;
  /** صفحةُ التطويرِ الدنيا (TR-4): تُخدَمُ من هذا المجلّدِ بأسماءٍ ثلاثةٍ ثابتةٍ، فلا مسارَ يُبنى من الطلب. */
  /** `variant` يختارُ الصفحة: `dev` (الافتراضيّ، صفحةُ التطوير) أو `account` (صفحةُ الحسابِ الأصيل). */
  readonly web?: { readonly dir: string; readonly variant?: WebVariant };
  readonly languageOf?: (request: IncomingMessage) => string;
  /**
   * TR-7: مستلمُ أحداثِ Core (`createCoreEventReceiver`) على `POST /v1/events/core`. مصادقتُه HMAC سرِّ
   * الاشتراكِ لا رمزُ حامل، فيُركَّبُ قبلَ منفذِ المصادقة. غيابُه يجعلُ المسارَ مجهولاً كأيِّ مسار.
   */
  readonly coreEvents?: Handler;
  /** TR-8: الحساباتُ الأصيلةُ — مساراتُ `/v1/auth/*`. غيابُها يجعلُها مساراتٍ مجهولةً كأيِّ مسار. */
  readonly accounts?: AccountService;
  /**
   * TR-9: نظامُ التحقّق — مساراتُ `/v1/verification/*` و`/v1/admin/verification/*` بمصادقةِ الحسابِ
   * الأصيل. يحتاجُ `accounts`؛ غيابُ أحدِهما يجعلُ المساراتِ مجهولةً كأيِّ مسار.
   */
  readonly verification?: VerificationService;
  /** TR-10: توثيقُ قنواتِ الاتّصالِ برمز (`/v1/verification/contact/*`). */
  readonly contact?: ContactService;
  /** TR-10: ربطُ Core وعرضُ قضيّةِ المراجعة (`/v1/verification/core-link`). */
  readonly coreLinks?: CoreLinkService;
  /** Trust's party in Core's account-link erasure (Core #153). */
  readonly coreErasure?: CoreErasureService;
  /**
   * حالةُ صندوقِ الصادرِ لمدير (`GET /v1/admin/outbox/status`، EVENTS §3.3). يحتاجُ `accounts`؛ غيابُ
   * `accounts` يجعلُ المسارَ مجهولاً، وغيابُ هذا وحدَه ⇒ `503 OUTBOX_UNAVAILABLE`.
   */
  readonly outbox?: OutboxOpsStore;
  /** عتبةُ «أقدمُ منتظِرٍ» للحكمِ `degraded` (افتراضيّاً 15 دقيقة، `TRUST_OUTBOX_STALE_AFTER_MS`). */
  readonly outboxStaleAfterMs?: number;
  /**
   * يصدّقُ آخرَ عنوانٍ في `x-forwarded-for` لحدِّ العميل — فقط خلفَ وكيلٍ عكسيٍّ يكتبُه بنفسِه
   * (`TRUST_TRUSTED_PROXY=1`). الافتراضيُّ: عنوانُ المقبس.
   */
  readonly trustProxy?: boolean;
}

type Handler = (request: IncomingMessage, response: ServerResponse) => Promise<void>;

function send(response: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload).toString(),
    "cache-control": "no-store",
  });
  response.end(payload);
}

function statusOf(code: TrustNetworkPublicErrorCode): number {
  if (code === "NOT_FOUND") return 404;
  if (code === "CIRCLE_NOT_FOUND") return 404;
  if (code === "NETWORK_STORE_NOT_AVAILABLE" || code === "WASLA_QR_UNAVAILABLE") return 503;
  if (code === "INVALID" || code === "SELF") return 400;
  return 409;
}

/** TR-8: حالةُ HTTP لرمزِ خطأِ حسابٍ أصيل. قائمةٌ مغلقةٌ كي لا يتسرّبَ رمزٌ مجهولٌ كنجاح. */
function accountStatusOf(code: AccountErrorCode): number {
  switch (code) {
    case "INVALID_REQUEST":
    case "INVALID_EMAIL":
    case "WEAK_PASSWORD":
    case "RECOVERY_TOKEN_INVALID":
    case "CURRENT_PASSWORD_INVALID":
      return 400;
    case "EMAIL_TAKEN":
      return 409;
    case "INVALID_CREDENTIALS":
    case "UNAUTHENTICATED":
      return 401;
    case "ACCOUNT_SUSPENDED":
    case "FORBIDDEN":
      return 403;
    case "RATE_LIMITED":
      return 429;
    case "NOT_FOUND":
      return 404;
    case "ACCOUNT_STORE_UNAVAILABLE":
      return 503;
  }
}

/**
 * عنوانُ العميلِ لحدِّ المحاولات. لا يُصدَّقُ `x-forwarded-for` إلّا حينَ يُعلَنُ وكيلٌ موثوقٌ صراحةً
 * (`trustProxy`)، وإلّا فعنوانُ المقبس: رأسٌ يحدّدُه العميلُ لا يُفلِتُه من الحدّ.
 */
function clientOf(request: IncomingMessage, trustProxy: boolean): string | null {
  if (trustProxy) {
    const forwarded = request.headers["x-forwarded-for"];
    if (typeof forwarded === "string") {
      const last = forwarded.split(",").map((part) => part.trim()).filter((part) => part.length > 0).pop();
      if (last !== undefined) return last;
    }
  }
  return request.socket?.remoteAddress ?? null;
}

async function body(request: IncomingMessage): Promise<unknown | null> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > BODY_LIMIT) return null;
    chunks.push(chunk as Buffer);
  }
  if (size === 0) return null;
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return null;
  }
}

export function createTrustHandler(options: TrustAppOptions): Handler {
  const trustProxy = options.trustProxy === true;
  const languageOf =
    options.languageOf ?? ((request: IncomingMessage) => (request.headers["x-language"] === "en" ? "en" : "ar"));

  return async (request, response) => {
    const url = new URL(request.url ?? "/", "http://trust.local");
    const path = url.pathname;

    if (path === "/health") {
      send(response, 200, { ok: true });
      return;
    }
    if (options.web !== undefined && request.method === "GET" && webFiles(options.web.variant)[path] !== undefined) {
      await sendWeb(options.web.dir, options.web.variant, path, response);
      return;
    }
    if (path === "/v1/dev/enrollments" && request.method === "POST" && options.devEnrollment) {
      const input = parseEnrollmentBody(await body(request));
      if (input === null) {
        send(response, 400, { code: "invalid_request" });
        return;
      }
      const enrolled = await options.devEnrollment.enroll(input);
      if (!enrolled.ok) {
        send(response, 503, { code: "NETWORK_STORE_NOT_AVAILABLE" });
        return;
      }
      send(response, 201, enrolled.value);
      return;
    }
    if (path === CORE_EVENTS_PATH && request.method === "POST" && options.coreEvents) {
      await options.coreEvents(request, response);
      return;
    }
    // TR-8: الحساباتُ الأصيلةُ — مستقلةٌ عن مصادقةِ Core، ولها مصادقتُها المعتمةُ (`Bearer`).
    if (options.accounts !== undefined && path.startsWith("/v1/auth/")) {
      const accounts = options.accounts;
      const fail = (code: AccountErrorCode): void => {
        send(response, accountStatusOf(code), { code });
      };
      const token = bearerToken(request.headers.authorization);
      const context = { client: clientOf(request, trustProxy) };
      if (path === "/v1/auth/register" && request.method === "POST") {
        const result = await accounts.register(await body(request), context);
        if (!result.ok) return fail(result.error);
        send(response, 201, result.value);
        return;
      }
      if (path === "/v1/auth/login" && request.method === "POST") {
        const result = await accounts.login(await body(request), context);
        if (!result.ok) return fail(result.error);
        send(response, 200, result.value);
        return;
      }
      if (path === "/v1/auth/session" && request.method === "GET") {
        const result = await accounts.session(token);
        if (!result.ok) return fail(result.error);
        send(response, 200, result.value);
        return;
      }
      if (path === "/v1/auth/logout" && request.method === "POST") {
        const result = await accounts.logout(token);
        if (!result.ok) return fail(result.error);
        response.writeHead(204, { "cache-control": "no-store" });
        response.end();
        return;
      }
      if (path === "/v1/auth/recover/request" && request.method === "POST") {
        const result = await accounts.requestRecovery(await body(request));
        if (!result.ok) return fail(result.error);
        send(response, 202, { status: "accepted" });
        return;
      }
      if (path === "/v1/auth/recover/confirm" && request.method === "POST") {
        const result = await accounts.confirmRecovery(await body(request));
        if (!result.ok) return fail(result.error);
        send(response, 200, { ok: true });
        return;
      }
      if (path.startsWith("/v1/auth/accounts/") && request.method === "PATCH") {
        const accountId = path.slice("/v1/auth/accounts/".length);
        const result = await accounts.updateAccount(token, accountId, await body(request));
        if (!result.ok) return fail(result.error);
        send(response, 200, result.value);
        return;
      }
      if (path === "/v1/auth/password" && request.method === "POST") {
        const result = await accounts.changePassword(token, await body(request));
        if (!result.ok) return fail(result.error);
        send(response, 200, { ok: true });
        return;
      }
      if (path === "/v1/auth/sessions" && request.method === "GET") {
        const result = await accounts.sessions(token);
        if (!result.ok) return fail(result.error);
        send(response, 200, { sessions: result.value });
        return;
      }
      if (path === "/v1/auth/sessions/revoke-others" && request.method === "POST") {
        const result = await accounts.revokeOtherSessions(token);
        if (!result.ok) return fail(result.error);
        send(response, 200, result.value);
        return;
      }
      const sessionRevoke = /^\/v1\/auth\/sessions\/([^/]+)\/revoke$/.exec(path);
      if (sessionRevoke !== null && request.method === "POST") {
        const result = await accounts.revokeSession(token, sessionRevoke[1]!);
        if (!result.ok) return fail(result.error);
        response.writeHead(204, { "cache-control": "no-store" });
        response.end();
        return;
      }
      if (path === "/v1/auth/accounts" && request.method === "GET") {
        const result = await accounts.listAccounts(token, {
          limit: url.searchParams.get("limit"),
          after: url.searchParams.get("after"),
        });
        if (!result.ok) return fail(result.error);
        send(response, 200, result.value);
        return;
      }
      if (path === "/v1/auth/audit" && request.method === "GET") {
        const result = await accounts.auditLog(token, url.searchParams.get("account_id"), {
          limit: url.searchParams.get("limit"),
          after: url.searchParams.get("after"),
        });
        if (!result.ok) return fail(result.error);
        send(response, 200, result.value);
        return;
      }
      send(response, 404, { code: "not_found" });
      return;
    }
    if (options.accounts !== undefined) {
      const handled = await handleAdminOpsRoute(
        {
          accounts: options.accounts,
          ...(options.outbox ? { outbox: options.outbox } : {}),
          staleAfterMs: options.outboxStaleAfterMs ?? DEFAULT_STALE_AFTER_MS,
          send,
        },
        request,
        response,
        path,
      );
      if (handled) return;
    }
    if (options.accounts !== undefined && options.verification !== undefined) {
      const handled = await handleVerificationRoute(
        {
          accounts: options.accounts,
          verification: options.verification,
          ...(options.contact ? { contact: options.contact } : {}),
          ...(options.coreLinks ? { coreLinks: options.coreLinks } : {}),
          ...(options.coreErasure ? { coreErasure: options.coreErasure } : {}),
          send,
          body,
          client: (r) => clientOf(r, trustProxy),
        },
        request,
        response,
        path,
        url,
      );
      if (handled) return;
    }
    let viewer: string | null;
    try {
      viewer = await options.authenticate(request);
    } catch (error) {
      // Fail-Closed (TR-6): Core could not be asked, so nobody is let in. 503, never a pass-through.
      if (error instanceof AuthUnavailable) {
        send(response, 503, { code: "auth_unavailable" });
        return;
      }
      throw error;
    }
    if (viewer === null) {
      send(response, 401, { code: "unauthenticated" });
      return;
    }

    if (path === "/v1/network/people" && request.method === "POST") {
      const raw = await body(request);
      const input = parseResolveBody(raw);
      if (input === null) {
        send(response, 400, { code: "invalid_request" });
        return;
      }
      const result = await readNetworkPerson(
        options.deps,
        { userId: viewer, languageCode: languageOf(request) },
        input,
      );
      if (!result.ok) {
        send(response, statusOf(result.error), { code: result.error });
        return;
      }
      send(response, 200, result.value);
      return;
    }

    if (path === "/v1/network/overview" && request.method === "GET") {
      const result = await readNetworkOverview(options.deps, viewer);
      if (!result.ok) {
        send(response, statusOf(result.error), { code: result.error });
        return;
      }
      send(response, 200, result.value);
      return;
    }

    if (path.startsWith("/v1/network/circles/") && request.method === "GET") {
      const circleId = path.slice("/v1/network/circles/".length);
      if (!isCircleId(circleId)) {
        send(response, 404, { code: "CIRCLE_NOT_FOUND" });
        return;
      }
      const result = await readNetworkCircle(options.deps, viewer, circleId);
      if (!result.ok) {
        send(response, statusOf(result.error), { code: result.error });
        return;
      }
      send(response, 200, result.value);
      return;
    }

    if ((path === "/v1/me/card" || path === "/v1/me/card/qr.svg") && request.method === "GET") {
      const result = await readMyCard(options.deps, viewer);
      if (!result.ok) {
        send(response, statusOf(result.error), { code: result.error });
        return;
      }
      if (path === "/v1/me/card") {
        send(response, 200, result.value);
        return;
      }
      if (result.value.qr === null) {
        send(response, 503, { code: "WASLA_QR_UNAVAILABLE" });
        return;
      }
      const svg = await QRCode.toString(result.value.qr.token, {
        type: "svg",
        errorCorrectionLevel: "M",
        margin: 2,
      });
      response.writeHead(200, {
        "content-type": "image/svg+xml; charset=utf-8",
        "content-length": Buffer.byteLength(svg).toString(),
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'",
      });
      response.end(svg);
      return;
    }

    if (path === "/v1/me/export" && request.method === "GET") {
      // TR-5: data-access export. Content-Disposition makes the browser save it
      // instead of rendering; the body is the same JSON every other route uses.
      const result = await exportMyData(options.deps, viewer, new Date().toISOString());
      if (!result.ok) {
        send(response, statusOf(result.error), { code: result.error });
        return;
      }
      let exported: unknown = result.value;
      // TR-9: قضايا التحقّقِ بياناتُ صاحبِها، فتدخلُ التصدير (كلُّ جدولٍ جديدٍ يُضافُ — DATA_INVENTORY §٣).
      // المشاهدُ في الوضعِ الأصيلِ معرّفُ الحساب؛ في وضعِ Core الإرثيِّ لا قضايا له فتكونُ القائمةُ فارغة.
      if (options.verification !== undefined) {
        const mine = await options.verification.mine({ account_id: viewer, role: "member" });
        if (!mine.ok) {
          send(response, 503, { code: mine.error });
          return;
        }
        exported = {
          ...result.value,
          verification: { cases: mine.value.cases, level: mine.value.level },
          includes: [...result.value.includes, "verification_cases"],
        };
      }
      // TR-10: قنواتُ الاتّصالِ الموثَّقةُ (بوجهتِها) وحالةُ الربطِ في Core بياناتُ صاحبِها كذلك.
      if (options.contact !== undefined) {
        const channels = await options.contact.exportChannels(viewer);
        if (!channels.ok) {
          send(response, 503, { code: channels.error.code });
          return;
        }
        const base = exported as { includes: string[] };
        exported = { ...base, contact_channels: channels.value, includes: [...base.includes, "contact_channels"] };
      }
      if (options.coreLinks !== undefined) {
        const link = await options.coreLinks.status(viewer);
        if (!link.ok) {
          send(response, 503, { code: link.error });
          return;
        }
        const base = exported as { includes: string[] };
        exported = { ...base, core_link: link.value, includes: [...base.includes, "core_link"] };
      }
      const payload = JSON.stringify(exported);
      response.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "content-length": Buffer.byteLength(payload).toString(),
        "cache-control": "no-store",
        "content-disposition": 'attachment; filename="wasla-trust-export.json"',
        "x-content-type-options": "nosniff",
      });
      response.end(payload);
      return;
    }

    if (path === "/v1/network/commands" && request.method === "POST") {
      const parsed = parseNetworkCommand(await body(request));
      if (parsed === null) {
        send(response, 400, { code: "invalid_request" });
        return;
      }
      if (parsed === "NOT_FOUND") {
        send(response, 200, NETWORK_NOT_FOUND);
        return;
      }
      const result = await runNetworkCommand(options.deps, viewer, parsed);
      if (!result.ok) {
        send(response, statusOf(result.error), { code: result.error });
        return;
      }
      send(response, 200, result.value);
      return;
    }

    send(response, 404, { code: "not_found" });
  };
}

export function createTrustServer(options: TrustAppOptions): Server {
  const handler = createTrustHandler(options);
  return createServer((request, response) => {
    handler(request, response).catch(() => {
      if (!response.headersSent) send(response, 500, { code: "internal_error" });
      else response.end();
    });
  });
}
