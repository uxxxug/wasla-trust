/**
 * الغرض: حالاتُ استخدامِ شبكةِ الثقة — العلاقاتُ الستّ والدوائرُ وبطاقةُ الثقةِ بطبقاتِها الثلاث
 *   والتزكياتُ الاختياريّةُ بموافقتينِ (`WR-64` · ADR 0326، المرحلة 1A، PR 3).
 * الحالة: منفّذ فعلياً — `WR-64`.
 * ينتمي إلى: application/network
 * يُستخدم من: `src/http/app.ts`.
 *
 * ## الحدُّ بينَ الطبقات
 *
 * القاعدةُ تحكمُ (`network_command` و`network_person` … في `20261201120000`): الرؤيةُ والحظرُ
 * والحدودُ والمستوياتُ المشتقّة. هذه الطبقةُ تتحقّقُ من شكلِ المُدخَلِ قبلَ أن يبلغَ القاعدة
 * (قائمةٌ مغلقةٌ من الأوامر، وأطوالٌ، ومعرّفٌ قانونيّ) وتُشكِّلُ الجوابَ بلغةِ السائل. فالخادمُ
 * مرجعُ الحقيقةِ وحدَه (`Server-Authoritative`)، وأيُّ حالةٍ غيرِ معروفةٍ تُغلَقُ (`Fail-Closed`):
 * مستوًى مجهولٌ يُعرَضُ `writable: false, visibility: "none"`.
 *
 * ## No Block Oracle
 *
 * كلُّ ما لا يظهرُ للسائلِ يعودُ `NOT_FOUND`، والبوّابةُ تُعيدُه `{ found: false }` حرفًا كما في
 * `POST /v1/network/resolve` — رمزٌ مجهولٌ أو محجوبٌ أو ممحوٌّ أو طاقمٌ أو شخصٌ حظرَ السائل.
 */

import { parseWaslaCode } from "../domain/wasla-code.js";
import { err, ok, type Result } from "../domain/result.js";
import type { WaslaQrSigner } from "./ports.js";
import { parseResolveBody, type ResolveNetworkInput } from "./resolve.js";

/** حدودُ أمرِ المالكِ 2026-11-30 — تُنفَّذُ في القاعدة، وتُعلَنُ هنا للواجهةِ والاختبارات. */
export const NETWORK_LIMITS = Object.freeze({
  circlesPerOwner: 20,
  membersPerCircle: 50,
  invitesPerDay: 20,
  circleNameMax: 40,
  inviteNoteMax: 140,
  inviteTtlDays: 7,
});

export const RELATIONSHIP_LEVELS = [
  "SAVED_CONTACT",
  "REQUEST_PENDING",
  "CIRCLE_MEMBER",
  "VERIFIED_COUNTERPART",
  "ACTIVE_ENGAGEMENT",
  "RESTRICTED",
  "BLOCKED",
] as const;
export type RelationshipLevel = (typeof RELATIONSHIP_LEVELS)[number];

/** ما يملكُ المستخدمُ أن يكتبَه بنفسِه — والمستويانِ المشتقّانِ ليسا منه. */
export const WRITABLE_STATES = ["saved", "restricted", "blocked", "none"] as const;
export type WritableRelationshipState = (typeof WRITABLE_STATES)[number];

export type NetworkCommand =
  | {
      readonly command: "relationship.set";
      readonly wasla_code: string;
      readonly state: WritableRelationshipState;
    }
  | { readonly command: "circle.create"; readonly name: string }
  | { readonly command: "circle.delete"; readonly circle_id: string }
  | {
      readonly command: "circle.invite";
      readonly circle_id: string;
      readonly wasla_code: string;
      readonly note?: string;
    }
  | {
      readonly command: "circle.respond";
      readonly circle_id: string;
      readonly action: "accept" | "decline";
    }
  | { readonly command: "circle.leave"; readonly circle_id: string }
  | {
      readonly command: "circle.remove_member";
      readonly circle_id: string;
      readonly wasla_code: string;
    }
  | {
      readonly command: "circle.notification_policy";
      readonly circle_id: string;
      readonly policy: "all" | "important" | "none";
    }
  | { readonly command: "endorsement.give" | "endorsement.revoke"; readonly wasla_code: string }
  | { readonly command: "endorsement.display" | "endorsement.hide"; readonly wasla_code: string }
  /** يزيدُ `qr_token_version` فيُبطِلُ كلَّ رمزِ QR سابقٍ دونَ تغييرِ المعرّفِ العامّ (U-1). */
  | { readonly command: "card.rotate_qr" };

export type NetworkCommandName = NetworkCommand["command"];

/** أسبابُ الرفضِ من القاعدة — قائمةٌ مغلقة، وغيرُها يُعامَلُ عطلًا (`Fail-Closed`). */
export const COMMAND_REASONS = [
  "NOT_FOUND",
  "SELF",
  "INVALID",
  "ACTOR_UNAVAILABLE",
  "CIRCLE_NOT_FOUND",
  "CIRCLE_LIMIT",
  "MEMBER_LIMIT",
  "DAILY_INVITE_LIMIT",
  "NOT_ELIGIBLE",
  "ALREADY_MEMBER",
  "ALREADY_INVITED",
  "NOT_A_MEMBER",
  "ENDORSEMENT_NOT_FOUND",
] as const;
export type NetworkCommandReason = (typeof COMMAND_REASONS)[number];

export interface NetworkCommandOutcome {
  readonly ok: boolean;
  readonly reason?: string;
  readonly level?: string;
  readonly circle_id?: string;
}

export interface NetworkStoreFailure {
  readonly code: "NETWORK_STORE_FAILED";
}

/** منفذُ القاعدة: خمسُ دوالّ (`person`، `overview`، `me`، `circle`، `command`)، كلٌّ منها معاملةٌ واحدة. */
export interface TrustNetworkStore {
  readonly person: (
    viewerId: string,
    waslaCode: string,
  ) => Promise<Result<unknown, NetworkStoreFailure>>;
  readonly overview: (viewerId: string) => Promise<Result<unknown, NetworkStoreFailure>>;
  /** بطاقةُ السائلِ نفسِه: `{found:false}` إن لم يكن شخصاً نشطاً (مجهول، ممحوّ، محظورٌ من المنصّة). */
  readonly me: (viewerId: string) => Promise<Result<unknown, NetworkStoreFailure>>;
  readonly circle: (
    viewerId: string,
    circleId: string,
  ) => Promise<Result<unknown, NetworkStoreFailure>>;
  readonly command: (
    viewerId: string,
    command: NetworkCommandName,
    args: Readonly<Record<string, unknown>>,
  ) => Promise<Result<NetworkCommandOutcome, NetworkStoreFailure>>;
}

export interface TrustNetworkDeps {
  readonly store: TrustNetworkStore;
  readonly signer: () => WaslaQrSigner | null;
}

export type TrustNetworkPublicErrorCode =
  | "NETWORK_STORE_NOT_AVAILABLE"
  | "WASLA_QR_UNAVAILABLE"
  | NetworkCommandReason;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isCircleId(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

function record(body: unknown): Record<string, unknown> | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  return body as Record<string, unknown>;
}

function canonicalCode(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 32) return null;
  const parsed = parseWaslaCode(value.trim());
  return parsed.ok ? parsed.value : null;
}

function exactKeys(body: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(body).every((key) => allowed.includes(key));
}

function boundedText(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || Array.from(trimmed).length > max) return null;
  return trimmed;
}

/**
 * يتحقّقُ من جسمِ `POST /v1/network/commands`. `null` لكلِّ شكلٍ غيرِ معلَن — مفتاحٌ زائدٌ أو
 * أمرٌ مجهولٌ أو قيمةٌ خارجَ قائمتِها أو اسمٌ أطولُ من الحدّ. ورمزٌ غيرُ قانونيٍّ يُعادُ
 * `"NOT_FOUND"` لا `null`: كي لا يفرقَ الجوابُ بينَ «رمزٍ معيبٍ» و«رمزٍ لا صاحبَ له».
 */
export function parseNetworkCommand(body: unknown): NetworkCommand | "NOT_FOUND" | null {
  const input = record(body);
  if (input === null || typeof input.command !== "string") return null;
  const circleId = input.circle_id;
  const needsCode = (): string | "NOT_FOUND" => canonicalCode(input.wasla_code) ?? "NOT_FOUND";

  switch (input.command) {
    case "relationship.set": {
      if (!exactKeys(input, ["command", "wasla_code", "state"])) return null;
      const state = input.state;
      if (typeof state !== "string" || !(WRITABLE_STATES as readonly string[]).includes(state))
        return null;
      const code = needsCode();
      if (code === "NOT_FOUND") return code;
      return {
        command: "relationship.set",
        wasla_code: code,
        state: state as WritableRelationshipState,
      };
    }
    case "circle.create": {
      if (!exactKeys(input, ["command", "name"])) return null;
      const name = boundedText(input.name, NETWORK_LIMITS.circleNameMax);
      return name === null ? null : { command: "circle.create", name };
    }
    case "circle.delete":
    case "circle.leave": {
      if (!exactKeys(input, ["command", "circle_id"]) || !isCircleId(circleId)) return null;
      return { command: input.command, circle_id: circleId };
    }
    case "circle.invite": {
      if (
        !exactKeys(input, ["command", "circle_id", "wasla_code", "note"]) ||
        !isCircleId(circleId)
      )
        return null;
      let note: string | undefined;
      if (input.note !== undefined && input.note !== "") {
        const bounded = boundedText(input.note, NETWORK_LIMITS.inviteNoteMax);
        if (bounded === null) return null;
        note = bounded;
      }
      const code = needsCode();
      if (code === "NOT_FOUND") return code;
      return note === undefined
        ? { command: "circle.invite", circle_id: circleId, wasla_code: code }
        : { command: "circle.invite", circle_id: circleId, wasla_code: code, note };
    }
    case "circle.respond": {
      if (!exactKeys(input, ["command", "circle_id", "action"]) || !isCircleId(circleId))
        return null;
      if (input.action !== "accept" && input.action !== "decline") return null;
      return { command: "circle.respond", circle_id: circleId, action: input.action };
    }
    case "circle.remove_member": {
      if (!exactKeys(input, ["command", "circle_id", "wasla_code"]) || !isCircleId(circleId))
        return null;
      const code = needsCode();
      if (code === "NOT_FOUND") return code;
      return { command: "circle.remove_member", circle_id: circleId, wasla_code: code };
    }
    case "circle.notification_policy": {
      if (!exactKeys(input, ["command", "circle_id", "policy"]) || !isCircleId(circleId))
        return null;
      const policy = input.policy;
      if (policy !== "all" && policy !== "important" && policy !== "none") return null;
      return { command: "circle.notification_policy", circle_id: circleId, policy };
    }
    case "endorsement.give":
    case "endorsement.revoke":
    case "endorsement.display":
    case "endorsement.hide": {
      if (!exactKeys(input, ["command", "wasla_code"])) return null;
      const code = needsCode();
      if (code === "NOT_FOUND") return code;
      return { command: input.command, wasla_code: code };
    }
    case "card.rotate_qr":
      return exactKeys(input, ["command"]) ? { command: "card.rotate_qr" } : null;
    default:
      return null;
  }
}

export type NetworkCommandResponse =
  | { readonly found: false }
  | {
      readonly ok: true;
      readonly level?: RelationshipLevel | "NONE";
      readonly circle_id?: string;
    };

export const NETWORK_NOT_FOUND = Object.freeze({ found: false as const });

/** ينفّذُ أمرًا واحدًا. سببٌ خارجَ القائمةِ المغلقةِ عطلٌ لا نجاح. */
export async function runNetworkCommand(
  deps: TrustNetworkDeps,
  viewerId: string,
  command: NetworkCommand,
): Promise<Result<NetworkCommandResponse, TrustNetworkPublicErrorCode>> {
  const { command: name, ...args } = command;
  const outcome = await deps.store.command(viewerId, name, args);
  if (!outcome.ok) return err("NETWORK_STORE_NOT_AVAILABLE");
  const value = outcome.value;
  if (value.ok !== true) {
    const reason = value.reason;
    if (reason === "NOT_FOUND") return ok(NETWORK_NOT_FOUND);
    if (typeof reason === "string" && (COMMAND_REASONS as readonly string[]).includes(reason)) {
      return err(reason as NetworkCommandReason);
    }
    return err("NETWORK_STORE_NOT_AVAILABLE");
  }
  const level = levelOf(value.level);
  return ok({
    ok: true,
    ...(value.level === undefined ? {} : { level }),
    ...(typeof value.circle_id === "string" ? { circle_id: value.circle_id } : {}),
  });
}

/** مستوًى خارجَ القائمةِ يُغلَقُ إلى `NONE` بلا كتابة — لا يُعرَضُ مستوًى لم يحكمْ به الخادم. */
export function levelOf(value: unknown): RelationshipLevel | "NONE" {
  return typeof value === "string" && (RELATIONSHIP_LEVELS as readonly string[]).includes(value)
    ? (value as RelationshipLevel)
    : "NONE";
}

/** ما يجوزُ للسائلِ فعلُه بحسبِ المستوى — `Fail-Closed`: المجهولُ لا يكتبُ ولا يُرى. */
export function relationshipPolicy(level: RelationshipLevel | "NONE"): {
  readonly writable: boolean;
  readonly visibility: "card" | "none";
} {
  if (level === "BLOCKED") return { writable: false, visibility: "none" };
  if (level === "RESTRICTED") return { writable: false, visibility: "card" };
  return { writable: true, visibility: "card" };
}

/**
 * طبقتا بطاقةِ الثقة. لا دورَ ولا مدينةَ ولا تقييمَ ولا مركبة: Trust منتجٌ محايدٌ لا يعرفُ
 * مفرداتِ Move (H-3، `docs/MVP.md` U-2). والتوثيقُ حقيقةٌ يملكُها Core ويُعرَضُ كما هو.
 */
export interface TrustLayersView {
  readonly identity: {
    /** هل وثّقَ Core هويّةَ هذا الشخص؟ ليسَ حكماً من Trust ولا من المزكّين. */
    readonly verified: boolean;
  };
  readonly endorsement: {
    readonly opt_in_endorsed_by_viewer: boolean;
    readonly endorsed_by_circle_members: readonly {
      readonly display_name: string;
      readonly endorser_consent_active: true;
      readonly profile_owner_consent_active: true;
    }[];
    readonly disclaimer_key: "trust.endorsement.disclaimer";
  };
}

export type NetworkPersonView =
  | { readonly found: false }
  | { readonly found: true; readonly self: true }
  | {
      readonly found: true;
      readonly self: false;
      readonly wasla_code: string;
      readonly first_name: string | null;
      readonly relationship: {
        readonly level: RelationshipLevel | "NONE";
        readonly writable: boolean;
        readonly visibility: "card" | "none";
        readonly can_endorse: boolean;
      };
      readonly trust: TrustLayersView | null;
    };

function num(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** يبني البطاقةَ من صفِّ القاعدة. أيُّ شكلٍ غيرِ متوقَّعٍ يُغلَقُ إلى `{found:false}`. */
export function presentPerson(row: unknown): NetworkPersonView {
  const r = record(row);
  if (r === null || r.found !== true) return NETWORK_NOT_FOUND;
  if (r.self === true) return { found: true, self: true };
  if (typeof r.wasla_code !== "string") return NETWORK_NOT_FOUND;
  const level = levelOf(r.level);
  const policy = relationshipPolicy(level);
  const base = {
    found: true as const,
    self: false as const,
    wasla_code: r.wasla_code,
    first_name: typeof r.first_name === "string" ? r.first_name : null,
  };
  if (policy.visibility === "none") {
    return { ...base, relationship: { level, ...policy, can_endorse: false }, trust: null };
  }
  const identity = record(r.identity) ?? {};
  const endorsement = record(r.endorsement) ?? {};
  const endorsers = Array.isArray(endorsement.endorsed_by_circle_members)
    ? endorsement.endorsed_by_circle_members
    : [];
  return {
    ...base,
    relationship: { level, ...policy, can_endorse: policy.writable && r.can_endorse === true },
    trust: {
      identity: { verified: identity.verified === true },
      endorsement: {
        opt_in_endorsed_by_viewer: endorsement.opt_in_endorsed_by_viewer === true,
        endorsed_by_circle_members: endorsers.flatMap((e) => {
          const name = record(e)?.display_name;
          return typeof name === "string" && name.length > 0
            ? [
                {
                  display_name: name,
                  endorser_consent_active: true as const,
                  profile_owner_consent_active: true as const,
                },
              ]
            : [];
        }),
        disclaimer_key: "trust.endorsement.disclaimer",
      },
    },
  };
}

/** يقبلُ جسمَ المعاينةِ نفسَه (`{wasla_code}` أو `{qr_token}`) ويُعيدُ المعرّفَ القانونيّ. */
export function personInputFrom(body: unknown): ResolveNetworkInput | null {
  return parseResolveBody(body);
}

/** `POST /v1/network/people` — بطاقةُ الثقة. رمزُ QR يُتحقَّقُ منه بالتوقيعِ والإصدارِ قبلَ القاعدة. */
export async function readNetworkPerson(
  deps: TrustNetworkDeps,
  viewer: { readonly userId: string; readonly languageCode: string },
  input: ResolveNetworkInput,
): Promise<Result<NetworkPersonView, TrustNetworkPublicErrorCode>> {
  let code: string | null;
  let qrVersion: number | null = null;
  if (input.kind === "qr") {
    const signer = deps.signer();
    if (signer === null) return err("WASLA_QR_UNAVAILABLE");
    const claims = signer.verifySignature(input.qrToken);
    if (claims === null) return ok(NETWORK_NOT_FOUND);
    code = claims.waslaCode;
    qrVersion = claims.version;
  } else {
    code = canonicalCode(input.waslaCode);
  }
  if (code === null) return ok(NETWORK_NOT_FOUND);
  const row = await deps.store.person(viewer.userId, code);
  if (!row.ok) return err("NETWORK_STORE_NOT_AVAILABLE");
  if (qrVersion !== null) {
    const current = num(record(row.value)?.qr_token_version);
    if (current !== qrVersion) return ok(NETWORK_NOT_FOUND);
  }
  return ok(presentPerson(row.value));
}

export async function readNetworkOverview(
  deps: TrustNetworkDeps,
  viewerId: string,
): Promise<Result<unknown, TrustNetworkPublicErrorCode>> {
  const row = await deps.store.overview(viewerId);
  if (!row.ok || record(row.value) === null) return err("NETWORK_STORE_NOT_AVAILABLE");
  return ok(row.value);
}

export async function readNetworkCircle(
  deps: TrustNetworkDeps,
  viewerId: string,
  circleId: string,
): Promise<Result<unknown, TrustNetworkPublicErrorCode>> {
  if (!isCircleId(circleId)) return err("CIRCLE_NOT_FOUND");
  const row = await deps.store.circle(viewerId, circleId);
  if (!row.ok) return err("NETWORK_STORE_NOT_AVAILABLE");
  const value = record(row.value);
  if (value === null) return err("NETWORK_STORE_NOT_AVAILABLE");
  if (value.found !== true) return err("CIRCLE_NOT_FOUND");
  return ok(value.circle);
}

function exportedVerification(value: unknown): MyExportView["subject"]["identity_verification"] {
  const v = record(value);
  if (v === null || typeof v.status !== "string") return null;
  return {
    source: "wasla-core",
    status: v.status,
    channel_type: typeof v.channel_type === "string" ? v.channel_type : null,
    verified_at: typeof v.verified_at === "string" ? v.verified_at : null,
  };
}

/** `GET /v1/me/export` — حقُّ الوصولِ إلى بياناتي (TR-5): كلُّ ما تحفظُه Trust عنّي، في مستندٍ واحد. */
export interface MyExportView {
  readonly schema: "trust.me.export.v1";
  readonly exported_at: string;
  readonly subject: {
    readonly wasla_code: string;
    readonly display_name: string;
    readonly identity_verified: boolean;
    /**
     * حالةُ التوثيقِ الدائمةُ كما سلّمَها Core بحدثِ `core.identity.verified` (TR-7)، أو `null` إن لم يصل حدث.
     * `principal_id` لا يُصدَّر: معرّفٌ داخليٌّ لـCore لا يعني صاحبَ البيانات، ومصدرُه Core نفسُه.
     */
    readonly identity_verification: {
      readonly source: "wasla-core";
      readonly status: string;
      readonly channel_type: string | null;
      readonly verified_at: string | null;
    } | null;
  };
  /**
   * الشبكةُ كما يراها صاحبُها: علاقاتٌ ودوائرُ ودعواتٌ وتزكياتٌ وحدودٌ. تتضمّنُ ما يراه من
   * بدائلِ الطرفِ الآخر (الاسمُ الأوّلُ والمعرّفُ العامّ) لأنّه جزءٌ من بياناتِ العلاقةِ التي
   * يملكُها السائلُ، ولا تتضمّنُ شيئاً لا تكشفُه البطاقةُ للطرفِ الآخر.
   */
  readonly network: unknown;
  /** ما تحتويه الحزمةُ صريحاً، كي لا يظنَّ المستخدمُ أنها تشملُ ما لا تشمله. */
  readonly includes: readonly string[];
  readonly excludes: readonly string[];
}

/**
 * التصديرُ يُركَّبُ من القراءتينِ الموجودتينِ (`me` + `overview`) ولا يقرأُ مخزناً جديداً: سطحٌ
 * واحدٌ للبياناتِ التي يراها صاحبُها، بلا نسخةٍ ثانيةٍ تتفرّقُ عن الأصل.
 */
export async function exportMyData(
  deps: TrustNetworkDeps,
  viewerId: string,
  at: string,
): Promise<Result<MyExportView, TrustNetworkPublicErrorCode>> {
  const me = await deps.store.me(viewerId);
  if (!me.ok) return err("NETWORK_STORE_NOT_AVAILABLE");
  const self = record(me.value);
  if (self === null || self.found !== true) return err("ACTOR_UNAVAILABLE");
  const code = typeof self.wasla_code === "string" ? canonicalCode(self.wasla_code) : null;
  if (code === null) return err("NETWORK_STORE_NOT_AVAILABLE");

  const network = await deps.store.overview(viewerId);
  if (!network.ok || record(network.value) === null) return err("NETWORK_STORE_NOT_AVAILABLE");

  return ok({
    schema: "trust.me.export.v1",
    exported_at: at,
    subject: {
      wasla_code: code,
      display_name: typeof self.full_name === "string" ? self.full_name : "",
      identity_verified: self.identity_verified === true,
      identity_verification: exportedVerification(self.identity_verification),
    },
    network: network.value,
    includes: [
      "card",
      "identity_verification",
      "relationships",
      "circles",
      "incoming_invitations",
      "endorsements_received",
      "endorsements_given",
      "limits",
    ],
    excludes: [
      "other_people_personal_data",
      "blocked_counterpart_identity",
      "core_identity_credentials",
    ],
  });
}

/** `GET /v1/me/card` — ما أعرضُه أنا: معرّفي، اسمي، حالةُ توثيقِ Core، ورمزُ QR الحاليّ إن كان التوقيعُ مفعَّلاً. */
export interface MyCardView {
  readonly wasla_code: string;
  readonly display_name: string;
  readonly identity: { readonly verified: boolean };
  /** `null` حينَ لا سرَّ توقيعٍ مضبوط (`WASLA_QR_SECRET`): البطاقةُ تعملُ والرمزُ وحدَه معطَّل. */
  readonly qr: { readonly token: string; readonly version: number } | null;
}

export async function readMyCard(
  deps: TrustNetworkDeps,
  viewerId: string,
): Promise<Result<MyCardView, TrustNetworkPublicErrorCode>> {
  const row = await deps.store.me(viewerId);
  if (!row.ok) return err("NETWORK_STORE_NOT_AVAILABLE");
  const r = record(row.value);
  if (r === null) return err("NETWORK_STORE_NOT_AVAILABLE");
  if (r.found !== true) return err("ACTOR_UNAVAILABLE");
  const code = typeof r.wasla_code === "string" ? canonicalCode(r.wasla_code) : null;
  const version = num(r.qr_token_version);
  if (code === null || version === null || !Number.isInteger(version) || version < 1)
    return err("NETWORK_STORE_NOT_AVAILABLE");
  const signer = deps.signer();
  return ok({
    wasla_code: code,
    display_name: typeof r.full_name === "string" ? r.full_name : "",
    identity: { verified: r.identity_verified === true },
    qr: signer === null ? null : { token: signer.sign({ waslaCode: code, version }), version },
  });
}
