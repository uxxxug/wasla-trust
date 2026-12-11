/**
 * الغرض: نقطةُ استلامِ أحداثِ Core عبرَ HTTP (`POST /v1/events/core`) — التوقيعُ أوّلاً على البايتاتِ
 *   الخام، ثمّ العقد (`core.identity.verified` v1)، ثمّ المخزن. لا مصادقةَ بحامل: الأصلُ يثبتُ بـHMAC سرِّ الاشتراكِ وحدَه.
 * الحالة: منفَّذ (TR-7). جدولُ الأجوبةِ وسببُ كلٍّ منها في رأسِ `core-identity.ts` وفي `docs/EVENTS.md`.
 *   الجوابُ رمزٌ فقط: لا يُعادُ جسمُ الحدثِ ولا السرُّ ولا سببُ عطلِ المخزن.
 * ينتمي إلى: events
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import {
  EVENT_ID_HEADER,
  MIN_SECRET_LENGTH,
  SIGNATURE_HEADER,
  parseCoreIdentityEvent,
  verifySignature,
  type IdentityVerificationSink,
} from "./core-identity.js";

export const CORE_EVENTS_PATH = "/v1/events/core";
/** ظرفُ v1 أقلُّ من كيلوبايت؛ 64 KiB سقفٌ يمنعُ استهلاكَ الذاكرةِ قبلَ التحقّقِ من التوقيع. */
export const EVENT_BODY_LIMIT = 64 * 1024;

export interface CoreEventReceiverOptions {
  /** سرُّ الاشتراكِ في Core؛ أكثرُ من واحدٍ أثناءَ التدوير فقط. كلٌّ منها ≥ 32 حرفاً. */
  readonly secrets: readonly string[];
  readonly sink: IdentityVerificationSink;
}

export class CoreEventSecretRefused extends Error {
  constructor() {
    super(`core event signing secret must be at least ${MIN_SECRET_LENGTH} characters`);
    this.name = "CoreEventSecretRefused";
  }
}

function reply(response: ServerResponse, status: number, body: Record<string, string>): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload).toString(),
    "cache-control": "no-store",
  });
  response.end(payload);
}

async function rawBody(request: IncomingMessage): Promise<Buffer | null> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > EVENT_BODY_LIMIT) return null;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

export function createCoreEventReceiver(
  options: CoreEventReceiverOptions,
): (request: IncomingMessage, response: ServerResponse) => Promise<void> {
  if (options.secrets.length === 0 || options.secrets.some((s) => s.length < MIN_SECRET_LENGTH)) {
    throw new CoreEventSecretRefused();
  }
  const secrets = [...options.secrets];
  return async (request, response) => {
    const body = await rawBody(request);
    if (body === null) {
      reply(response, 413, { code: "payload_too_large" });
      return;
    }
    if (!verifySignature(secrets, body, request.headers[SIGNATURE_HEADER])) {
      reply(response, 401, { code: "invalid_signature" });
      return;
    }
    const parsed = parseCoreIdentityEvent(body, request.headers[EVENT_ID_HEADER]);
    if (!parsed.ok) {
      reply(response, parsed.error.status, { code: parsed.error.code });
      return;
    }
    const applied = await options.sink.applyIdentityVerified(parsed.value);
    if (!applied.ok) {
      if (applied.error === "conflict") reply(response, 409, { code: "event_id_conflict" });
      else reply(response, 503, { code: "store_unavailable" });
      return;
    }
    reply(response, 200, { outcome: applied.value });
  };
}
