/**
 * الغرض: واجهةُ الثقةِ عبرَ HTTP — خمسةُ مساراتٍ لا غير، كلُّها تمرُّ بالطبقةِ نفسِها
 *   (`readNetworkPerson` و`readNetworkOverview` و`readNetworkCircle` و`runNetworkCommand`).
 * الحالة: منفَّذ — النسخةُ المستقلّة الأولى. المصادقةُ المؤقّتةُ رأسٌ `x-identity-id`،
 *   وتُستبدَلُ بـجلسةِ CORE قبلَ أيِّ نشر.
 * ينتمي إلى: http
 *
 * ## الحدود
 *
 * لا تُقرأُ قاعدةٌ هنا ولا يُبنى JSON يدويًّا: كلُّ شكلٍ يعودُ من طبقةِ الثقة. الخادمُ يحوّلُ
 * رمزَ الخطأِ إلى حالةٍ فقط، ولا يضيفُ حقلًا ولا يحذفُ حقلًا — كي لا يختلفَ مسارٌ عن مسار.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  NETWORK_NOT_FOUND,
  isCircleId,
  parseNetworkCommand,
  readNetworkCircle,
  readNetworkOverview,
  readNetworkPerson,
  runNetworkCommand,
  type TrustNetworkDeps,
  type TrustNetworkPublicErrorCode,
} from "../trust/contracts.js";
import { parseResolveBody } from "../trust/resolve.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BODY_LIMIT = 8 * 1024;

export interface TrustAppOptions {
  readonly deps: TrustNetworkDeps;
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
    const viewer = request.headers["x-identity-id"];

    if (path === "/health") {
      send(response, 200, { ok: true });
      return;
    }
    if (typeof viewer !== "string" || !UUID.test(viewer)) {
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
