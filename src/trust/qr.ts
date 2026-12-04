/**
 * الغرض: توقيعُ رمزِ QR لمعرّفِ وصلةَ والتحقّقُ منه — HMAC-SHA256 بمقارنةٍ ثابتةِ الزمن.
 * الحالة: منفَّذ — منقولٌ عن `WR-60` (ADR 0322) إلى هذه النسخةِ المستقلّة.
 * ينتمي إلى: trust
 *
 * التحقّقُ هنا يثبتُ **الصيغةَ والتوقيعَ وحدَهما**. أمّا كونُ الرمزِ ما زالَ بالإصدارِ
 * الحاليِّ فيُحكَمُ في طبقةِ الثقةِ مقابلَ صفِّ الشخصِ (`qr_token_version`) — التدويرُ
 * يُبطلُ كلَّ رمزٍ سابقٍ بلا تغييرِ المعرّفِ العامّ.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import { parseWaslaQrToken, waslaQrSigningInput, type WaslaQrClaims } from "../domain/qr-token.js";
import { isCanonicalWaslaCode } from "../domain/wasla-code.js";
import type { WaslaQrSigner } from "./ports.js";

export function createHmacQrSigner(secret: string): WaslaQrSigner {
  if (secret.length < 32) throw new Error("createHmacQrSigner: secret is too short");

  const sign = (input: string): string =>
    createHmac("sha256", secret).update(input, "utf8").digest("base64url");

  return {
    sign(claims: WaslaQrClaims): string {
      if (!isCanonicalWaslaCode(claims.waslaCode)) throw new Error("bad wasla code");
      if (!Number.isInteger(claims.version) || claims.version < 1) throw new Error("bad version");
      const input = waslaQrSigningInput(claims);
      return `${input}.${sign(input)}`;
    },
    verifySignature(token: string): WaslaQrClaims | null {
      const parsed = parseWaslaQrToken(token);
      if (!parsed.ok) return null;
      const expected = Buffer.from(sign(parsed.value.signingInput), "utf8");
      const given = Buffer.from(parsed.value.signature, "utf8");
      if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
      return { waslaCode: parsed.value.waslaCode, version: parsed.value.version };
    },
  };
}
