/**
 * الغرض: رموزُ الجلسةِ والاستعادةِ المعتمةُ وتجزئتُها — 256 بتٍ عشوائيّة، ولا يُحفَظُ إلّا sha256.
 * الحالة: منفَّذ (TR-8). الرمزُ يُسلَّمُ للعميلِ مرّةً واحدةً في الجواب، والقاعدةُ ترى تجزئتَه وحدَها.
 * ينتمي إلى: auth
 *
 * الرمزُ 32 بايتاً من `randomBytes` بترميز base64url (43 محرفاً بلا حشوٍ)، ففضاؤه 2^256 ولا
 * يُخمَّن. `hashToken` هي الحدُّ الوحيدُ بينَ ما يُسلَّمُ وما يُخزَّن؛ فلا تُسجَّلُ قيمةُ الرمزِ نفسُها.
 */

import { createHash, randomBytes, randomUUID } from "node:crypto";

export const SESSION_TOKEN_BYTES = 32;

/** رمزٌ معتمٌ جديدٌ للعميل. لا يُخزَّنُ كما هو في أيِّ مكان. */
export function newOpaqueToken(): string {
  return randomBytes(SESSION_TOKEN_BYTES).toString("base64url");
}

/** sha256 ست عشريّةٌ (64 محرفاً) لرمزٍ أو مفتاحِ حدِّ محاولات. */
export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function newAccountId(): string {
  return randomUUID();
}

/** الرمزُ كما يصلُ في `Authorization: Bearer <token>`؛ `null` لأيِّ شكلٍ آخر. */
export function bearerToken(header: string | string[] | undefined): string | null {
  if (typeof header !== "string") return null;
  const match = /^Bearer ([A-Za-z0-9_-]{20,512})$/.exec(header);
  return match?.[1] ?? null;
}
