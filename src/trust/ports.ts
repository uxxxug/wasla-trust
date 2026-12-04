/**
 * الغرض: المنافذُ التي تحتاجها طبقةُ الثقة من العالمِ الخارجيّ — ولا شيءَ غيرُها.
 * الحالة: منفَّذ — نسخةٌ مستقلّةٌ عن MOVE (`wasla-trust`).
 * ينتمي إلى: trust
 *
 * ثلاثةُ منافذَ فقط: مخزنُ الشبكةِ (أربعُ دوالّ)، دليلُ المعرّفِ العامِّ للمعاينة،
 * وموقِّعُ QR. كلُّ ما هوَ أبعدُ من ذلكَ (قاعدةٌ، HTTP، هويّة) يبقى خارجَ هذه الطبقة.
 */

import type { Result } from "../domain/result.js";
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

/**
 * مرشَّحُ المعاينة كما تقرؤه **عبارةٌ واحدةٌ** — الحجبُ والمحوُ والدورُ مُرشَّحةٌ في
 * `where` نفسِها، فيبقى عددُ الاستعلاماتِ ثابتًا في كلِّ حالةٍ (`No Block Oracle`).
 */
export interface NetworkContactCandidate {
  readonly qrTokenVersion: number;
  readonly fullName: string | null;
  readonly role: "rider" | "driver";
  readonly driverVerified: boolean | null;
  readonly cityNameAr: string;
  readonly cityNameEn: string;
}

export interface NetworkContactDirectoryFailure {
  readonly code: "NETWORK_DIRECTORY_FAILED";
}

export interface NetworkContactDirectory {
  /** `viewerId`: مَن حظرَ السائلَ يُرشَّحُ في العبارةِ نفسِها. */
  findByWaslaCode(
    waslaCode: string,
    viewerId?: string,
  ): Promise<Result<NetworkContactCandidate | null, NetworkContactDirectoryFailure>>;
}
