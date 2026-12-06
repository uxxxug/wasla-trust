/**
 * الغرض: واجهةُ الثقةِ عبرَ HTTP — كلُّ المساراتِ تمرُّ بالطبقةِ نفسِها (`readNetworkPerson`
 *   و`readNetworkOverview` و`readNetworkCircle` و`runNetworkCommand` و`readMyCard`).
 *   `GET /v1/me/card/qr.svg` الاستثناءُ الوحيدُ من JSON: صورةٌ تُبنى من الرمزِ الذي تعيدُه الطبقة.
 * الحالة: منفَّذ. المصادقةُ منفذٌ يُحقَنُ (`src/http/auth.ts`)؛ التنفيذُ الوحيدُ اليومَ تطويريٌّ
 *   (`TRUST_DEV_AUTH=1`)، وتحقّقُ جلسةِ Core هو TR-6. ومسارُ التسجيلِ التطويريِّ
 *   `POST /v1/dev/enrollments` لا يُركَّبُ إلّا إن حُقِنَ `devEnrollment`.
 * ينتمي إلى: http
 *
 * ## الحدود
 *
 * لا تُقرأُ قاعدةٌ هنا ولا يُبنى JSON يدويًّا: كلُّ شكلٍ يعودُ من طبقةِ الثقة. الخادمُ يحوّلُ
 * رمزَ الخطأِ إلى حالةٍ فقط، ولا يضيفُ حقلًا ولا يحذفُ حقلًا — كي لا يختلفَ مسارٌ عن مسار.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import QRCode from "qrcode";
import {
  NETWORK_NOT_FOUND,
  isCircleId,
  parseNetworkCommand,
  readNetworkCircle,
  readNetworkOverview,
  readNetworkPerson,
  readMyCard,
  runNetworkCommand,
  type TrustNetworkDeps,
  type TrustNetworkPublicErrorCode,
} from "../trust/contracts.js";
import { parseResolveBody } from "../trust/resolve.js";
import { parseEnrollmentBody, type DevEnrollment } from "../trust/enrollment.js";
import type { Authenticator } from "./auth.js";
const BODY_LIMIT = 8 * 1024;

export interface TrustAppOptions {
  readonly deps: TrustNetworkDeps;
  /** مَن السائل؟ إلزاميٌّ: لا قيمةَ افتراضيّةَ تصدّقُ رأساً بلا قرارٍ صريح. */
  readonly authenticate: Authenticator;
  /** للتطويرِ وحدَه؛ غيابُه يجعلُ `POST /v1/dev/enrollments` يعودُ `404` كأيِّ مسارٍ مجهول. */
  readonly devEnrollment?: DevEnrollment;
  readonly languageOf?: (request: IncomingMessage) => string;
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
  const languageOf =
    options.languageOf ?? ((request: IncomingMessage) => (request.headers["x-language"] === "en" ? "en" : "ar"));

  return async (request, response) => {
    const url = new URL(request.url ?? "/", "http://trust.local");
    const path = url.pathname;

    if (path === "/health") {
      send(response, 200, { ok: true });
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
    const viewer = options.authenticate(request);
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
