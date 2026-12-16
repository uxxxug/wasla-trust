/**
 * الغرض: مخزنُ قنواتِ الاتّصالِ الموثَّقة وسجلِّ ربطِ Core وكاتبُ صادرِ Trust على PostgreSQL (TR-10) —
 *   الحكمُ نفسُه الذي يحكمُ به مخزنُ الذاكرة، والقاعدةُ تُنفِذُ فوقَه نهائيّةَ الرمزِ وإلحاقيّةَ الصادر
 *   (`migrations/0007_contact_channels.sql`).
 * الحالة: منفَّذ.
 * ينتمي إلى: verification
 *
 * - الإصدار: قفلٌ استشاريٌّ على الحسابِ والقناةِ ثمّ على الوجهة (الترتيبُ ثابت، فلا جمود)، ثمّ العدُّ ثمّ الإلغاءُ
 *   ثمّ الإدراج — فالإصداراتُ المتوازيةُ لا تتجاوزُ الحدّ، والفهرسُ الجزئيُّ يضمنُ رمزاً حيّاً واحداً.
 * - المحاولة: `select … for update` ثمّ زيادةُ المحاولاتِ بواحدٍ في الكتابةِ نفسِها التي تستهلكُ الرمزَ عندَ النجاح.
 */

import { err, ok, type Result } from "../domain/result.js";
import type { PgClient, PgPool } from "../trust/store/db.js";
import type { AttemptOutcome, ContactChannel, ContactStore, ContactStoreFailure, OtpRow, VerifiedChannel } from "./contact.js";
import { CONTACT_CHANNELS } from "./contact.js";
import type { CoreLinkRecord, CoreLinkStore, CoreLinkStoreFailure } from "./core-links.js";
import type { OutboxEventInput } from "./store.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const iso = (v: unknown): string | null => (v === null || v === undefined ? null : (v instanceof Date ? v : new Date(String(v))).toISOString());

async function inTx<T, F>(pool: PgPool, failure: F, mode: "read" | "write", work: (c: PgClient) => Promise<T>, onError?: (e: unknown) => void): Promise<Result<T, F>> {
  let client: PgClient;
  try {
    client = await pool.connect();
  } catch {
    return err(failure);
  }
  try {
    await client.query(mode === "read" ? "begin isolation level repeatable read read only" : "begin");
    const value = await work(client);
    await client.query("commit");
    client.release();
    return ok(value);
  } catch (error) {
    onError?.(error);
    try {
      await client.query("rollback");
      client.release();
    } catch {
      client.release(true);
    }
    return err(failure);
  }
}

function rowToChannel(r: Record<string, unknown>): VerifiedChannel {
  return {
    account_id: String(r.account_id),
    channel: r.channel as ContactChannel,
    destination: String(r.destination),
    destination_hint: String(r.destination_hint),
    verified_at: iso(r.verified_at)!,
    otp_id: String(r.otp_id),
  };
}

export function createPgContactStore(pool: PgPool, options: { onError?: (e: unknown) => void } = {}): ContactStore {
  const FAILED: ContactStoreFailure = { code: "CONTACT_STORE_FAILED" };
  const tx = <T>(mode: "read" | "write", work: (c: PgClient) => Promise<T>) => inTx(pool, FAILED, mode, work, options.onError);
  return {
    issueOtp: ({ row, windowStart, perAccountChannel, perDestination }) =>
      tx("write", async (c) => {
        await c.query("select pg_advisory_xact_lock(hashtextextended('trust:otp:account:' || $1 || ':' || $2, 0))", [row.account_id, row.channel]);
        await c.query("select pg_advisory_xact_lock(hashtextextended('trust:otp:destination:' || $1, 0))", [row.destination_hash]);
        const mine = await c.query<{ n: string }>(
          "select count(*)::text as n from trust_contact_otp where account_id = $1::uuid and channel = $2 and created_at >= $3::timestamptz",
          [row.account_id, row.channel, windowStart],
        );
        if (Number(mine.rows[0]!.n) >= perAccountChannel) return "rate_limited" as const;
        const dest = await c.query<{ n: string }>(
          "select count(*)::text as n from trust_contact_otp where destination_hash = $1 and created_at >= $2::timestamptz",
          [row.destination_hash, windowStart],
        );
        if (Number(dest.rows[0]!.n) >= perDestination) return "rate_limited" as const;
        await c.query(
          `update trust_contact_otp set voided_at = $3::timestamptz
            where account_id = $1::uuid and channel = $2 and consumed_at is null and voided_at is null`,
          [row.account_id, row.channel, row.created_at],
        );
        await c.query(
          `insert into trust_contact_otp
             (otp_id, account_id, channel, destination, destination_hash, destination_hint, code_hash, attempts, max_attempts, created_at, expires_at)
           values ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, 0, $8, $9::timestamptz, $10::timestamptz)`,
          [row.otp_id, row.account_id, row.channel, row.destination, row.destination_hash, row.destination_hint, row.code_hash, row.max_attempts, row.created_at, row.expires_at],
        );
        return "issued" as const;
      }),

    voidOtp: (otpId, at) =>
      tx("write", async (c) => {
        await c.query("update trust_contact_otp set voided_at = $2::timestamptz where otp_id = $1::uuid and consumed_at is null and voided_at is null", [otpId, at]);
      }),

    attemptOtp: ({ otpId, accountId, at, matches }) =>
      tx("write", async (c): Promise<AttemptOutcome> => {
        if (!UUID.test(otpId)) return { kind: "not_found" };
        const { rows } = await c.query<Record<string, unknown>>(
          `select otp_id::text as otp_id, account_id::text as account_id, channel, destination, destination_hint, code_hash,
                  attempts, max_attempts, expires_at, consumed_at, voided_at
             from trust_contact_otp where otp_id = $1::uuid for update`,
          [otpId],
        );
        const o = rows[0];
        if (o === undefined || o.account_id !== accountId) return { kind: "not_found" };
        if (o.consumed_at !== null || o.voided_at !== null) return { kind: "used" };
        if (iso(o.expires_at)! <= at) return { kind: "expired" };
        const attempts = Number(o.attempts);
        const max = Number(o.max_attempts);
        if (attempts >= max) return { kind: "locked" };
        if (!matches(String(o.code_hash))) {
          await c.query("update trust_contact_otp set attempts = attempts + 1 where otp_id = $1::uuid", [otpId]);
          return { kind: "mismatch", attempts_remaining: max - attempts - 1 };
        }
        await c.query("update trust_contact_otp set attempts = attempts + 1, consumed_at = $2::timestamptz where otp_id = $1::uuid", [otpId, at]);
        const written = await c.query<Record<string, unknown>>(
          `insert into trust_contact_channel (account_id, channel, destination, destination_hash, destination_hint, verified_at, otp_id)
           select account_id, channel, destination, destination_hash, destination_hint, $2::timestamptz, otp_id
             from trust_contact_otp where otp_id = $1::uuid
           on conflict (account_id, channel) do update
             set destination = excluded.destination, destination_hash = excluded.destination_hash,
                 destination_hint = excluded.destination_hint, verified_at = excluded.verified_at, otp_id = excluded.otp_id
           returning account_id::text as account_id, channel, destination, destination_hint, verified_at, otp_id::text as otp_id`,
          [otpId, at],
        );
        return { kind: "verified", channel: rowToChannel(written.rows[0]!) };
      }),

    eraseAccount: (accountId, at) =>
      tx("write", async (c) => {
        if (!UUID.test(accountId)) return { channels: 0, codes: 0 };
        // قفلُ الإصدارِ نفسُه لكلِّ قناة (بترتيبِ CONTACT_CHANNELS): رمزٌ يُصدَرُ بالتوازي ينتظرُ المحوَ أو يسبقُه كاملاً،
        // فلا يظهرُ رمزٌ حيٌّ بينَ الإلغاءِ والمحوِ فيرفضَه المشغّل.
        for (const channel of CONTACT_CHANNELS) {
          await c.query("select pg_advisory_xact_lock(hashtextextended('trust:otp:account:' || $1 || ':' || $2, 0))", [accountId, channel]);
        }
        // الترتيبُ ثابت: الإلغاءُ أوّلاً (الانتقالُ العاديّ)، ثمّ المحوُ على رموزٍ نهائيّة — المشغّلُ يرفضُ محوَ رمزٍ حيّ.
        await c.query(
          "update trust_contact_otp set voided_at = $2::timestamptz where account_id = $1::uuid and consumed_at is null and voided_at is null",
          [accountId, at],
        );
        const codes = await c.query(
          `update trust_contact_otp
              set destination = null, destination_hash = null, destination_hint = '[erased]', destination_erased_at = $2::timestamptz
            where account_id = $1::uuid and destination_erased_at is null`,
          [accountId, at],
        );
        const channels = await c.query("delete from trust_contact_channel where account_id = $1::uuid", [accountId]);
        return { channels: channels.rowCount ?? 0, codes: codes.rowCount ?? 0 };
      }),

    channels: (accountId) =>
      tx("read", async (c) => {
        if (!UUID.test(accountId)) return [];
        const { rows } = await c.query<Record<string, unknown>>(
          `select account_id::text as account_id, channel, destination, destination_hint, verified_at, otp_id::text as otp_id
             from trust_contact_channel where account_id = $1::uuid order by channel`,
          [accountId],
        );
        return rows.map(rowToChannel);
      }),
  };
}

/** كاتبُ الصادرِ لمخزنِ التحقّق: يُدرِجُ في المعاملةِ نفسِها، ومعرّفٌ مكرَّرٌ يُفشِلُ المعاملة. */
export async function writeTrustOutbox(c: PgClient, events: readonly OutboxEventInput[]): Promise<void> {
  for (const e of events) {
    await c.query(
      `insert into trust_outbox (event_id, event_type, version, entity_id, occurred_at, envelope)
       values ($1::uuid, $2, $3, $4, $5::timestamptz, $6::jsonb)`,
      [e.event_id, e.event_type, e.version, e.entity_id, e.occurred_at, JSON.stringify(e.envelope)],
    );
  }
}

export function createPgCoreLinkStore(pool: PgPool, options: { onError?: (e: unknown) => void } = {}): CoreLinkStore {
  const FAILED: CoreLinkStoreFailure = { code: "CORE_LINK_STORE_FAILED" };
  const tx = <T>(mode: "read" | "write", work: (c: PgClient) => Promise<T>) => inTx(pool, FAILED, mode, work, options.onError);
  const toRecord = (r: Record<string, unknown>): CoreLinkRecord => ({
    account_id: String(r.account_id),
    status: r.status as CoreLinkRecord["status"],
    channel: r.channel as ContactChannel,
    account_link_id: (r.account_link_id ?? null) as string | null,
    review_case_id: (r.review_case_id ?? null) as string | null,
    last_case: (r.last_case ?? null) as CoreLinkRecord["last_case"],
    case_read_at: iso(r.case_read_at),
    updated_at: iso(r.updated_at)!,
  });
  return {
    get: (accountId) =>
      tx("read", async (c) => {
        if (!UUID.test(accountId)) return null;
        const { rows } = await c.query<Record<string, unknown>>(
          `select account_id::text as account_id, status, channel, account_link_id::text as account_link_id,
                  review_case_id::text as review_case_id, last_case, case_read_at, updated_at
             from trust_core_link where account_id = $1::uuid`,
          [accountId],
        );
        return rows[0] ? toRecord(rows[0]) : null;
      }),
    put: (record) =>
      tx("write", async (c) => {
        await c.query(
          `insert into trust_core_link (account_id, status, channel, account_link_id, review_case_id, last_case, case_read_at, updated_at)
           values ($1::uuid, $2, $3, $4::uuid, $5::uuid, $6::jsonb, $7::timestamptz, $8::timestamptz)
           on conflict (account_id) do update
             set status = excluded.status, channel = excluded.channel, account_link_id = excluded.account_link_id,
                 review_case_id = excluded.review_case_id, last_case = excluded.last_case,
                 case_read_at = excluded.case_read_at, updated_at = excluded.updated_at`,
          [
            record.account_id,
            record.status,
            record.channel,
            record.account_link_id,
            record.review_case_id,
            record.last_case === null ? null : JSON.stringify(record.last_case),
            record.case_read_at,
            record.updated_at,
          ],
        );
      }),
  };
}
