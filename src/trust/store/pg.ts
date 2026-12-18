/**
 * الغرض: مخزنُ شبكةِ الثقةِ على PostgreSQL — القواعدُ نفسُها التي يحكمُها مخزنُ الذاكرة
 *   (`memory.ts`)، بعباراتٍ مباشرةٍ على جداولِ `migrations/`.
 * الحالة: منفَّذ (TR-3). يحلُّ محلَّ المحوّلِ الموروثِ الذي كانَ ينادي دوالَّ `network_*` غيرَ
 *   موجودة (HANDOVER_AUDIT H-1).
 * ينتمي إلى: trust/store
 *
 * ## الذرّيةُ والتزامن
 *
 * كلُّ نداءٍ معاملةٌ واحدة: الأوامرُ `begin … commit` وتبدأُ بـ`pg_advisory_xact_lock` على الفاعل،
 * فلا يتجاوزُ أمرانِ متزامنانِ من الشخصِ نفسِه حدَّ الدوائرِ أو المقاعدِ أو الدعواتِ اليوميّة (كلُّها
 * حصصٌ لا يكتبُها إلّا الفاعلُ نفسُه: المالكُ وحدَه يدعو). والقراءاتُ معاملةٌ `read only` بلقطةٍ
 * واحدة (`repeatable read`) كي لا تخلطَ البطاقةُ حالتين. أيُّ خطأٍ يُرجِعُ المعاملةَ ويعودُ
 * `NETWORK_STORE_FAILED` — لا نجاحَ جزئيّ.
 *
 * ## الحكَم
 *
 * `tests/conformance/*.ts` مجموعةٌ واحدةٌ تُشغَّلُ على المخزنين؛ فإنِ اختلفا فالمجموعةُ هي الحكم.
 * الساعةُ تُحقَنُ (`now`) وتُمرَّرُ معاملاً لكلِّ عبارةٍ — لا `now()` من القاعدة — كي تكونَ الاختباراتُ
 * حاسمةً على المخزنينِ معاً.
 *
 * ## No Block Oracle
 *
 * «غيرُ موجود» و«محجوب» و«ممحوّ» و«طاقم» و«حظرَك» عبارةٌ واحدةٌ بعينِها (`VISIBLE_TARGET`)
 * تُعيدُ صفّاً أو لا شيء؛ فالمسارُ بعدَها واحدٌ في كلِّ تلك الحالات.
 */

import { randomBytes, randomUUID } from "node:crypto";
import { err, ok, type Result } from "../../domain/result.js";
import { WASLA_CODE_RANDOM_BYTES, waslaCodeFromBytes } from "../../domain/wasla-code.js";
import type {
  NetworkCommandName,
  NetworkCommandOutcome,
  NetworkStoreFailure,
  RelationshipLevel,
  TrustNetworkStore,
} from "../contracts.js";
import { NETWORK_LIMITS } from "../contracts.js";
import type { DevEnrollment } from "../enrollment.js";
import type { IdentityVerificationSink, IdentityVerifiedFact } from "../../events/core-identity.js";
import type {
  AccountRecord,
  AccountRole,
  AccountStatus,
  AccountStore,
  AccountStoreFailure,
  AuditEntryInput,
  AuditRecord,
  RecoveryRecord,
  SessionRecord,
} from "../accounts.js";
import type { PgClient, PgPool } from "./db.js";

const FAILED: NetworkStoreFailure = { code: "NETWORK_STORE_FAILED" };
const ACCOUNT_FAILED: AccountStoreFailure = { code: "ACCOUNT_STORE_FAILED" };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface PgTrustStoreOptions {
  readonly now?: () => Date;
  readonly newCircleId?: () => string;
  readonly codeBytes?: () => Uint8Array;
}

export interface PgTrustStore extends TrustNetworkStore, DevEnrollment, IdentityVerificationSink, AccountStore {}

/** عبارةٌ واحدةٌ لكلِّ أسبابِ الإخفاء — انظر رأسَ الملفّ. `$1` السائل، `$2` الرمز. */
export const VISIBLE_TARGET = `
  select p.identity_id::text as id
    from trust_person p
   where p.wasla_code = $2
     and p.erased_at is null and not p.is_blocked and not p.is_staff
     and not exists (
       select 1 from network_relationships r
        where r.owner_identity_id = p.identity_id and r.counterpart_identity_id = $1::uuid
          and r.state = 'blocked')`;

/** عضويّةٌ نشطةٌ مشتركة بينَ تعبيرَين (`a`، `b`) — نظيرُ `shareCircle` في `memory.ts`. */
function shares(a: string, b: string): string {
  return `(
    ${a} = ${b}
    or exists (
      select 1 from circles c join circle_members m on m.circle_id = c.id and m.status = 'active'
       where (c.owner_identity_id = ${a} and m.member_identity_id = ${b})
          or (c.owner_identity_id = ${b} and m.member_identity_id = ${a}))
    or exists (
      select 1 from circle_members m1 join circle_members m2 on m2.circle_id = m1.circle_id
       where m1.member_identity_id = ${a} and m1.status = 'active'
         and m2.member_identity_id = ${b} and m2.status = 'active'))`;
}

/** كلُّ ما يحتاجُه حسابُ المستوى في عبارةٍ واحدة. `$1` السائل، `$2` الهدف، `$3` الآن. */
const LEVEL_FACTS = `
  select
    (select state from network_relationships
      where owner_identity_id = $1::uuid and counterpart_identity_id = $2::uuid) as state,
    (select coalesce(sum(completed), 0)::int from trust_engagement
      where (a_identity_id = $1::uuid and b_identity_id = $2::uuid)
         or (a_identity_id = $2::uuid and b_identity_id = $1::uuid)) as completed,
    (select coalesce(sum(active), 0)::int from trust_engagement
      where (a_identity_id = $1::uuid and b_identity_id = $2::uuid)
         or (a_identity_id = $2::uuid and b_identity_id = $1::uuid)) as active,
    ${shares("$1::uuid", "$2::uuid")} as shared,
    exists (
      select 1 from circle_members m join circles c on c.id = m.circle_id
       where m.status = 'invited' and m.expires_at > $3::timestamptz
         and ((c.owner_identity_id = $1::uuid and m.member_identity_id = $2::uuid)
           or (c.owner_identity_id = $2::uuid and m.member_identity_id = $1::uuid
               and not m.hidden_from_member))) as pending`;

interface LevelFacts {
  state: string | null;
  completed: number;
  active: number;
  shared: boolean;
  pending: boolean;
}

function levelFrom(f: LevelFacts): RelationshipLevel | "NONE" {
  if (f.state === "blocked") return "BLOCKED";
  if (f.state === "restricted") return "RESTRICTED";
  if (f.active > 0) return "ACTIVE_ENGAGEMENT";
  if (f.shared) return "CIRCLE_MEMBER";
  if (f.completed > 0) return "VERIFIED_COUNTERPART";
  if (f.pending) return "REQUEST_PENDING";
  if (f.state === "saved") return "SAVED_CONTACT";
  return "NONE";
}

function first(fullName: string | null): string | null {
  if (typeof fullName !== "string") return null;
  const word = fullName.trim().split(/\s+/u)[0] ?? "";
  return word.length === 0 ? null : Array.from(word).slice(0, 40).join("");
}

function iso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return (value instanceof Date ? value : new Date(String(value))).toISOString();
}

const ENDORSE_ELIGIBLE = new Set(["CIRCLE_MEMBER", "VERIFIED_COUNTERPART", "ACTIVE_ENGAGEMENT"]);

interface AccountRow {
  account_id: string;
  email: string;
  password_hash: string;
  role: string;
  status: string;
  created_at: Date;
  updated_at: Date;
}

function accountFrom(row: AccountRow): AccountRecord {
  return {
    account_id: row.account_id,
    email: row.email,
    password_hash: row.password_hash,
    role: row.role as AccountRole,
    status: row.status as AccountStatus,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}

interface SessionRow {
  session_id: string;
  account_id: string;
  token_hash: string;
  created_at: Date;
  expires_at: Date;
  revoked_at: Date | null;
}

function sessionFrom(row: SessionRow): SessionRecord {
  return {
    session_id: row.session_id,
    account_id: row.account_id,
    token_hash: row.token_hash,
    created_at: row.created_at.toISOString(),
    expires_at: row.expires_at.toISOString(),
    revoked_at: row.revoked_at === null ? null : row.revoked_at.toISOString(),
  };
}

async function writeAudit(c: PgClient, at: Date, entry: AuditEntryInput): Promise<void> {
  await c.query(
    `insert into trust_account_audit (account_id, actor_account_id, event, detail, created_at)
     values ($1::uuid, $2::uuid, $3, $4, $5::timestamptz)`,
    [entry.account_id, entry.actor_account_id, entry.event, entry.detail, at],
  );
}

export function createPgTrustStore(pool: PgPool, options: PgTrustStoreOptions = {}): PgTrustStore {
  const now = options.now ?? (() => new Date());
  const newCircleId = options.newCircleId ?? (() => randomUUID());
  const codeBytes = options.codeBytes ?? (() => randomBytes(WASLA_CODE_RANDOM_BYTES));

  /** معاملةٌ واحدةٌ لكلِّ نداء؛ أيُّ رميٍ يُرجِعُها ويعودُ عطلاً. */
  async function tx<T>(
    mode: "read" | "write",
    lockOn: string | null,
    work: (c: PgClient, at: Date) => Promise<T>,
  ): Promise<Result<T, NetworkStoreFailure>> {
    let client: PgClient;
    try {
      client = await pool.connect();
    } catch {
      return err(FAILED);
    }
    try {
      await client.query(
        mode === "read" ? "begin isolation level repeatable read read only" : "begin",
      );
      if (lockOn !== null) {
        await client.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [
          `trust:actor:${lockOn}`,
        ]);
      }
      const value = await work(client, now());
      await client.query("commit");
      client.release();
      return ok(value);
    } catch (error) {
      try {
        await client.query("rollback");
        client.release();
      } catch {
        client.release(true);
      }
      void error;
      return err(FAILED);
    }
  }

  async function visibleTarget(c: PgClient, viewerId: string, code: string): Promise<string | null> {
    const { rows } = await c.query<{ id: string }>(VISIBLE_TARGET, [viewerId, code]);
    return rows[0]?.id ?? null;
  }

  async function level(c: PgClient, viewerId: string, targetId: string, at: Date) {
    const { rows } = await c.query<LevelFacts>(LEVEL_FACTS, [viewerId, targetId, at]);
    return levelFrom(rows[0]!);
  }

  async function log(
    c: PgClient,
    at: Date,
    actor: string,
    action: string,
    subject: string | null = null,
    circleId: string | null = null,
  ): Promise<void> {
    await c.query(
      `insert into circle_consent_log (circle_id, actor_identity_id, subject_identity_id, action, created_at)
       values ($1::uuid, $2::uuid, $3::uuid, $4, $5::timestamptz)`,
      [circleId, actor, subject, action, at],
    );
  }

  async function personRow(c: PgClient, viewerId: string, code: string, at: Date): Promise<unknown> {
    const targetId = await visibleTarget(c, viewerId, code);
    if (targetId === null) return { found: false };
    const { rows } = await c.query<{
      full_name: string | null;
      qr_token_version: number;
      identity_verified: boolean;
    }>(
      "select full_name, qr_token_version, identity_verified from trust_person where identity_id = $1::uuid",
      [targetId],
    );
    const person = rows[0]!;
    if (targetId === viewerId) {
      return { found: true, self: true, qr_token_version: person.qr_token_version };
    }
    const value = await level(c, viewerId, targetId, at);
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
    const mine = await c.query<{ revoked: boolean }>(
      `select endorser_revoked_at is not null as revoked from network_endorsements
        where endorser_identity_id = $1::uuid and subject_identity_id = $2::uuid`,
      [viewerId, targetId],
    );
    const endorsers = await c.query<{ full_name: string | null }>(
      `select p.full_name
         from network_endorsements e
         join trust_person p on p.identity_id = e.endorser_identity_id
        where e.subject_identity_id = $2::uuid
          and e.endorser_identity_id <> $1::uuid
          and e.endorser_revoked_at is null
          and e.subject_consented_at is not null and e.subject_revoked_at is null
          and p.erased_at is null and not p.is_blocked
          and ${shares("$1::uuid", "e.endorser_identity_id")}
          and not exists (
            select 1 from network_relationships r
             where r.state = 'blocked'
               and ((r.owner_identity_id = $1::uuid and r.counterpart_identity_id = e.endorser_identity_id)
                 or (r.owner_identity_id = e.endorser_identity_id and r.counterpart_identity_id = $1::uuid)))
        order by e.subject_consented_at, p.wasla_code collate "C"`,
      [viewerId, targetId],
    );
    return {
      found: true,
      self: false,
      wasla_code: code,
      qr_token_version: person.qr_token_version,
      first_name: first(person.full_name),
      level: value,
      identity: { verified: person.identity_verified },
      endorsement: {
        opt_in_endorsed_by_viewer: mine.rows[0] !== undefined && !mine.rows[0].revoked,
        endorsed_by_circle_members: endorsers.rows.map((e) => ({ display_name: first(e.full_name) })),
      },
      can_endorse: ENDORSE_ELIGIBLE.has(value),
    };
  }

  async function overviewRow(c: PgClient, viewerId: string, at: Date): Promise<unknown> {
    const contacts = await c.query<{
      wasla_code: string;
      full_name: string | null;
      state: string;
      updated_at: Date;
    }>(
      `select p.wasla_code, p.full_name, r.state, r.updated_at
         from network_relationships r
         join trust_person p on p.identity_id = r.counterpart_identity_id
        where r.owner_identity_id = $1::uuid and p.erased_at is null
          and not exists (
            select 1 from network_relationships b
             where b.owner_identity_id = r.counterpart_identity_id
               and b.counterpart_identity_id = $1::uuid and b.state = 'blocked')
        order by r.updated_at desc, p.wasla_code collate "C"`,
      [viewerId],
    );
    const circles = await c.query<{
      id: string;
      name: string;
      is_owner: boolean;
      active_members: number;
      pending_invites: number | null;
      created_at: Date;
    }>(
      `select c.id::text as id, c.name, c.owner_identity_id = $1::uuid as is_owner, c.created_at,
              (select count(*)::int from circle_members m
                where m.circle_id = c.id and m.status = 'active') as active_members,
              case when c.owner_identity_id = $1::uuid then
                (select count(*)::int from circle_members m
                  where m.circle_id = c.id and m.status = 'invited' and m.expires_at > $2::timestamptz)
              end as pending_invites
         from circles c
        where c.owner_identity_id = $1::uuid
           or exists (select 1 from circle_members m
                       where m.circle_id = c.id and m.member_identity_id = $1::uuid and m.status = 'active')
        order by c.created_at, c.id::text collate "C"`,
      [viewerId, at],
    );
    const incoming = await c.query<{
      circle_id: string;
      circle_name: string;
      owner_name: string | null;
      note: string | null;
      expires_at: Date;
    }>(
      `select c.id::text as circle_id, c.name as circle_name, o.full_name as owner_name, m.note, m.expires_at
         from circle_members m
         join circles c on c.id = m.circle_id
         join trust_person o on o.identity_id = c.owner_identity_id
        where m.member_identity_id = $1::uuid and m.status = 'invited' and not m.hidden_from_member
          and m.expires_at > $2::timestamptz and o.erased_at is null and not o.is_blocked
        order by m.invited_at desc, c.id::text collate "C"`,
      [viewerId, at],
    );
    const received = await c.query<{
      wasla_code: string;
      full_name: string | null;
      displayed: boolean;
      endorsed_at: Date;
    }>(
      `select p.wasla_code, p.full_name,
              (e.subject_consented_at is not null and e.subject_revoked_at is null) as displayed,
              e.endorser_consented_at as endorsed_at
         from network_endorsements e
         join trust_person p on p.identity_id = e.endorser_identity_id
        where e.subject_identity_id = $1::uuid and e.endorser_revoked_at is null and p.erased_at is null
        order by e.endorser_consented_at desc, p.wasla_code collate "C"`,
      [viewerId],
    );
    const given = await c.query<{ wasla_code: string; full_name: string | null; endorsed_at: Date }>(
      `select p.wasla_code, p.full_name, e.endorser_consented_at as endorsed_at
         from network_endorsements e
         join trust_person p on p.identity_id = e.subject_identity_id
        where e.endorser_identity_id = $1::uuid and e.endorser_revoked_at is null and p.erased_at is null
        order by e.endorser_consented_at desc, p.wasla_code collate "C"`,
      [viewerId],
    );
    const counts = await c.query<{ owned: number; invites: number }>(
      `select (select count(*)::int from circles where owner_identity_id = $1::uuid) as owned,
              (select count(*)::int from circle_consent_log
                where actor_identity_id = $1::uuid and action = 'circle.invite'
                  and created_at > $2::timestamptz) as invites`,
      [viewerId, new Date(at.getTime() - DAY_MS)],
    );
    return {
      contacts: contacts.rows.map((r) => ({
        wasla_code: r.wasla_code,
        first_name: first(r.full_name),
        state: r.state,
        updated_at: iso(r.updated_at),
      })),
      circles: circles.rows.map((r) => ({
        id: r.id,
        name: r.name,
        is_owner: r.is_owner,
        active_members: r.active_members,
        pending_invites: r.pending_invites,
        created_at: iso(r.created_at),
      })),
      incoming_invites: incoming.rows.map((r) => ({
        circle_id: r.circle_id,
        circle_name: r.circle_name,
        inviter_first_name: first(r.owner_name),
        note: r.note,
        expires_at: iso(r.expires_at),
      })),
      endorsements_received: received.rows.map((r) => ({
        wasla_code: r.wasla_code,
        first_name: first(r.full_name),
        displayed: r.displayed,
        endorsed_at: iso(r.endorsed_at),
      })),
      endorsements_given: given.rows.map((r) => ({
        wasla_code: r.wasla_code,
        first_name: first(r.full_name),
        endorsed_at: iso(r.endorsed_at),
      })),
      limits: {
        circles_max: NETWORK_LIMITS.circlesPerOwner,
        members_per_circle_max: NETWORK_LIMITS.membersPerCircle,
        invites_per_day_max: NETWORK_LIMITS.invitesPerDay,
        circles_owned: counts.rows[0]!.owned,
        invites_last_24h: counts.rows[0]!.invites,
      },
    };
  }

  async function circleRow(c: PgClient, viewerId: string, circleId: string, at: Date): Promise<unknown> {
    const head = await c.query<{
      id: string;
      name: string;
      owner: boolean;
      owner_name: string | null;
      policy: string | null;
    }>(
      `select c.id::text as id, c.name, c.owner_identity_id = $1::uuid as owner, o.full_name as owner_name,
              (select m.notification_policy from circle_members m
                where m.circle_id = c.id and m.member_identity_id = $1::uuid and m.status = 'active') as policy
         from circles c left join trust_person o on o.identity_id = c.owner_identity_id
        where c.id = $2::uuid`,
      [viewerId, circleId],
    );
    const circle = head.rows[0];
    if (!circle) return { found: false };
    if (!circle.owner && circle.policy === null) return { found: false };
    const members = await c.query<{
      wasla_code: string;
      full_name: string | null;
      status: "invited" | "active";
      expires_at: Date | null;
    }>(
      `select p.wasla_code, p.full_name, m.status, m.expires_at
         from circle_members m
         join trust_person p on p.identity_id = m.member_identity_id
        where m.circle_id = $2::uuid and p.erased_at is null
          and (m.status = 'active' or ($3::boolean and m.expires_at > $4::timestamptz))
          and not exists (
            select 1 from network_relationships r
             where r.owner_identity_id = m.member_identity_id and r.counterpart_identity_id = $1::uuid
               and r.state = 'blocked')
        order by (m.status = 'active') desc, m.joined_at asc nulls last, m.invited_at, p.wasla_code collate "C"`,
      [viewerId, circleId, circle.owner, at],
    );
    return {
      found: true,
      circle: {
        id: circle.id,
        name: circle.name,
        is_owner: circle.owner,
        owner_first_name: first(circle.owner_name),
        my_notification_policy: circle.policy,
        members: members.rows.map((m) => ({
          wasla_code: m.wasla_code,
          first_name: first(m.full_name),
          status: m.status,
          expires_at: m.status === "invited" ? iso(m.expires_at) : null,
        })),
      },
    };
  }

  const no = (reason: string): NetworkCommandOutcome => ({ ok: false, reason });

  async function runCommand(
    c: PgClient,
    viewerId: string,
    command: NetworkCommandName,
    args: Readonly<Record<string, unknown>>,
    at: Date,
  ): Promise<NetworkCommandOutcome> {
    const me = await c.query(
      "select 1 from trust_person where identity_id = $1::uuid and erased_at is null and not is_blocked",
      [viewerId],
    );
    if (me.rows.length === 0) return no("ACTOR_UNAVAILABLE");

    const code = typeof args.wasla_code === "string" ? args.wasla_code : null;
    let target: string | null = null;
    if (code !== null) {
      target = await visibleTarget(c, viewerId, code);
      if (target === null) return no("NOT_FOUND");
      if (target === viewerId) return no("SELF");
    }

    const circleArg = typeof args.circle_id === "string" ? args.circle_id : null;
    let circle: { id: string; owner: string } | undefined;
    if (circleArg !== null) {
      if (!UUID.test(circleArg)) return no("CIRCLE_NOT_FOUND");
      const found = await c.query<{ id: string; owner: string }>(
        "select id::text as id, owner_identity_id::text as owner from circles where id = $1::uuid",
        [circleArg],
      );
      circle = found.rows[0];
      if (!circle) return no("CIRCLE_NOT_FOUND");
    }

    switch (command) {
      case "relationship.set": {
        if (target === null) return no("INVALID");
        const state = args.state;
        if (state !== "none" && state !== "saved" && state !== "restricted" && state !== "blocked")
          return no("INVALID");
        if (state === "none") {
          await c.query(
            "delete from network_relationships where owner_identity_id = $1::uuid and counterpart_identity_id = $2::uuid",
            [viewerId, target],
          );
          await log(c, at, viewerId, "relationship.cleared", target);
        } else {
          await c.query(
            `insert into network_relationships (owner_identity_id, counterpart_identity_id, state, created_at, updated_at)
             values ($1::uuid, $2::uuid, $3, $4::timestamptz, $4::timestamptz)
             on conflict (owner_identity_id, counterpart_identity_id)
             do update set state = excluded.state, updated_at = excluded.updated_at`,
            [viewerId, target, state, at],
          );
          await log(c, at, viewerId, `relationship.${state}`, target);
          if (state === "blocked") {
            await c.query(
              `delete from circle_members m using circles c
                where c.id = m.circle_id
                  and ((c.owner_identity_id = $1::uuid and m.member_identity_id = $2::uuid)
                    or (c.owner_identity_id = $2::uuid and m.member_identity_id = $1::uuid))`,
              [viewerId, target],
            );
            await c.query(
              `delete from network_endorsements
                where (endorser_identity_id = $1::uuid and subject_identity_id = $2::uuid)
                   or (endorser_identity_id = $2::uuid and subject_identity_id = $1::uuid)`,
              [viewerId, target],
            );
          } else if (state === "restricted") {
            await c.query(
              `update circle_members m set hidden_from_member = true
                 from circles c
                where c.id = m.circle_id and c.owner_identity_id = $2::uuid
                  and m.member_identity_id = $1::uuid and m.status = 'invited'`,
              [viewerId, target],
            );
          }
        }
        return { ok: true, level: await level(c, viewerId, target, at) };
      }

      case "circle.create": {
        const name = typeof args.name === "string" ? args.name.trim() : "";
        const owned = await c.query<{ n: number }>(
          "select count(*)::int as n from circles where owner_identity_id = $1::uuid",
          [viewerId],
        );
        if (owned.rows[0]!.n >= NETWORK_LIMITS.circlesPerOwner) return no("CIRCLE_LIMIT");
        const id = newCircleId();
        await c.query(
          `insert into circles (id, owner_identity_id, name, created_at, updated_at)
           values ($1::uuid, $2::uuid, $3, $4::timestamptz, $4::timestamptz)`,
          [id, viewerId, name, at],
        );
        await log(c, at, viewerId, "circle.create", null, id);
        return { ok: true, circle_id: id };
      }

      case "circle.delete": {
        if (!circle || circle.owner !== viewerId) return no("CIRCLE_NOT_FOUND");
        await log(c, at, viewerId, "circle.delete", null, circle.id);
        await c.query("delete from circles where id = $1::uuid", [circle.id]);
        return { ok: true };
      }

      case "circle.invite": {
        if (!circle || circle.owner !== viewerId) return no("CIRCLE_NOT_FOUND");
        if (target === null) return no("INVALID");
        const value = await level(c, viewerId, target, at);
        if (value === "BLOCKED" || value === "RESTRICTED") return no("NOT_ELIGIBLE");
        const facts = await c.query<{
          existing: string | null;
          existing_live: boolean;
          seats: number;
          daily: number;
          hidden: boolean;
        }>(
          `select
             (select status from circle_members where circle_id = $1::uuid and member_identity_id = $2::uuid) as existing,
             coalesce((select expires_at > $4::timestamptz from circle_members
                        where circle_id = $1::uuid and member_identity_id = $2::uuid), false) as existing_live,
             (select count(*)::int from circle_members
               where circle_id = $1::uuid and (status = 'active' or expires_at > $4::timestamptz)) as seats,
             (select count(*)::int from circle_consent_log
               where actor_identity_id = $3::uuid and action = 'circle.invite'
                 and created_at > $5::timestamptz) as daily,
             exists (select 1 from network_relationships
                      where owner_identity_id = $2::uuid and counterpart_identity_id = $3::uuid
                        and state = 'restricted') as hidden`,
          [circle.id, target, viewerId, at, new Date(at.getTime() - DAY_MS)],
        );
        const f = facts.rows[0]!;
        if (f.existing === "active") return no("ALREADY_MEMBER");
        if (f.existing === "invited" && f.existing_live) return no("ALREADY_INVITED");
        if (f.seats >= NETWORK_LIMITS.membersPerCircle) return no("MEMBER_LIMIT");
        if (f.daily >= NETWORK_LIMITS.invitesPerDay) return no("DAILY_INVITE_LIMIT");
        const note =
          typeof args.note === "string" && args.note.trim() !== "" ? args.note.trim() : null;
        const expires = new Date(at.getTime() + NETWORK_LIMITS.inviteTtlDays * DAY_MS);
        await c.query(
          `insert into circle_members
             (circle_id, member_identity_id, status, invited_by_identity_id, note, hidden_from_member,
              invited_at, expires_at, joined_at, notification_policy)
           values ($1::uuid, $2::uuid, 'invited', $3::uuid, $4, $5, $6::timestamptz, $7::timestamptz, null, 'all')
           on conflict (circle_id, member_identity_id) do update set
             status = 'invited', invited_by_identity_id = excluded.invited_by_identity_id,
             note = excluded.note, hidden_from_member = excluded.hidden_from_member,
             invited_at = excluded.invited_at, expires_at = excluded.expires_at,
             joined_at = null, notification_policy = 'all'`,
          [circle.id, target, viewerId, note, f.hidden, at, expires],
        );
        await log(c, at, viewerId, "circle.invite", target, circle.id);
        return { ok: true };
      }

      case "circle.respond": {
        if (!circle) return no("CIRCLE_NOT_FOUND");
        const mine = await c.query(
          `select 1 from circle_members
            where circle_id = $1::uuid and member_identity_id = $2::uuid and status = 'invited'
              and not hidden_from_member and expires_at > $3::timestamptz`,
          [circle.id, viewerId, at],
        );
        if (mine.rows.length === 0) return no("CIRCLE_NOT_FOUND");
        if (args.action === "accept") {
          await c.query(
            `update circle_members set status = 'active', joined_at = $3::timestamptz, expires_at = null
              where circle_id = $1::uuid and member_identity_id = $2::uuid`,
            [circle.id, viewerId, at],
          );
          await log(c, at, viewerId, "circle.invite_accept", circle.owner, circle.id);
        } else if (args.action === "decline") {
          await c.query(
            "delete from circle_members where circle_id = $1::uuid and member_identity_id = $2::uuid",
            [circle.id, viewerId],
          );
          await log(c, at, viewerId, "circle.invite_decline", circle.owner, circle.id);
        } else {
          return no("INVALID");
        }
        return { ok: true };
      }

      case "circle.leave": {
        if (!circle) return no("CIRCLE_NOT_FOUND");
        const left = await c.query(
          `delete from circle_members
            where circle_id = $1::uuid and member_identity_id = $2::uuid and status = 'active'`,
          [circle.id, viewerId],
        );
        if (left.rowCount === 0) return no("CIRCLE_NOT_FOUND");
        await log(c, at, viewerId, "circle.leave", null, circle.id);
        return { ok: true };
      }

      case "circle.remove_member": {
        if (!circle || circle.owner !== viewerId) return no("CIRCLE_NOT_FOUND");
        if (target === null) return no("INVALID");
        const removed = await c.query(
          "delete from circle_members where circle_id = $1::uuid and member_identity_id = $2::uuid",
          [circle.id, target],
        );
        if (removed.rowCount === 0) return no("NOT_A_MEMBER");
        await log(c, at, viewerId, "circle.member_remove", target, circle.id);
        return { ok: true };
      }

      case "circle.notification_policy": {
        if (!circle) return no("CIRCLE_NOT_FOUND");
        const policy = args.policy;
        if (policy !== "all" && policy !== "important" && policy !== "none") return no("INVALID");
        const updated = await c.query(
          `update circle_members set notification_policy = $3
            where circle_id = $1::uuid and member_identity_id = $2::uuid and status = 'active'`,
          [circle.id, viewerId, policy],
        );
        if (updated.rowCount === 0) return no("CIRCLE_NOT_FOUND");
        await log(c, at, viewerId, "circle.notification_policy", null, circle.id);
        return { ok: true };
      }

      case "endorsement.give": {
        if (target === null) return no("INVALID");
        const value = await level(c, viewerId, target, at);
        if (!ENDORSE_ELIGIBLE.has(value)) return no("NOT_ELIGIBLE");
        const restricted = await c.query(
          `select 1 from network_relationships
            where owner_identity_id = $1::uuid and counterpart_identity_id = $2::uuid and state = 'restricted'`,
          [target, viewerId],
        );
        // مَن قيّدَ المزكّي لا يعلمُ بالتزكية ولا يُكتَبُ له شيء؛ والجوابُ نجاحٌ كي لا يُكشَفَ التقييد.
        if (restricted.rows.length > 0) return { ok: true };
        await c.query(
          `insert into network_endorsements as e
             (endorser_identity_id, subject_identity_id, endorser_consented_at, subject_consented_at,
              endorser_revoked_at, subject_revoked_at, created_at, updated_at)
           values ($1::uuid, $2::uuid, $3::timestamptz, null, null, null, $3::timestamptz, $3::timestamptz)
           on conflict (endorser_identity_id, subject_identity_id) do update set
             endorser_consented_at = case when e.endorser_revoked_at is null
                                          then e.endorser_consented_at else excluded.endorser_consented_at end,
             subject_consented_at  = case when e.endorser_revoked_at is null then e.subject_consented_at else null end,
             subject_revoked_at    = case when e.endorser_revoked_at is null then e.subject_revoked_at else null end,
             endorser_revoked_at   = null,
             updated_at            = excluded.updated_at`,
          [viewerId, target, at],
        );
        await log(c, at, viewerId, "endorsement.give", target);
        return { ok: true };
      }

      case "endorsement.revoke": {
        if (target === null) return no("INVALID");
        const revoked = await c.query(
          `update network_endorsements set endorser_revoked_at = $3::timestamptz, updated_at = $3::timestamptz
            where endorser_identity_id = $1::uuid and subject_identity_id = $2::uuid
              and endorser_revoked_at is null`,
          [viewerId, target, at],
        );
        if ((revoked.rowCount ?? 0) > 0) await log(c, at, viewerId, "endorsement.revoke", target);
        return { ok: true };
      }

      case "endorsement.display":
      case "endorsement.hide": {
        if (target === null) return no("INVALID");
        // صاحبُ الملفِّ (السائل) يوافقُ على تزكيةِ `target` له؛ الصفُّ مفتاحُه (المزكّي، صاحبُ الملفّ).
        const changed = await c.query(
          command === "endorsement.display"
            ? `update network_endorsements set subject_consented_at = $3::timestamptz,
                      subject_revoked_at = null, updated_at = $3::timestamptz
                where endorser_identity_id = $1::uuid and subject_identity_id = $2::uuid
                  and endorser_revoked_at is null`
            : `update network_endorsements set subject_revoked_at = $3::timestamptz, updated_at = $3::timestamptz
                where endorser_identity_id = $1::uuid and subject_identity_id = $2::uuid
                  and endorser_revoked_at is null`,
          [target, viewerId, at],
        );
        if (changed.rowCount === 0) return no("ENDORSEMENT_NOT_FOUND");
        await log(c, at, viewerId, command, target);
        return { ok: true };
      }

      case "card.rotate_qr": {
        await c.query(
          "update trust_person set qr_token_version = qr_token_version + 1 where identity_id = $1::uuid",
          [viewerId],
        );
        await log(c, at, viewerId, "card.rotate_qr");
        return { ok: true };
      }

      default:
        return no("INVALID");
    }
  }

  return {
    person: async (viewerId, code) =>
      UUID.test(viewerId) ? tx("read", null, (c, at) => personRow(c, viewerId, code, at)) : err(FAILED),
    overview: async (viewerId) =>
      UUID.test(viewerId) ? tx("read", null, (c, at) => overviewRow(c, viewerId, at)) : err(FAILED),
    me: async (viewerId) => {
      if (!UUID.test(viewerId)) return err(FAILED);
      return tx("read", null, async (c) => {
        const { rows } = await c.query<{
          wasla_code: string;
          full_name: string;
          identity_verified: boolean;
          qr_token_version: number;
          v_status: string | null;
          v_channel_type: string | null;
          v_verified_at: Date | null;
        }>(
          // حالةُ `core.identity.verified` الدائمةُ تُقرأُ هنا كي يشملَها التصدير (حقُّ الوصول): ما تحفظُه Trust يُصدَّر.
          `select p.wasla_code, p.full_name, p.identity_verified, p.qr_token_version,
                  v.status as v_status, v.channel_type as v_channel_type, v.verified_at as v_verified_at
             from trust_person p
             left join trust_identity_verification v on v.identity_id = p.identity_id
            where p.identity_id = $1::uuid and p.erased_at is null and not p.is_blocked`,
          [viewerId],
        );
        const p = rows[0];
        if (p === undefined) return { found: false };
        const { v_status, v_channel_type, v_verified_at, ...person } = p;
        return {
          found: true,
          ...person,
          identity_verification:
            v_status === null
              ? null
              : { status: v_status, channel_type: v_channel_type, verified_at: v_verified_at?.toISOString() ?? null },
        };
      });
    },
    circle: async (viewerId, circleId) => {
      if (!UUID.test(viewerId)) return err(FAILED);
      if (!UUID.test(circleId)) return ok({ found: false });
      return tx("read", null, (c, at) => circleRow(c, viewerId, circleId, at));
    },
    command: async (viewerId, command, args) => {
      if (!UUID.test(viewerId)) return err(FAILED);
      return tx("write", viewerId, (c, at) => runCommand(c, viewerId, command, args, at));
    },
    // `core.identity.verified` v1 (TR-7): صندوقُ الوارد + الحالةُ الدائمة + الإسقاط في معاملةٍ واحدة.
    applyIdentityVerified: async (fact: IdentityVerifiedFact) => {
      // TR-7: صندوقُ الواردِ والحالةُ الدائمةُ والإسقاطُ في معاملةٍ واحدة، مقفلةٍ على الهويّة؛ فلا يرى
      // تسليمانِ متزامنانِ للحدثِ نفسِه أو لحدثينِ عن الهويّةِ نفسِها حالةً نصفَ مكتوبة.
      const result = await tx("write", `core-identity:${fact.identity_id}`, async (c, at) => {
        const seen = await c.query<{ body_sha256: string }>(
          "select body_sha256 from trust_inbound_event where event_id = $1::uuid",
          [fact.event_id],
        );
        if (seen.rows[0] !== undefined) {
          return seen.rows[0].body_sha256 === fact.body_sha256 ? ("duplicate" as const) : ("conflict" as const);
        }
        const current = await c.query<{ newer: boolean }>(
          `select (source_occurred_at > $2::timestamptz) as newer
             from trust_identity_verification where identity_id = $1::uuid`,
          [fact.identity_id, fact.occurred_at],
        );
        const stale = current.rows[0]?.newer === true;
        await c.query(
          `insert into trust_inbound_event (event_id, event_type, version, entity_id, occurred_at, body_sha256, outcome, received_at)
           values ($1::uuid, $2, $3, $4::uuid, $5::timestamptz, $6, $7, $8::timestamptz)`,
          [fact.event_id, fact.event_type, fact.version, fact.identity_id, fact.occurred_at, fact.body_sha256, stale ? "stale" : "applied", at],
        );
        if (stale) return "stale" as const;
        await c.query(
          `insert into trust_identity_verification
             (identity_id, principal_id, status, channel_type, verified_at, source_event_id, source_occurred_at, updated_at)
           values ($1::uuid, $2::uuid, 'verified', $3, $4::timestamptz, $5::uuid, $6::timestamptz, $7::timestamptz)
           on conflict (identity_id) do update set
             principal_id = excluded.principal_id, status = excluded.status, channel_type = excluded.channel_type,
             verified_at = excluded.verified_at, source_event_id = excluded.source_event_id,
             source_occurred_at = excluded.source_occurred_at, updated_at = excluded.updated_at`,
          [fact.identity_id, fact.principal_id, fact.channel_type, fact.verified_at, fact.event_id, fact.occurred_at, at],
        );
        await c.query(
          "update trust_person set identity_verified = true, updated_at = $2::timestamptz where identity_id = $1::uuid",
          [fact.identity_id, at],
        );
        return "applied" as const;
      });
      if (!result.ok) return { ok: false as const, error: "unavailable" as const };
      if (result.value === "conflict") return { ok: false as const, error: "conflict" as const };
      return { ok: true as const, value: result.value };
    },
    // ── TR-8: الحساباتُ الأصيلةُ — كلُّ نداءٍ معاملةٌ واحدة (نظيرُ `memory.ts`) ────────────────
    register: async ({ account, displayName, at, audit }) => {
      const result = await tx("write", `account:email:${account.email}`, async (c) => {
        await c.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [
          `trust:account:email:${account.email}`,
        ]);
        const seen = await c.query("select 1 from trust_account where email = $1", [account.email]);
        if (seen.rows.length > 0) return "email_taken" as const;
        await c.query(
          `insert into trust_account (account_id, email, password_hash, role, status, created_at, updated_at)
           values ($1::uuid, $2, $3, $4, $5, $6::timestamptz, $7::timestamptz)`,
          [account.account_id, account.email, account.password_hash, account.role, account.status, account.created_at, account.updated_at],
        );
        // الحسابُ وشخصُه في المعاملةِ نفسِها: `identity_id` = `account_id` (ADR 0001، LEGACY_IDENTIFIERS).
        for (let attempt = 0; attempt < 10; attempt += 1) {
          const code = waslaCodeFromBytes(codeBytes());
          const inserted = await c.query<{ id: string }>(
            `insert into trust_person (identity_id, wasla_code, full_name, identity_verified, created_at, updated_at)
             select $1::uuid, $2, $3, false, $4::timestamptz, $4::timestamptz
              where not exists (select 1 from wasla_code_tombstones where wasla_code = $2)
             on conflict (wasla_code) do nothing
             returning identity_id::text as id`,
            [account.account_id, code, displayName, at],
          );
          if (inserted.rows[0]?.id) {
            await writeAudit(c, at, audit);
            return { wasla_code: code };
          }
        }
        throw new Error("no free wasla_code");
      });
      return result.ok ? ok(result.value) : err(ACCOUNT_FAILED);
    },
    sessionsOf: async (accountId, at) => {
      if (!UUID.test(accountId)) return ok([]);
      const result = await tx("read", null, async (c) => {
        const { rows } = await c.query<{
          session_id: string; account_id: string; token_hash: string; created_at: Date; expires_at: Date; revoked_at: Date | null;
        }>(
          `select session_id::text, account_id::text, token_hash, created_at, expires_at, revoked_at
             from trust_account_session
            where account_id = $1::uuid and revoked_at is null and expires_at > $2::timestamptz
            order by created_at desc, session_id::text collate "C" asc`,
          [accountId, at],
        );
        return rows.map(sessionFrom);
      });
      return result.ok ? ok(result.value) : err(ACCOUNT_FAILED);
    },
    revokeSessionById: async ({ accountId, sessionId, at, audit }) => {
      if (!UUID.test(sessionId) || !UUID.test(accountId)) return ok(false);
      const result = await tx("write", `account:${accountId}`, async (c) => {
        const updated = await c.query(
          `update trust_account_session set revoked_at = $3::timestamptz
            where session_id = $1::uuid and account_id = $2::uuid and revoked_at is null and expires_at > $3::timestamptz`,
          [sessionId, accountId, at],
        );
        if (updated.rowCount === 1) await writeAudit(c, at, audit);
        return updated.rowCount === 1;
      });
      return result.ok ? ok(result.value) : err(ACCOUNT_FAILED);
    },
    revokeSessions: async ({ accountId, exceptSessionId, at, audit }) => {
      const result = await tx("write", `account:${accountId}`, async (c) => {
        const updated = await c.query(
          `update trust_account_session set revoked_at = $3::timestamptz
            where account_id = $1::uuid and revoked_at is null
              and ($2::uuid is null or session_id <> $2::uuid)`,
          [accountId, exceptSessionId, at],
        );
        const count = updated.rowCount ?? 0;
        await writeAudit(c, at, { ...audit, detail: `revoked=${count}` });
        return count;
      });
      return result.ok ? ok(result.value) : err(ACCOUNT_FAILED);
    },
    changePassword: async ({ accountId, passwordHash, keepSessionId, at, audit }) => {
      const result = await tx("write", `account:${accountId}`, async (c) => {
        const updated = await c.query(
          "update trust_account set password_hash = $2, updated_at = $3::timestamptz where account_id = $1::uuid",
          [accountId, passwordHash, at],
        );
        if (updated.rowCount !== 1) return false;
        await c.query(
          `update trust_account_session set revoked_at = $3::timestamptz
            where account_id = $1::uuid and revoked_at is null and session_id <> $2::uuid`,
          [accountId, keepSessionId, at],
        );
        // تغييرُ كلمةِ المرورِ يُسقِطُ كلَّ رمزِ استعادةٍ معلَّق.
        await c.query(
          `update trust_account_recovery_token set used_at = $2::timestamptz
            where account_id = $1::uuid and used_at is null`,
          [accountId, at],
        );
        await writeAudit(c, at, audit);
        return true;
      });
      return result.ok ? ok(result.value) : err(ACCOUNT_FAILED);
    },
    listAccounts: async ({ limit, afterEmail }) => {
      const result = await tx("read", null, async (c) => {
        const { rows } = await c.query<AccountRow>(
          `select account_id::text, email, password_hash, role, status, created_at, updated_at
             from trust_account
            where ($1::text is null or email collate "C" > $1::text collate "C")
            order by email collate "C" asc
            limit $2`,
          [afterEmail, limit],
        );
        return rows.map(accountFrom);
      });
      return result.ok ? ok(result.value) : err(ACCOUNT_FAILED);
    },
    bootstrapAdmin: async ({ email, at }) => {
      const result = await tx("write", "account:bootstrap-admin", async (c) => {
        const { rows } = await c.query<{ account_id: string; status: string }>(
          "select account_id::text, status from trust_account where email = $1 for update",
          [email],
        );
        const target = rows[0];
        if (target === undefined) return "not_found" as const;
        const admins = await c.query("select 1 from trust_account where role = 'admin' and status = 'active' limit 1");
        if (admins.rows.length > 0) return "admin_exists" as const;
        if (target.status !== "active") return "not_active" as const;
        await c.query(
          "update trust_account set role = 'admin', updated_at = $2::timestamptz where account_id = $1::uuid",
          [target.account_id, at],
        );
        await writeAudit(c, at, {
          event: "account.bootstrap_admin",
          account_id: target.account_id,
          actor_account_id: null,
          detail: "first_admin",
        });
        return "promoted" as const;
      });
      return result.ok ? ok(result.value) : err(ACCOUNT_FAILED);
    },
    accountByEmail: async (email) => {
      const result = await tx("read", null, async (c) => {
        const { rows } = await c.query<AccountRow>(
          `select account_id::text, email, password_hash, role, status, created_at, updated_at
             from trust_account where email = $1`,
          [email],
        );
        return rows[0] === undefined ? null : accountFrom(rows[0]);
      });
      return result.ok ? ok(result.value) : err(ACCOUNT_FAILED);
    },
    accountById: async (accountId) => {
      if (!UUID.test(accountId)) return ok(null);
      const result = await tx("read", null, async (c) => {
        const { rows } = await c.query<AccountRow>(
          `select account_id::text, email, password_hash, role, status, created_at, updated_at
             from trust_account where account_id = $1::uuid`,
          [accountId],
        );
        return rows[0] === undefined ? null : accountFrom(rows[0]);
      });
      return result.ok ? ok(result.value) : err(ACCOUNT_FAILED);
    },
    sessionByTokenHash: async (tokenHash, at) => {
      const result = await tx("read", null, async (c) => {
        const { rows } = await c.query<
          AccountRow & {
            session_id: string;
            token_hash: string;
            session_created_at: Date;
            expires_at: Date;
            revoked_at: Date | null;
          }
        >(
          `select a.account_id::text, a.email, a.password_hash, a.role, a.status, a.created_at, a.updated_at,
                  s.session_id::text, s.token_hash,
                  s.created_at as session_created_at, s.expires_at, s.revoked_at
             from trust_account_session s
             join trust_account a on a.account_id = s.account_id
            where s.token_hash = $1
              and s.revoked_at is null
              and s.expires_at > $2::timestamptz`,
          [tokenHash, at],
        );
        const row = rows[0];
        if (row === undefined) return null;
        const account = accountFrom(row);
        const session = sessionFrom({
          session_id: row.session_id,
          account_id: account.account_id,
          token_hash: row.token_hash,
          created_at: row.session_created_at,
          expires_at: row.expires_at,
          revoked_at: row.revoked_at,
        });
        return { session, account };
      });
      return result.ok ? ok(result.value) : err(ACCOUNT_FAILED);
    },
    issueSession: async ({ session, at, audit }) => {
      const result = await tx("write", `account:${session.account_id}`, async (c) => {
        await c.query(
          `insert into trust_account_session (session_id, account_id, token_hash, created_at, expires_at, revoked_at)
           values ($1::uuid, $2::uuid, $3, $4::timestamptz, $5::timestamptz, null)`,
          [session.session_id, session.account_id, session.token_hash, session.created_at, session.expires_at],
        );
        await writeAudit(c, at, audit);
      });
      return result.ok ? ok(undefined) : err(ACCOUNT_FAILED);
    },
    revokeSession: async ({ tokenHash, at, audit }) => {
      const result = await tx("write", `session:${tokenHash}`, async (c) => {
        const { rows } = await c.query<{ account_id: string }>(
          "select account_id::text from trust_account_session where token_hash = $1",
          [tokenHash],
        );
        const accountId = rows[0]?.account_id;
        if (accountId === undefined) return false;
        const updated = await c.query(
          `update trust_account_session set revoked_at = $2::timestamptz
            where token_hash = $1 and revoked_at is null`,
          [tokenHash, at],
        );
        if (updated.rowCount === 1) {
          await writeAudit(c, at, { ...audit, account_id: accountId });
        }
        return updated.rowCount === 1;
      });
      return result.ok ? ok(result.value) : err(ACCOUNT_FAILED);
    },
    recordAttempt: async ({ scope, keyHash, accountId, result, at, audit }) => {
      const outcome = await tx("write", null, async (c) => {
        await c.query(
          `insert into trust_auth_attempt (scope, key_hash, account_id, result, created_at)
           values ($1, $2, $3::uuid, $4, $5::timestamptz)`,
          [scope, keyHash, accountId, result, at],
        );
        await writeAudit(c, at, audit);
      });
      return outcome.ok ? ok(undefined) : err(ACCOUNT_FAILED);
    },
    attemptCount: async ({ scope, keyHash, since, result }) => {
      const outcome = await tx("read", null, async (c) => {
        const { rows } = result === undefined
          ? await c.query<{ count: number }>(
              `select count(*)::int as count from trust_auth_attempt
                where scope = $1 and key_hash = $2 and created_at >= $3::timestamptz`,
              [scope, keyHash, since],
            )
          : await c.query<{ count: number }>(
              `select count(*)::int as count from trust_auth_attempt
                where scope = $1 and key_hash = $2 and created_at >= $3::timestamptz and result = $4`,
              [scope, keyHash, since, result],
            );
        return rows[0]?.count ?? 0;
      });
      return outcome.ok ? ok(outcome.value) : err(ACCOUNT_FAILED);
    },
    admitAttempt: async ({ scope, keyHash, since, limit, countResult, at, blockedAudit }) => {
      // القفلُ على المفتاحِ يسلسلُ العدَّ والإدراج: طلبانِ متزامنانِ لا يريانِ العدَّ نفسَه.
      const outcome = await tx("write", `attempt:${scope}:${keyHash}`, async (c) => {
        const { rows } = await c.query<{ count: number }>(
          `select count(*)::int as count from trust_auth_attempt
            where scope = $1 and key_hash = $2 and created_at >= $3::timestamptz
              and (case when $4::text is null then result <> 'blocked' else result = $4::text end)`,
          [scope, keyHash, since, countResult ?? null],
        );
        const blocked = (rows[0]?.count ?? 0) >= limit;
        const inserted = await c.query<{ attempt_id: string }>(
          `insert into trust_auth_attempt (scope, key_hash, account_id, result, created_at)
           values ($1, $2, null, $3, $4::timestamptz) returning attempt_id::text`,
          [scope, keyHash, blocked ? "blocked" : "failed", at],
        );
        if (blocked) {
          await writeAudit(c, at, blockedAudit);
          return { admitted: false as const };
        }
        return { admitted: true as const, attemptId: Number(inserted.rows[0]!.attempt_id) };
      });
      return outcome.ok ? ok(outcome.value) : err(ACCOUNT_FAILED);
    },
    settleAttempt: async ({ attemptId, result, accountId, at, audit }) => {
      const outcome = await tx("write", null, async (c) => {
        const updated = await c.query(
          `update trust_auth_attempt set result = $2, account_id = $3::uuid where attempt_id = $1`,
          [attemptId, result, accountId],
        );
        if (updated.rowCount !== 1) throw new Error("attempt not found");
        if (audit !== null) await writeAudit(c, at, audit);
      });
      return outcome.ok ? ok(undefined) : err(ACCOUNT_FAILED);
    },
    requestRecovery: async ({ token, at, audit }) => {
      const outcome = await tx("write", `recovery:${token.account_id}`, async (c) => {
        await c.query(
          `insert into trust_account_recovery_token (token_id, account_id, token_hash, created_at, expires_at, used_at)
           values ($1::uuid, $2::uuid, $3, $4::timestamptz, $5::timestamptz, null)`,
          [token.token_id, token.account_id, token.token_hash, token.created_at, token.expires_at],
        );
        await writeAudit(c, at, audit);
      });
      return outcome.ok ? ok(undefined) : err(ACCOUNT_FAILED);
    },
    completeRecovery: async ({ tokenHash, passwordHash, at, audit }) => {
      const outcome = await tx("write", `recovery:${tokenHash}`, async (c) => {
        const consumed = await c.query<{ account_id: string }>(
          `update trust_account_recovery_token set used_at = $2::timestamptz
            where token_hash = $1 and used_at is null and expires_at > $2::timestamptz
            returning account_id::text`,
          [tokenHash, at],
        );
        const accountId = consumed.rows[0]?.account_id;
        if (accountId === undefined) return null;
        // حسابٌ موقوفٌ لا تُغيَّرُ كلمةُ مروره برمزٍ صدرَ قبلَ إيقافه (الرمزُ يُستهلَكُ ولا يتغيّرُ شيء).
        const updated = await c.query(
          `update trust_account set password_hash = $2, updated_at = $3::timestamptz
            where account_id = $1::uuid and status = 'active'`,
          [accountId, passwordHash, at],
        );
        if (updated.rowCount !== 1) return null;
        // كلُّ رمزِ استعادةٍ آخرَ معلَّقٍ للحسابِ يسقط: رابطٌ قديمٌ مسرَّبٌ لا يعيدُ تعيينَ كلمةِ المرورِ ثانية.
        await c.query(
          `update trust_account_recovery_token set used_at = $2::timestamptz
            where account_id = $1::uuid and used_at is null`,
          [accountId, at],
        );
        await c.query(
          `update trust_account_session set revoked_at = $2::timestamptz
            where account_id = $1::uuid and revoked_at is null`,
          [accountId, at],
        );
        await writeAudit(c, at, {
          event: audit.event,
          account_id: accountId,
          actor_account_id: null,
          detail: audit.detail,
        });
        return accountId;
      });
      return outcome.ok ? ok(outcome.value) : err(ACCOUNT_FAILED);
    },
    updateAccount: async ({ accountId, status, role, at, audit }) => {
      if (!UUID.test(accountId)) return ok(null);
      const outcome = await tx("write", `account:${accountId}`, async (c) => {
        const { rows } = await c.query<AccountRow>(
          `update trust_account
              set status = coalesce($2, status), role = coalesce($3, role), updated_at = $4::timestamptz
            where account_id = $1::uuid
            returning account_id::text, email, password_hash, role, status, created_at, updated_at`,
          [accountId, status ?? null, role ?? null, at],
        );
        const row = rows[0];
        if (row === undefined) return null;
        if (status === "suspended") {
          // الإيقافُ يُسقِطُ كلَّ جلسةٍ ورمزِ استعادةٍ قائمٍ في المعاملةِ نفسِها (F-T01): إعادةُ التفعيلِ لا تُحيي
          // رمزاً صدرَ قبلَ الإيقاف، فرمزٌ مسروقٌ لا يعودُ صالحاً.
          await c.query(
            `update trust_account_session set revoked_at = $2::timestamptz
              where account_id = $1::uuid and revoked_at is null`,
            [accountId, at],
          );
          await c.query(
            `update trust_account_recovery_token set used_at = $2::timestamptz
              where account_id = $1::uuid and used_at is null`,
            [accountId, at],
          );
        }
        await writeAudit(c, at, audit);
        return accountFrom(row);
      });
      return outcome.ok ? ok(outcome.value) : err(ACCOUNT_FAILED);
    },
    auditEntries: async (accountId, page) => {
      const outcome = await tx("read", null, async (c) => {
        // صفحةٌ بمفتاحِ `id` (مفتاحٌ أساسيّ): لا `offset`، فالكلفةُ لا تنمو مع عمقِ الصفحة.
        // `order by` مؤهَّلٌ بالجدول: `id` وحدَه يعني عمودَ الخرجِ `id::text` فيُرتَّبُ نصّاً (1، 10، 11، …، 2).
        const { rows } = await c.query<{ id: string; account_id: string | null; actor_account_id: string | null; event: string; detail: string | null; created_at: Date }>(
          `select id::text, account_id::text, actor_account_id::text, event, detail, created_at
             from trust_account_audit
            where ($1::uuid is null or account_id = $1::uuid)
              and ($2::bigint is null or id > $2::bigint)
            order by trust_account_audit.id asc
            limit $3`,
          [accountId ?? null, page?.afterId ?? null, page === undefined ? null : page.limit],
        );
        return rows.map(
          (row): AuditRecord => ({
            id: Number(row.id),
            account_id: row.account_id,
            actor_account_id: row.actor_account_id,
            event: row.event,
            detail: row.detail,
            created_at: row.created_at.toISOString(),
          }),
        );
      });
      return outcome.ok ? ok(outcome.value) : err(ACCOUNT_FAILED);
    },
    enroll: async (input) => {
      const result = await tx("write", null, async (c) => {
        for (let attempt = 0; attempt < 10; attempt += 1) {
          const code = waslaCodeFromBytes(codeBytes());
          const inserted = await c.query<{ id: string }>(
            `insert into trust_person (identity_id, wasla_code, full_name, identity_verified)
             select gen_random_uuid(), $1, $2, $3
              where not exists (select 1 from wasla_code_tombstones where wasla_code = $1)
             on conflict (wasla_code) do nothing
             returning identity_id::text as id`,
            [code, input.display_name, input.identity_verified],
          );
          const id = inserted.rows[0]?.id;
          if (id) return { identity_id: id, wasla_code: code };
        }
        return null;
      });
      if (!result.ok || result.value === null) return err({ code: "ENROLLMENT_FAILED" as const });
      return ok(result.value);
    },
  };
}
