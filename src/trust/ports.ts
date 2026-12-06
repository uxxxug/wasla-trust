/**
 * الغرض: المنافذُ التي تحتاجها طبقةُ الثقة من العالمِ الخارجيّ — ولا شيءَ غيرُها.
 * الحالة: منفَّذ — نسخةٌ مستقلّةٌ عن MOVE (`wasla-trust`).
 * ينتمي إلى: trust
 *
 * منفذان فقط: مخزنُ الشبكةِ (`TrustNetworkStore` في `contracts.ts`: خمسُ دوالّ منذ TR-4) وموقِّعُ QR. أُزيلَ في TR-2 دليلُ المعاينةِ
 * (`NetworkContactDirectory`) الموروثُ من Move لأنّه لم يكن موصولاً بأيِّ مسار.
 * كلُّ ما هوَ أبعدُ من ذلكَ (قاعدةٌ، HTTP، هويّة) يبقى خارجَ هذه الطبقة.
 */

import type { WaslaQrClaims } from "../domain/qr-token.js";
import type {
  NetworkCommandName,
  NetworkCommandOutcome,
  NetworkStoreFailure,
  TrustNetworkStore,
} from "./contracts.js";

export type { TrustNetworkStore, NetworkCommandName, NetworkCommandOutcome, NetworkStoreFailure };

export interface WaslaQrSigner {
  sign(claims: WaslaQrClaims): string;
  /** التوقيعُ والصيغةُ وحدَهما؛ `null` لكلِّ رمزٍ لا يثبت. */
  verifySignature(token: string): WaslaQrClaims | null;
}
