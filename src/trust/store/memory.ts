/**
 * الغرض: مخزنُ شبكةِ الثقةِ في الذاكرة — **مواصفةٌ تنفيذيّةٌ** لقواعدِ `WR-64` كما كتبتها
 *   دوالُّ القاعدةِ (`network_person` و`network_overview` و`network_circle` و`network_command`)،
 *   بلا قاعدةٍ ولا شبكة. كلُّ اختبارٍ في هذا المستودعِ يحكمُ هذه القواعدَ هنا، ثمَّ يُطابِقُها
 *   محوّلُ Postgres عبارةً بعبارة.
 * الحالة: منفَّذ — النسخةُ المستقلّة الأولى.
 * ينتمي إلى: trust/store
 *
 * ## لماذا في الذاكرةِ أولًا
 *
 * القاعدةُ في MOVE تحملُ الحكمَ كلَّه داخلَ plpgsql، فلا يمكنُ اختبارُ قاعدةٍ واحدةٍ منه بلا
 * قاعدةِ بيانات. النقلُ إلى TypeScript يجعلُ القواعدَ قابلةً للقراءةِ والاختبارِ سريعًا، ويتركُ
 * لـPostgres الواجبَ الوحيدَ الذي يُحسِنُه: الذرّيةُ والتزامن. فإنِ اختلفَ الاثنانِ، فالاختبارُ
 * المشتركُ هو الحكم.
 *
 * ## No Block Oracle
 *
 * كلُّ ما لا يظهرُ للسائلِ يعودُ `NOT_FOUND`، والبوّابةُ تُعيدُه `{found:false}` حرفًا: رمزٌ
 * مجهولٌ أو محجوبٌ أو ممحوٌّ أو طاقمٌ أو شخصٌ حظرَ السائلَ.
 */

import { randomBytes, randomUUID } from "node:crypto";
import { WASLA_CODE_RANDOM_BYTES, waslaCodeFromBytes } from "../../domain/wasla-code.js";
import type { DevEnrollment } from "../enrollment.js";
import type { IdentityVerificationSink, IdentityVerifiedFact } from "../../events/core-identity.js";
import type {
  AccountRecord,
  AccountStore,
  AccountStoreFailure,
  AuditRecord,
  RecoveryRecord,
  SessionRecord,
} from "../accounts.js";
import type { Result } from "../../domain/result.js";
import { err, ok } from "../../domain/result.js";
import type {
  NetworkCommandName,
  NetworkCommandOutcome,
  NetworkStoreFailure,
  TrustNetworkStore,
} from "../contracts.js";
import { NETWORK_LIMITS, RELATIONSHIP_LEVELS, type RelationshipLevel } from "../contracts.js";

const FAILED: NetworkStoreFailure = { code: "NETWORK_STORE_FAILED" };
const ACCOUNT_FAILED: AccountStoreFailure = { code: "ACCOUNT_STORE_FAILED" };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY = 24 * 60 * 60 * 1000;

export type RelationshipState = "saved" | "restricted" | "blocked";

/**
 * الشخصُ كما تعرفُه الثقة: إسقاطٌ لهويّةِ Core بحقولِ العرضِ وحدَها. لا دورَ ولا مدينةَ ولا
 * تقييم — تلك حقائقُ منتجاتٍ أخرى (Move)، ونسخُها هنا يجعلُ Trust مالكاً ثانياً لها (H-3).
 */
export interface Person {
  readonly identity_id: string;
  readonly wasla_code: string;
  readonly full_name: string | null;
  readonly qr_token_version: number;
  /** حالةُ توثيقِ الهويّةِ كما يُعلنُها Core (`core.identity.verified`)؛ Trust لا يوثّقُ أحداً. */
  readonly identity_verified: boolean;
  readonly erased_at: string | null;
  readonly is_blocked: boolean;
  readonly is_staff: boolean;
}

export interface Engagement {
  readonly a: string;
  readonly b: string;
  readonly completed: number;
  readonly active: number;
}

interface Relationship {
  state: RelationshipState;
  updated_at: string;
}

interface Circle {
  id: string;
  owner_user_id: string;
  name: string;
  created_at: string;
}

interface Member {
  circle_id: string;
  member_user_id: string;
  status: "invited" | "active";
  invited_by_user_id: string | null;
  note: string | null;
  hidden_from_member: boolean;
  invited_at: string;
  expires_at: string | null;
  joined_at: string | null;
  notification_policy: "all" | "important" | "none";
}

interface ConsentEntry {
  circle_id: string | null;
  actor_user_id: string | null;
  subject_user_id: string | null;
  action: string;
  created_at: string;
}

interface Endorsement {
  endorser_user_id: string;
  subject_user_id: string;
  endorser_consented_at: string;
  subject_consented_at: string | null;
  endorser_revoked_at: string | null;
  subject_revoked_at: string | null;
  updated_at: string;
}

export interface MemoryTrustStoreOptions {
  /** ساعةٌ تُحقَنُ ليكونَ كلُّ اختبارٍ حاسمًا؛ الافتراضيُّ ساعةُ النظام. */
  readonly now?: () => Date;
  /** مُولِّدُ معرّفاتٍ للدوائر — يُحقَنُ في الاختباراتِ لثباتِ الأثر. */
  readonly newCircleId?: () => string;
  /** مصدرُ بايتاتِ `wasla_code` في التسجيلِ التطويريّ — يُحقَنُ لاختبارِ التصادم. */
  readonly codeBytes?: () => Uint8Array;
}

/** حالةُ التوثيقِ الدائمةُ كما أعلنَها Core — نظيرُ `trust_identity_verification`. */
export interface IdentityVerificationRecord {
  readonly identity_id: string;
  readonly principal_id: string;
  readonly status: "verified";
  readonly channel_type: string;
  readonly verified_at: string;
  readonly source_event_id: string;
  readonly source_occurred_at: string;
}

export interface MemoryTrustStore extends TrustNetworkStore, DevEnrollment, IdentityVerificationSink, AccountStore {
  readonly verificationOf: (identityId: string) => IdentityVerificationRecord | undefined;
  readonly inboundEvents: () => readonly { event_id: string; outcome: "applied" | "stale"; body_sha256: string }[];
  /** يحاكي انقطاعَ القاعدةِ لاختبارِ 503 بلا أثرٍ جزئيّ. */
  readonly failNextWrite: () => void;
  readonly seedPerson: (person: Person) => void;
  readonly seedTombstone: (code: string) => void;
  readonly seedEngagement: (engagement: Engagement) => void;
  readonly personByCode: (code: string) => Person | undefined;
  readonly relationshipState: (owner: string, counterpart: string) => RelationshipState | null;
  readonly consentLog: () => readonly ConsentEntry[];
  readonly membersOf: (circleId: string) => readonly Member[];
  readonly circlesOf: (owner: string) => readonly Circle[];
}

/** ترتيبٌ ثابتٌ بلا اعتمادٍ على ترتيبِ الإدراج — كي يُطابِقَه PostgreSQL (`collate "C"`). */
function byText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function key(a: string, b: string): string {
  return `${a}|${b}`;
}

function first(fullName: string | null): string | null {
  if (typeof fullName !== "string") return null;
  const word = fullName.trim().split(/\s+/u)[0] ?? "";
  return word.length === 0 ? null : Array.from(word).slice(0, 40).join("");
}

export function createMemoryTrustStore(options: MemoryTrustStoreOptions = {}): MemoryTrustStore {
  const now = options.now ?? (() => new Date());
  const newCircleId = options.newCircleId ?? (() => randomUUID());
  const codeBytes = options.codeBytes ?? (() => randomBytes(WASLA_CODE_RANDOM_BYTES));
  /** رموزٌ لا يُعادُ إصدارُها (`wasla_code_tombstones`). */
  const tombstones = new Set<string>();

  const people = new Map<string, Person>();
  const verifications = new Map<string, IdentityVerificationRecord>();
  /** ما يُصدَّرُ من حالةِ `core.identity.verified` الدائمة — الشكلُ نفسُه في `pg.ts`. */
  const verificationRow = (identityId: string) => {
    const v = verifications.get(identityId.toLowerCase());
    return v === undefined ? null : { status: v.status, channel_type: v.channel_type, verified_at: v.verified_at };
  };
  const inbox = new Map<string, { event_id: string; outcome: "applied" | "stale"; body_sha256: string }>();
  let failWrite = false;
  const byCode = new Map<string, string>();
  const relationships = new Map<string, Relationship>();
  const circles = new Map<string, Circle>();
  const members = new Map<string, Member>();
  const consent: ConsentEntry[] = [];
  const endorsements = new Map<string, Endorsement>();
  const engagements: Engagement[] = [];

  // ── TR-8: الحساباتُ الأصيلةُ — نظيرُ جداولِ `0004_native_accounts.sql` في الذاكرة ────────────
  const accounts = new Map<string, AccountRecord>();
  const accountIdByEmail = new Map<string, string>();
  const sessions = new Map<string, SessionRecord>();
  const recoveryTokens = new Map<string, RecoveryRecord & { used_at: string | null }>();
  const attempts: { attempt_id: number; scope: string; key_hash: string; account_id: string | null; result: string; created_at: string }[] = [];
  const accountAudit: AuditRecord[] = [];
  let auditSeq = 0;

  /** يُسقِطُ كلَّ رمزِ استعادةٍ معلَّقٍ للحساب (بعدَ استعادةٍ أو تغييرِ كلمةِ مرور). */
  function dropRecoveryTokens(accountId: string, at: Date): void {
    for (const [hash, t] of [...recoveryTokens.entries()]) {
      if (t.account_id === accountId && t.used_at === null) recoveryTokens.set(hash, { ...t, used_at: at.toISOString() });
    }
  }

  function recordAudit(
    entry: { event: string; account_id: string | null; actor_account_id: string | null; detail: string | null },
    at: string,
  ): void {
    auditSeq += 1;
    accountAudit.push({ id: auditSeq, ...entry, created_at: at });
  }

  const stamp = (): string => now().toISOString();

  function personOf(id: string): Person | undefined {
    return people.get(id);
  }

  function visibleTarget(viewerId: string, code: string): string | null {
    const id = byCode.get(code);
    if (!id) return null;
    const person = people.get(id);
    if (!person) return null;
    if (person.erased_at !== null || person.is_blocked || person.is_staff) return null;
    if (relationships.get(key(id, viewerId))?.state === "blocked") return null;
    return id;
  }

  /** عضويّةٌ نشطةٌ مشتركة: أحدُهما يملكُ دائرةً الآخرُ نشطٌ فيها، أو كلاهما نشطٌ في دائرةٍ واحدة. */
  function shareCircle(a: string, b: string): boolean {
    if (a === b) return true;
    for (const circle of circles.values()) {
      if (circle.owner_user_id !== a && circle.owner_user_id !== b) continue;
      const other = circle.owner_user_id === a ? b : a;
      if (members.get(key(circle.id, other))?.status === "active") return true;
    }
    const mine = [...members.values()].filter((m) => m.member_user_id === a && m.status === "active");
    for (const m of mine) {
      const other = members.get(key(m.circle_id, b));
      if (other?.status === "active") return true;
    }
    return false;
  }

  function orderCounts(a: string, b: string): { completed: number; active: number } {
    let completed = 0;
    let active = 0;
    for (const e of engagements) {
      if ((e.a === a && e.b === b) || (e.a === b && e.b === a)) {
        completed += e.completed;
        active += e.active;
      }
    }
    return { completed, active };
  }

  function level(viewerId: string, targetId: string): RelationshipLevel | "NONE" {
    const state = relationships.get(key(viewerId, targetId))?.state;
    if (state === "blocked") return "BLOCKED";
    if (state === "restricted") return "RESTRICTED";
    const counts = orderCounts(viewerId, targetId);
    if (counts.active > 0) return "ACTIVE_ENGAGEMENT";
    if (shareCircle(viewerId, targetId)) return "CIRCLE_MEMBER";
    if (counts.completed > 0) return "VERIFIED_COUNTERPART";
    const pending = [...members.values()].some((m) => {
      if (m.status !== "invited") return false;
      if (m.expires_at === null || Date.parse(m.expires_at) <= now().getTime()) return false;
      const circle = circles.get(m.circle_id);
      if (!circle) return false;
      if (circle.owner_user_id === viewerId && m.member_user_id === targetId) return true;
      return (
        circle.owner_user_id === targetId &&
        m.member_user_id === viewerId &&
        !m.hidden_from_member
      );
    });
    if (pending) return "REQUEST_PENDING";
    if (state === "saved") return "SAVED_CONTACT";
    return "NONE";
  }

  function circleViewer(circleId: string): Circle | undefined {
    return circles.get(circleId);
  }

  function activePolicy(circleId: string, memberId: string): Member["notification_policy"] | null {
    const m = members.get(key(circleId, memberId));
    return m && m.status === "active" ? m.notification_policy : null;
  }

  function personRow(viewerId: string, code: string): unknown {
    const targetId = visibleTarget(viewerId, code);
    if (targetId === null) return { found: false };
    const person = personOf(targetId)!;
    if (targetId === viewerId) {
      return { found: true, self: true, qr_token_version: person.qr_token_version };
    }
    const value = level(viewerId, targetId);
    if (value === "BLOCKED") {
      return {
        found: true,
        self: false,
        wasla_code: code,
        qr_token_version: person.qr_token_version,
        level: value,
        first_name: first(person.full_name),
      };
    }
    const mine = endorsements.get(key(viewerId, targetId));
    const endorsers = [...endorsements.values()]
      .filter((e) => {
        if (e.subject_user_id !== targetId) return false;
        if (e.endorser_user_id === viewerId) return false;
        if (e.endorser_revoked_at !== null) return false;
        if (e.subject_consented_at === null || e.subject_revoked_at !== null) return false;
        const endorser = people.get(e.endorser_user_id);
        if (!endorser || endorser.erased_at !== null || endorser.is_blocked) return false;
        if (!shareCircle(viewerId, e.endorser_user_id)) return false;
        const blockedEither =
          relationships.get(key(viewerId, e.endorser_user_id))?.state === "blocked" ||
          relationships.get(key(e.endorser_user_id, viewerId))?.state === "blocked";
        return !blockedEither;
      })
      .sort(
        (a, b) =>
          Date.parse(a.subject_consented_at!) - Date.parse(b.subject_consented_at!) ||
          byText(people.get(a.endorser_user_id)!.wasla_code, people.get(b.endorser_user_id)!.wasla_code),
      )
      .map((e) => ({ display_name: first(people.get(e.endorser_user_id)!.full_name) }));

    return {
      found: true,
      self: false,
      wasla_code: code,
      qr_token_version: person.qr_token_version,
      first_name: first(person.full_name),
      level: value,
      identity: { verified: person.identity_verified },
      endorsement: {
        opt_in_endorsed_by_viewer: mine !== undefined && mine.endorser_revoked_at === null,
        endorsed_by_circle_members: endorsers,
      },
      can_endorse:
        value === "CIRCLE_MEMBER" ||
        value === "VERIFIED_COUNTERPART" ||
        value === "ACTIVE_ENGAGEMENT",
    };
  }

  function overviewRow(viewerId: string): unknown {
    const codes = new Map<string, string>();
    for (const [code, id] of byCode) codes.set(id, code);

    const contacts = [...relationships.entries()]
      .filter(([k]) => k.startsWith(`${viewerId}|`))
      .map(([k, rel]) => {
        const counterpart = k.slice(viewerId.length + 1);
        const person = personOf(counterpart);
        const code = codes.get(counterpart);
        const blockedByThem = relationships.get(key(counterpart, viewerId))?.state === "blocked";
        if (!person || person.erased_at !== null || !code || blockedByThem) return null;
        return {
          wasla_code: code,
          first_name: first(person.full_name),
          state: rel.state,
          updated_at: rel.updated_at,
        };
      })
      .filter((row): row is NonNullable<typeof row> => row !== null)
      .sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at) || byText(a.wasla_code, b.wasla_code));

    const myCircles = [...circles.values()]
      .filter(
        (c) =>
          c.owner_user_id === viewerId ||
          members.get(key(c.id, viewerId))?.status === "active",
      )
      .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || byText(a.id, b.id))
      .map((c) => ({
        id: c.id,
        name: c.name,
        is_owner: c.owner_user_id === viewerId,
        active_members: [...members.values()].filter(
          (m) => m.circle_id === c.id && m.status === "active",
        ).length,
        pending_invites:
          c.owner_user_id === viewerId
            ? [...members.values()].filter(
                (m) =>
                  m.circle_id === c.id &&
                  m.status === "invited" &&
                  m.expires_at !== null &&
                  Date.parse(m.expires_at) > now().getTime(),
              ).length
            : null,
        created_at: c.created_at,
      }));

    const incoming = [...members.values()]
      .filter(
        (m) =>
          m.member_user_id === viewerId &&
          m.status === "invited" &&
          !m.hidden_from_member &&
          m.expires_at !== null &&
          Date.parse(m.expires_at) > now().getTime(),
      )
      .sort((a, b) => Date.parse(b.invited_at) - Date.parse(a.invited_at) || byText(a.circle_id, b.circle_id))
      .flatMap((m) => {
        const circle = circles.get(m.circle_id);
        const owner = circle ? personOf(circle.owner_user_id) : undefined;
        if (!circle || !owner || owner.erased_at !== null || owner.is_blocked) return [];
        return [
          {
            circle_id: circle.id,
            circle_name: circle.name,
            inviter_first_name: first(owner.full_name),
            note: m.note,
            expires_at: m.expires_at,
          },
        ];
      });

    const received = [...endorsements.values()]
      .filter((e) => e.subject_user_id === viewerId && e.endorser_revoked_at === null)
      .flatMap((e) => {
        const endorser = personOf(e.endorser_user_id);
        const code = codes.get(e.endorser_user_id);
        if (!endorser || endorser.erased_at !== null || !code) return [];
        return [
          {
            wasla_code: code,
            first_name: first(endorser.full_name),
            displayed: e.subject_consented_at !== null && e.subject_revoked_at === null,
            endorsed_at: e.endorser_consented_at,
          },
        ];
      })
      .sort((a, b) => Date.parse(b.endorsed_at) - Date.parse(a.endorsed_at) || byText(a.wasla_code, b.wasla_code));

    const given = [...endorsements.values()]
      .filter((e) => e.endorser_user_id === viewerId && e.endorser_revoked_at === null)
      .flatMap((e) => {
        const subject = personOf(e.subject_user_id);
        const code = codes.get(e.subject_user_id);
        if (!subject || subject.erased_at !== null || !code) return [];
        return [
          {
            wasla_code: code,
            first_name: first(subject.full_name),
            endorsed_at: e.endorser_consented_at,
          },
        ];
      })
      .sort((a, b) => Date.parse(b.endorsed_at) - Date.parse(a.endorsed_at) || byText(a.wasla_code, b.wasla_code));

    const invitesLast24h = consent.filter(
      (c) =>
        c.actor_user_id === viewerId &&
        c.action === "circle.invite" &&
        Date.parse(c.created_at) > now().getTime() - DAY,
    ).length;

    return {
      contacts,
      circles: myCircles,
      incoming_invites: incoming,
      endorsements_received: received,
      endorsements_given: given,
      limits: {
        circles_max: NETWORK_LIMITS.circlesPerOwner,
        members_per_circle_max: NETWORK_LIMITS.membersPerCircle,
        invites_per_day_max: NETWORK_LIMITS.invitesPerDay,
        circles_owned: [...circles.values()].filter((c) => c.owner_user_id === viewerId).length,
        invites_last_24h: invitesLast24h,
      },
    };
  }

  function circleRow(viewerId: string, circleId: string): unknown {
    const circle = circleViewer(circleId);
    if (!circle) return { found: false };
    const owner = circle.owner_user_id === viewerId;
    const policy = activePolicy(circleId, viewerId);
    if (!owner && policy === null) return { found: false };
    const list = [...members.values()]
      .filter((m) => {
        if (m.circle_id !== circleId) return false;
        if (m.status === "invited" && !(owner && m.expires_at !== null && Date.parse(m.expires_at) > now().getTime()))
          return false;
        if (relationships.get(key(m.member_user_id, viewerId))?.state === "blocked") return false;
        const person = personOf(m.member_user_id);
        return person !== undefined && person.erased_at === null;
      })
      .sort((a, b) => {
        if (a.status !== b.status) return a.status === "active" ? -1 : 1;
        const aj = a.joined_at === null ? Number.POSITIVE_INFINITY : Date.parse(a.joined_at);
        const bj = b.joined_at === null ? Number.POSITIVE_INFINITY : Date.parse(b.joined_at);
        if (aj !== bj) return aj < bj ? -1 : 1;
        return (
          Date.parse(a.invited_at) - Date.parse(b.invited_at) ||
          byText(personOf(a.member_user_id)!.wasla_code, personOf(b.member_user_id)!.wasla_code)
        );
      })
      .map((m) => {
        const person = personOf(m.member_user_id)!;
        return {
          wasla_code: person.wasla_code,
          first_name: first(person.full_name),
          status: m.status,
          expires_at: m.status === "invited" ? m.expires_at : null,
        };
      });
    return {
      found: true,
      circle: {
        id: circle.id,
        name: circle.name,
        is_owner: owner,
        owner_first_name: first(personOf(circle.owner_user_id)?.full_name ?? null),
        my_notification_policy: policy,
        members: list,
      },
    };
  }

  function outcome(value: NetworkCommandOutcome): Result<NetworkCommandOutcome, NetworkStoreFailure> {
    return ok(value);
  }
  const no = (reason: string): Result<NetworkCommandOutcome, NetworkStoreFailure> =>
    outcome({ ok: false, reason });

  function log(
    actor: string | null,
    action: string,
    subject: string | null = null,
    circleId: string | null = null,
  ): void {
    consent.push({
      circle_id: circleId,
      actor_user_id: actor,
      subject_user_id: subject,
      action,
      created_at: stamp(),
    });
  }

  return {
    person: async (viewerId, code) =>
      UUID.test(viewerId) ? ok(personRow(viewerId, code)) : err(FAILED),
    overview: async (viewerId) => (UUID.test(viewerId) ? ok(overviewRow(viewerId)) : err(FAILED)),
    me: async (viewerId) => {
      if (!UUID.test(viewerId)) return err(FAILED);
      const p = personOf(viewerId);
      if (!p || p.erased_at !== null || p.is_blocked) return ok({ found: false });
      return ok({
        found: true,
        wasla_code: p.wasla_code,
        full_name: p.full_name,
        identity_verified: p.identity_verified,
        qr_token_version: p.qr_token_version,
        identity_verification: verificationRow(p.identity_id),
      });
    },
    circle: async (viewerId, circleId) => {
      if (!UUID.test(viewerId)) return err(FAILED);
      if (!UUID.test(circleId)) return ok({ found: false });
      return ok(circleRow(viewerId, circleId));
    },
    command: async (viewerId, command: NetworkCommandName, args) => {
      if (!UUID.test(viewerId)) return err(FAILED);
      const me = personOf(viewerId);
      if (!me || me.erased_at !== null || me.is_blocked) return no("ACTOR_UNAVAILABLE");

      const code = typeof args.wasla_code === "string" ? args.wasla_code : null;
      let target: string | null = null;
      if (code !== null) {
        target = visibleTarget(viewerId, code);
        if (target === null) return no("NOT_FOUND");
        if (target === viewerId) return no("SELF");
      }

      const circleArg = typeof args.circle_id === "string" ? args.circle_id : null;
      let circle: Circle | undefined;
      if (circleArg !== null) {
        if (!UUID.test(circleArg)) return no("CIRCLE_NOT_FOUND");
        circle = circles.get(circleArg);
        if (!circle) return no("CIRCLE_NOT_FOUND");
      }

      switch (command) {
        case "relationship.set": {
          if (target === null) return no("INVALID");
          const state = args.state;
          if (state !== "none" && state !== "saved" && state !== "restricted" && state !== "blocked")
            return no("INVALID");
          if (state === "none") {
            relationships.delete(key(viewerId, target));
            log(viewerId, "relationship.cleared", target);
          } else {
            relationships.set(key(viewerId, target), { state, updated_at: stamp() });
            log(viewerId, `relationship.${state}`, target);
            if (state === "blocked") {
              for (const [k, m] of [...members.entries()]) {
                const c = circles.get(m.circle_id);
                if (!c) continue;
                const pair =
                  (c.owner_user_id === viewerId && m.member_user_id === target) ||
                  (c.owner_user_id === target && m.member_user_id === viewerId);
                if (pair) members.delete(k);
              }
              endorsements.delete(key(viewerId, target));
              endorsements.delete(key(target, viewerId));
            } else if (state === "restricted") {
              for (const [k, m] of members.entries()) {
                const c = circles.get(m.circle_id);
                if (
                  c &&
                  c.owner_user_id === target &&
                  m.member_user_id === viewerId &&
                  m.status === "invited"
                ) {
                  members.set(k, { ...m, hidden_from_member: true });
                }
              }
            }
          }
          return outcome({ ok: true, level: level(viewerId, target) });
        }

        case "circle.create": {
          const name = typeof args.name === "string" ? args.name.trim() : "";
          const owned = [...circles.values()].filter((c) => c.owner_user_id === viewerId).length;
          if (owned >= NETWORK_LIMITS.circlesPerOwner) return no("CIRCLE_LIMIT");
          const created: Circle = {
            id: newCircleId(),
            owner_user_id: viewerId,
            name,
            created_at: stamp(),
          };
          circles.set(created.id, created);
          log(viewerId, "circle.create", null, created.id);
          return outcome({ ok: true, circle_id: created.id });
        }

        case "circle.delete": {
          if (!circle || circle.owner_user_id !== viewerId) return no("CIRCLE_NOT_FOUND");
          log(viewerId, "circle.delete", null, circle.id);
          circles.delete(circle.id);
          for (const [k, m] of [...members.entries()]) {
            if (m.circle_id === circle.id) members.delete(k);
          }
          return outcome({ ok: true });
        }

        case "circle.invite": {
          if (!circle || circle.owner_user_id !== viewerId) return no("CIRCLE_NOT_FOUND");
          if (target === null) return no("INVALID");
          const value = level(viewerId, target);
          if (value === "BLOCKED" || value === "RESTRICTED") return no("NOT_ELIGIBLE");
          const existing = members.get(key(circle.id, target));
          if (existing?.status === "active") return no("ALREADY_MEMBER");
          if (
            existing?.status === "invited" &&
            existing.expires_at !== null &&
            Date.parse(existing.expires_at) > now().getTime()
          )
            return no("ALREADY_INVITED");
          const seats = [...members.values()].filter(
            (m) =>
              m.circle_id === circle.id &&
              (m.status === "active" ||
                (m.expires_at !== null && Date.parse(m.expires_at) > now().getTime())),
          ).length;
          if (seats >= NETWORK_LIMITS.membersPerCircle) return no("MEMBER_LIMIT");
          const daily = consent.filter(
            (c) =>
              c.actor_user_id === viewerId &&
              c.action === "circle.invite" &&
              Date.parse(c.created_at) > now().getTime() - DAY,
          ).length;
          if (daily >= NETWORK_LIMITS.invitesPerDay) return no("DAILY_INVITE_LIMIT");
          const hidden = relationships.get(key(target, viewerId))?.state === "restricted";
          const note = typeof args.note === "string" && args.note.trim() !== "" ? args.note.trim() : null;
          const invitedAt = now();
          const invite: Member = {
            circle_id: circle.id,
            member_user_id: target,
            status: "invited",
            invited_by_user_id: viewerId,
            note,
            hidden_from_member: hidden,
            invited_at: invitedAt.toISOString(),
            expires_at: new Date(
              invitedAt.getTime() + NETWORK_LIMITS.inviteTtlDays * DAY,
            ).toISOString(),
            joined_at: null,
            notification_policy: "all",
          };
          members.set(key(circle.id, target), invite);
          log(viewerId, "circle.invite", target, circle.id);
          return outcome({ ok: true });
        }

        case "circle.respond": {
          if (!circle) return no("CIRCLE_NOT_FOUND");
          const mine = members.get(key(circle.id, viewerId));
          const valid =
            mine !== undefined &&
            mine.status === "invited" &&
            !mine.hidden_from_member &&
            mine.expires_at !== null &&
            Date.parse(mine.expires_at) > now().getTime();
          if (!valid) return no("CIRCLE_NOT_FOUND");
          if (args.action === "accept") {
            members.set(key(circle.id, viewerId), {
              ...mine!,
              status: "active",
              joined_at: stamp(),
              expires_at: null,
            });
            log(viewerId, "circle.invite_accept", circle.owner_user_id, circle.id);
          } else if (args.action === "decline") {
            members.delete(key(circle.id, viewerId));
            log(viewerId, "circle.invite_decline", circle.owner_user_id, circle.id);
          } else {
            return no("INVALID");
          }
          return outcome({ ok: true });
        }

        case "circle.leave": {
          if (!circle) return no("CIRCLE_NOT_FOUND");
          const mine = members.get(key(circle.id, viewerId));
          if (!mine || mine.status !== "active") return no("CIRCLE_NOT_FOUND");
          members.delete(key(circle.id, viewerId));
          log(viewerId, "circle.leave", null, circle.id);
          return outcome({ ok: true });
        }

        case "circle.remove_member": {
          if (!circle || circle.owner_user_id !== viewerId) return no("CIRCLE_NOT_FOUND");
          if (target === null) return no("INVALID");
          if (!members.delete(key(circle.id, target))) return no("NOT_A_MEMBER");
          log(viewerId, "circle.member_remove", target, circle.id);
          return outcome({ ok: true });
        }

        case "circle.notification_policy": {
          if (!circle) return no("CIRCLE_NOT_FOUND");
          const policy = args.policy;
          if (policy !== "all" && policy !== "important" && policy !== "none")
            return no("INVALID");
          const mine = members.get(key(circle.id, viewerId));
          if (!mine || mine.status !== "active") return no("CIRCLE_NOT_FOUND");
          members.set(key(circle.id, viewerId), { ...mine, notification_policy: policy });
          log(viewerId, "circle.notification_policy", null, circle.id);
          return outcome({ ok: true });
        }

        case "endorsement.give": {
          if (target === null) return no("INVALID");
          const value = level(viewerId, target);
          if (
            value !== "CIRCLE_MEMBER" &&
            value !== "VERIFIED_COUNTERPART" &&
            value !== "ACTIVE_ENGAGEMENT"
          )
            return no("NOT_ELIGIBLE");
          if (relationships.get(key(target, viewerId))?.state === "restricted") {
            return outcome({ ok: true });
          }
          const k = key(viewerId, target);
          const existing = endorsements.get(k);
          const at = stamp();
          endorsements.set(k, {
            endorser_user_id: viewerId,
            subject_user_id: target,
            endorser_consented_at:
              existing && existing.endorser_revoked_at === null ? existing.endorser_consented_at : at,
            subject_consented_at:
              existing && existing.endorser_revoked_at === null ? existing.subject_consented_at : null,
            subject_revoked_at:
              existing && existing.endorser_revoked_at === null ? existing.subject_revoked_at : null,
            endorser_revoked_at: null,
            updated_at: at,
          });
          log(viewerId, "endorsement.give", target);
          return outcome({ ok: true });
        }

        case "endorsement.revoke": {
          if (target === null) return no("INVALID");
          const existing = endorsements.get(key(viewerId, target));
          if (existing && existing.endorser_revoked_at === null) {
            endorsements.set(key(viewerId, target), {
              ...existing,
              endorser_revoked_at: stamp(),
              updated_at: stamp(),
            });
            log(viewerId, "endorsement.revoke", target);
          }
          return outcome({ ok: true });
        }

        case "endorsement.display":
        case "endorsement.hide": {
          if (target === null) return no("INVALID");
          // صاحبُ الملفِّ يوافق على تزكيةِ `target` له؛ الصفُّ مفتاحُه (المزكّي، صاحبُ الملفّ).
          const k = key(target, viewerId);
          const existing = endorsements.get(k);
          if (!existing || existing.endorser_revoked_at !== null)
            return no("ENDORSEMENT_NOT_FOUND");
          endorsements.set(k, {
            ...existing,
            subject_consented_at:
              command === "endorsement.display" ? stamp() : existing.subject_consented_at,
            subject_revoked_at: command === "endorsement.display" ? null : stamp(),
            updated_at: stamp(),
          });
          log(viewerId, command, target);
          return outcome({ ok: true });
        }

        case "card.rotate_qr": {
          people.set(viewerId, { ...me, qr_token_version: me.qr_token_version + 1 });
          log(viewerId, "card.rotate_qr");
          return outcome({ ok: true });
        }

        default:
          return no("INVALID");
      }
    },

    applyIdentityVerified: async (fact: IdentityVerifiedFact) => {
      if (failWrite) {
        failWrite = false;
        return { ok: false as const, error: "unavailable" as const };
      }
      const seen = inbox.get(fact.event_id);
      if (seen !== undefined) {
        return seen.body_sha256 === fact.body_sha256
          ? { ok: true as const, value: "duplicate" as const }
          : { ok: false as const, error: "conflict" as const };
      }
      const current = verifications.get(fact.identity_id);
      const stale = current !== undefined && Date.parse(current.source_occurred_at) > Date.parse(fact.occurred_at);
      inbox.set(fact.event_id, { event_id: fact.event_id, outcome: stale ? "stale" : "applied", body_sha256: fact.body_sha256 });
      if (stale) return { ok: true as const, value: "stale" as const };
      verifications.set(fact.identity_id, {
        identity_id: fact.identity_id,
        principal_id: fact.principal_id,
        status: "verified",
        channel_type: fact.channel_type,
        verified_at: fact.verified_at,
        source_event_id: fact.event_id,
        source_occurred_at: fact.occurred_at,
      });
      const person = people.get(fact.identity_id);
      if (person !== undefined) people.set(fact.identity_id, { ...person, identity_verified: true });
      return { ok: true as const, value: "applied" as const };
    },
    verificationOf: (identityId) => verifications.get(identityId.toLowerCase()),
    inboundEvents: () => [...inbox.values()],
    failNextWrite: () => {
      failWrite = true;
    },

    // ── TR-8: الحساباتُ الأصيلةُ (نظيرُ جداولِ `0004` في الذاكرة) ──────────────────────────────
    register: async ({ account, displayName, at, audit }) => {
      if (accountIdByEmail.has(account.email)) return ok("email_taken");
      // نظيرُ المعاملةِ في `pg.ts`: الحسابُ وشخصُه معاً، أو لا شيء.
      let code: string | null = null;
      for (let attempt = 0; attempt < 10 && code === null; attempt += 1) {
        const candidate = waslaCodeFromBytes(codeBytes());
        if (!byCode.has(candidate) && !tombstones.has(candidate)) code = candidate;
      }
      if (code === null || people.has(account.account_id)) return err(ACCOUNT_FAILED);
      accounts.set(account.account_id, account);
      accountIdByEmail.set(account.email, account.account_id);
      people.set(account.account_id, {
        identity_id: account.account_id,
        wasla_code: code,
        full_name: displayName,
        qr_token_version: 1,
        identity_verified: false,
        erased_at: null,
        is_blocked: false,
        is_staff: false,
      });
      byCode.set(code, account.account_id);
      recordAudit(audit, at.toISOString());
      return ok({ wasla_code: code });
    },
    sessionsOf: async (accountId, at) =>
      ok(
        [...sessions.values()]
          .filter((s) => s.account_id === accountId && s.revoked_at === null && Date.parse(s.expires_at) > at.getTime())
          .sort((a, b) => (a.created_at === b.created_at ? byText(a.session_id, b.session_id) : a.created_at < b.created_at ? 1 : -1)),
      ),
    revokeSessionById: async ({ accountId, sessionId, at, audit }) => {
      const session = sessions.get(sessionId);
      if (session === undefined || session.account_id !== accountId || session.revoked_at !== null) return ok(false);
      if (Date.parse(session.expires_at) <= at.getTime()) return ok(false);
      sessions.set(sessionId, { ...session, revoked_at: at.toISOString() });
      recordAudit(audit, at.toISOString());
      return ok(true);
    },
    revokeSessions: async ({ accountId, exceptSessionId, at, audit }) => {
      let count = 0;
      for (const [id, session] of [...sessions.entries()]) {
        if (session.account_id !== accountId || session.revoked_at !== null || id === exceptSessionId) continue;
        sessions.set(id, { ...session, revoked_at: at.toISOString() });
        count += 1;
      }
      recordAudit({ ...audit, detail: `revoked=${count}` }, at.toISOString());
      return ok(count);
    },
    changePassword: async ({ accountId, passwordHash, keepSessionId, at, audit }) => {
      const account = accounts.get(accountId);
      if (account === undefined) return ok(false);
      accounts.set(accountId, { ...account, password_hash: passwordHash, updated_at: at.toISOString() });
      dropRecoveryTokens(accountId, at);
      for (const [id, session] of [...sessions.entries()]) {
        if (session.account_id === accountId && session.revoked_at === null && id !== keepSessionId) {
          sessions.set(id, { ...session, revoked_at: at.toISOString() });
        }
      }
      recordAudit(audit, at.toISOString());
      return ok(true);
    },
    listAccounts: async ({ limit, afterEmail }) =>
      ok(
        [...accounts.values()]
          .filter((a) => afterEmail === null || a.email > afterEmail)
          .sort((a, b) => byText(a.email, b.email))
          .slice(0, limit),
      ),
    bootstrapAdmin: async ({ email, at }) => {
      const id = accountIdByEmail.get(email);
      const account = id === undefined ? undefined : accounts.get(id);
      if (account === undefined) return ok("not_found");
      if ([...accounts.values()].some((a) => a.role === "admin" && a.status === "active")) return ok("admin_exists");
      if (account.status !== "active") return ok("not_active");
      accounts.set(account.account_id, { ...account, role: "admin", updated_at: at.toISOString() });
      recordAudit(
        { event: "account.bootstrap_admin", account_id: account.account_id, actor_account_id: null, detail: "first_admin" },
        at.toISOString(),
      );
      return ok("promoted");
    },
    accountByEmail: async (email) => {
      const id = accountIdByEmail.get(email);
      return ok(id === undefined ? null : accounts.get(id) ?? null);
    },
    accountById: async (accountId) => ok(accounts.get(accountId) ?? null),
    sessionByTokenHash: async (tokenHash, at) => {
      const session = [...sessions.values()].find((s) => s.token_hash === tokenHash);
      if (session === undefined) return ok(null);
      if (session.revoked_at !== null || Date.parse(session.expires_at) <= at.getTime()) return ok(null);
      const account = accounts.get(session.account_id);
      return ok(account === undefined ? null : { session, account });
    },
    issueSession: async ({ session, at, audit }) => {
      sessions.set(session.session_id, session);
      recordAudit(audit, at.toISOString());
      return ok(undefined);
    },
    revokeSession: async ({ tokenHash, at, audit }) => {
      const session = [...sessions.values()].find((s) => s.token_hash === tokenHash);
      if (session === undefined) return ok(false);
      // جلسةٌ مُبطَلةٌ سابقاً ليست جلسةً أُبطلَت الآن: `false` كي يميّزَ المنطقُ بينهما.
      if (session.revoked_at !== null) return ok(false);
      sessions.set(session.session_id, { ...session, revoked_at: at.toISOString() });
      recordAudit(
        { ...audit, account_id: session.account_id },
        at.toISOString(),
      );
      return ok(true);
    },
    recordAttempt: async ({ scope, keyHash, accountId, result, at, audit }) => {
      attempts.push({
        attempt_id: attempts.length + 1,
        scope,
        key_hash: keyHash,
        account_id: accountId,
        result,
        created_at: at.toISOString(),
      });
      recordAudit(audit, at.toISOString());
      return ok(undefined);
    },
    attemptCount: async ({ scope, keyHash, since, result }) =>
      ok(
        attempts.filter(
          (a) =>
            a.scope === scope &&
            a.key_hash === keyHash &&
            Date.parse(a.created_at) >= since.getTime() &&
            (result === undefined || a.result === result),
        ).length,
      ),
    // Node يُنفّذُ هذا الجسمَ بلا انقطاعٍ بينَ العدِّ والإدراج: ذرّيٌّ في الذاكرة بلا قفل.
    admitAttempt: async ({ scope, keyHash, since, limit, countResult, at, blockedAudit }) => {
      const counted = attempts.filter(
        (a) =>
          a.scope === scope &&
          a.key_hash === keyHash &&
          Date.parse(a.created_at) >= since.getTime() &&
          (countResult === undefined ? a.result !== "blocked" : a.result === countResult),
      ).length;
      const attempt_id = attempts.length + 1;
      if (counted >= limit) {
        attempts.push({ attempt_id, scope, key_hash: keyHash, account_id: null, result: "blocked", created_at: at.toISOString() });
        recordAudit(blockedAudit, at.toISOString());
        return ok({ admitted: false as const });
      }
      attempts.push({ attempt_id, scope, key_hash: keyHash, account_id: null, result: "failed", created_at: at.toISOString() });
      return ok({ admitted: true as const, attemptId: attempt_id });
    },
    settleAttempt: async ({ attemptId, result, accountId, at, audit }) => {
      const index = attempts.findIndex((a) => a.attempt_id === attemptId);
      if (index < 0) return err(ACCOUNT_FAILED);
      attempts[index] = { ...attempts[index]!, result, account_id: accountId };
      if (audit !== null) recordAudit(audit, at.toISOString());
      return ok(undefined);
    },
    requestRecovery: async ({ token, at, audit }) => {
      recoveryTokens.set(token.token_hash, { ...token, used_at: null });
      recordAudit(audit, at.toISOString());
      return ok(undefined);
    },
    completeRecovery: async ({ tokenHash, passwordHash, at, audit }) => {
      const token = recoveryTokens.get(tokenHash);
      if (token === undefined || token.used_at !== null || Date.parse(token.expires_at) <= at.getTime()) {
        return ok(null);
      }
      const account = accounts.get(token.account_id);
      if (account === undefined) return ok(null);
      recoveryTokens.set(tokenHash, { ...token, used_at: at.toISOString() });
      if (account.status !== "active") return ok(null);
      dropRecoveryTokens(account.account_id, at);
      accounts.set(account.account_id, {
        ...account,
        password_hash: passwordHash,
        updated_at: at.toISOString(),
      });
      for (const [id, session] of [...sessions.entries()]) {
        if (session.account_id === account.account_id && session.revoked_at === null) {
          sessions.set(id, { ...session, revoked_at: at.toISOString() });
        }
      }
      recordAudit({ ...audit, account_id: account.account_id, actor_account_id: null }, at.toISOString());
      return ok(account.account_id);
    },
    updateAccount: async ({ accountId, status, role, at, audit }) => {
      const account = accounts.get(accountId);
      if (account === undefined) return ok(null);
      const updated: AccountRecord = {
        ...account,
        ...(status !== undefined ? { status } : {}),
        ...(role !== undefined ? { role } : {}),
        updated_at: at.toISOString(),
      };
      accounts.set(accountId, updated);
      if (status === "suspended") {
        // مثلُ PostgreSQL (F-T01): الإيقافُ يُسقِطُ الجلساتِ ورموزَ الاستعادةِ القائمة.
        dropRecoveryTokens(accountId, at);
        for (const [id, session] of [...sessions.entries()]) {
          if (session.account_id === accountId && session.revoked_at === null) {
            sessions.set(id, { ...session, revoked_at: at.toISOString() });
          }
        }
      }
      recordAudit(audit, at.toISOString());
      return ok(updated);
    },
    auditEntries: async (accountId, page) => {
      const sorted = accountAudit
        .filter((entry) => accountId === undefined || entry.account_id === accountId)
        .filter((entry) => page === undefined || page.afterId === null || entry.id > page.afterId)
        .slice()
        .sort((a, b) => a.id - b.id);
      return ok(page === undefined ? sorted : sorted.slice(0, page.limit));
    },

    enroll: async (input) => {
      // تصادمُ ٤٠ بتّاً نادر؛ وعشرُ محاولاتٍ ثمّ عطلٌ صريحٌ لا رمزٌ مكرَّر.
      for (let attempt = 0; attempt < 10; attempt += 1) {
        const code = waslaCodeFromBytes(codeBytes());
        if (byCode.has(code) || tombstones.has(code)) continue;
        const identity_id = randomUUID();
        people.set(identity_id, {
          identity_id,
          wasla_code: code,
          full_name: input.display_name,
          qr_token_version: 1,
          identity_verified: input.identity_verified,
          erased_at: null,
          is_blocked: false,
          is_staff: false,
        });
        byCode.set(code, identity_id);
        return ok({ identity_id, wasla_code: code });
      }
      return err({ code: "ENROLLMENT_FAILED" as const });
    },
    seedTombstone: (code) => {
      tombstones.add(code);
    },
    seedPerson: (person) => {
      // نظيرُ المشغّلِ في `0003`: شخصٌ يصلُ بعدَ حدثِ توثيقِه يأخذُ الحالةَ الدائمة.
      const verified = verifications.get(person.identity_id)?.status === "verified";
      people.set(person.identity_id, verified ? { ...person, identity_verified: true } : person);
      byCode.set(person.wasla_code, person.identity_id);
    },
    seedEngagement: (engagement) => {
      engagements.push(engagement);
    },
    personByCode: (code) => {
      const id = byCode.get(code);
      return id ? people.get(id) : undefined;
    },
    relationshipState: (owner, counterpart) =>
      relationships.get(key(owner, counterpart))?.state ?? null,
    consentLog: () => consent,
    membersOf: (circleId) =>
      [...members.values()].filter((m) => m.circle_id === circleId),
    circlesOf: (owner) => [...circles.values()].filter((c) => c.owner_user_id === owner),
  };
}

export const RELATIONSHIP_LEVEL_LIST = RELATIONSHIP_LEVELS;
