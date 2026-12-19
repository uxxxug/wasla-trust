/**
 * Purpose: Trust as a real party in Core's account-link erasure contract (Core #153,
 *   `POST /v1/account-links/erase`, schema `AccountBasisErasure` in core-v1.yaml).
 * Status: implemented and tested against the contract shape (tests/core-erasure.test.ts,
 *   tests/pg/core-erasure.test.ts). Not deployed. Production erasure is not enabled by this file.
 * Belongs to: verification
 *
 * ## Contract (push model: Core never calls Trust)
 *
 * - Trust calls `POST /v1/account-links/erase {account_id, reason}` with its own service credential
 *   (the same `TRUST_CORE_SERVICE_TOKEN` as `/v1/account-links`). `reason` is a fixed code, never PII.
 * - 200 `AccountBasisErasure`: `erasure_complete` is true exactly when `retained_identity_links` is
 *   empty. Repeating the call is idempotent (zero counts). An unknown account is 200 with zero counts.
 * - 503 `unavailable` and 429 `rate_limited` (with `retry-after` seconds) are retryable; nothing written.
 *
 * ## What Trust records (`trust_core_erasure`, `trust_core_erasure_event`)
 *
 * - Per account: state, attempt count, next attempt time, last error CODE, counts, and the retained
 *   links as `{identity_link_id, channel_type, reason}` only. No phone, email, external id, OTP or
 *   free text from Core is stored or shown: the parser copies only those fields and only enum values.
 * - States: `pending` (not yet confirmed: Core unavailable, rate limited or not configured),
 *   `retained` (Core answered, some links are retained by another holder), `failed` (Core refused or
 *   broke the contract; retried at the slowest cadence and surfaced to operators), `complete`.
 *   **Only `complete` is erasure complete.** `retained`, `pending` and `failed` never are.
 * - `complete` is terminal (a database trigger refuses leaving it). Every transition is appended to
 *   `trust_core_erasure_event` (append-only, no update/delete/truncate).
 * - Retries are scheduled (`dist/ops/core-erasure-retry.js`) and idempotent: Core erases nothing twice,
 *   and a retry after the holder unlinked returns `erasure_complete: true`, possibly with zero counts.
 *
 * Retry cadence values below are engineering defaults for a retry loop, not retention periods.
 */

import { randomUUID } from "node:crypto";
import { err, ok, type Result } from "../domain/result.js";
import { coreLinksClientFromEnv } from "./core-links.js";

export const CORE_ERASE_PATH = "/v1/account-links/erase";
/** Sent as `reason`. A fixed code: Core does not rewrite free text, so nothing personal goes here. */
export const CORE_ERASE_REASON = "subject_erasure";

export const CORE_ERASURE_STATES = ["pending", "retained", "failed", "complete"] as const;
export type CoreErasureState = (typeof CORE_ERASURE_STATES)[number];

/**
 * Reasons Trust accepts for a retained identity link. The legacy-identity reason is retired by owner decision
 * §6.2 (2026-12-19, Core ADR 0037, waslah-app/core#179): a legacy key no longer keeps a channel from erasure, so
 * Trust no longer accepts it. A retained entry with any other reason is refused (the parser returns null and the
 * attempt is recorded as `failed`) — fail closed, never silently dropped. Migration 0013 keeps the old value in its
 * CHECK so historical ledger rows stay valid; no new row can carry it because no parsed response can.
 */
export const RETAINED_REASONS = ["active_link:wasla-market", "active_link:wasla-move", "active_link:wasla-trust"] as const;
export type RetainedReason = (typeof RETAINED_REASONS)[number];
export const CHANNEL_TYPES = ["telegram", "phone", "email"] as const;
export type ChannelType = (typeof CHANNEL_TYPES)[number];

/** Required fields of `AccountBasisErasure` (core-v1.yaml, Core #153). */
export const ACCOUNT_BASIS_ERASURE_REQUIRED = [
  "account_id",
  "system",
  "link_ended",
  "erased_account_links",
  "erased_review_cases",
  "erasure_complete",
  "erased_identity_links",
  "retained_identity_links",
] as const;

export interface RetainedLink {
  readonly identity_link_id: string;
  readonly channel_type: ChannelType;
  readonly reason: RetainedReason;
}

export interface AccountBasisErasure {
  readonly account_id: string;
  readonly link_ended: boolean;
  readonly erased_account_links: number;
  readonly erased_review_cases: number;
  readonly erased_identity_links: number;
  readonly erasure_complete: boolean;
  readonly retained: readonly RetainedLink[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isUuid = (v: unknown): v is string => typeof v === "string" && UUID.test(v);
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;

/**
 * Strict parse of `AccountBasisErasure` for this Trust account. Returns only ids, enums and counts:
 * any extra field Core may add (or a raw value by mistake) is dropped, never copied. `null` if the
 * body breaks the contract, including `erasure_complete` disagreeing with the retained list.
 */
export function parseAccountBasisErasure(body: unknown, accountId: string): AccountBasisErasure | null {
  if (!isObject(body)) return null;
  if (!ACCOUNT_BASIS_ERASURE_REQUIRED.every((k) => Object.hasOwn(body, k))) return null;
  if (body.account_id !== accountId || body.system !== "wasla-trust") return null;
  if (typeof body.link_ended !== "boolean" || typeof body.erasure_complete !== "boolean") return null;
  if (!isCount(body.erased_account_links) || !isCount(body.erased_review_cases)) return null;
  if (!Array.isArray(body.erased_identity_links) || !Array.isArray(body.retained_identity_links)) return null;
  for (const e of body.erased_identity_links) {
    if (!isObject(e) || !isUuid(e.identity_link_id) || !(CHANNEL_TYPES as readonly unknown[]).includes(e.channel_type)) return null;
  }
  const retained: RetainedLink[] = [];
  for (const r of body.retained_identity_links) {
    if (!isObject(r) || !isUuid(r.identity_link_id)) return null;
    if (!(CHANNEL_TYPES as readonly unknown[]).includes(r.channel_type)) return null;
    if (!(RETAINED_REASONS as readonly unknown[]).includes(r.reason)) return null;
    retained.push({ identity_link_id: r.identity_link_id.toLowerCase(), channel_type: r.channel_type as ChannelType, reason: r.reason as RetainedReason });
  }
  if (body.erasure_complete !== (retained.length === 0)) return null;
  return {
    account_id: accountId,
    link_ended: body.link_ended,
    erased_account_links: body.erased_account_links,
    erased_review_cases: body.erased_review_cases,
    erased_identity_links: body.erased_identity_links.length,
    erasure_complete: body.erasure_complete,
    retained,
  };
}

// ── Client ─────────────────────────────────────────────────────────────────────

export type CoreEraseErrorCode = "CORE_UNAVAILABLE" | "CORE_RATE_LIMITED" | "CORE_REFUSED" | "CORE_INVALID_REQUEST" | "CORE_CONTRACT_VIOLATION";
export interface CoreEraseError {
  readonly code: CoreEraseErrorCode;
  /** From `retry-after` on 429 (seconds, floor 1). */
  readonly retryAfterSeconds?: number;
}

export interface CoreErasureClient {
  erase(accountId: string): Promise<Result<AccountBasisErasure, CoreEraseError>>;
}

export function createCoreErasureClient(options: {
  readonly baseUrl: string;
  /** Core service credential for `wasla-trust`. Never printed or logged. */
  readonly serviceToken: string;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
}): CoreErasureClient {
  const doFetch = options.fetch ?? fetch;
  const timeout = options.timeoutMs ?? 5000;
  return {
    async erase(accountId) {
      let response: Response;
      let text: string;
      try {
        response = await doFetch(new URL(CORE_ERASE_PATH, options.baseUrl), {
          method: "POST",
          headers: {
            authorization: `Bearer ${options.serviceToken}`,
            "content-type": "application/json",
            "x-correlation-id": `wasla-trust-${randomUUID()}`,
          },
          body: JSON.stringify({ account_id: accountId, reason: CORE_ERASE_REASON }),
          signal: AbortSignal.timeout(timeout),
        });
        text = await response.text();
      } catch {
        return err({ code: "CORE_UNAVAILABLE" });
      }
      const status = response.status;
      if (status === 200) {
        let json: unknown;
        try {
          json = JSON.parse(text);
        } catch {
          return err({ code: "CORE_CONTRACT_VIOLATION" });
        }
        const parsed = parseAccountBasisErasure(json, accountId);
        return parsed === null ? err({ code: "CORE_CONTRACT_VIOLATION" }) : ok(parsed);
      }
      if (status === 429) {
        const raw = response.headers.get("retry-after");
        const seconds = raw !== null && /^\d{1,6}$/.test(raw.trim()) ? Math.max(1, Number(raw.trim())) : undefined;
        return err({ code: "CORE_RATE_LIMITED", ...(seconds === undefined ? {} : { retryAfterSeconds: seconds }) });
      }
      if (status >= 500 || status === 408) return err({ code: "CORE_UNAVAILABLE" });
      if (status === 401 || status === 403) return err({ code: "CORE_REFUSED" });
      if (status === 400 || status === 422) return err({ code: "CORE_INVALID_REQUEST" });
      return err({ code: "CORE_CONTRACT_VIOLATION" });
    },
  };
}

// ── Ledger ─────────────────────────────────────────────────────────────────────

/**
 * Same configuration as the account-links client (TRUST_CORE_LINKS_URL + TRUST_CORE_SERVICE_TOKEN,
 * both or neither, https in production): validation is delegated to `coreLinksClientFromEnv` so the
 * two can never disagree. Throws CoreLinksConfigRefused on a half or invalid configuration.
 */
export function coreErasureClientFromEnv(env: Readonly<Record<string, string | undefined>>, fetchImpl?: typeof fetch): CoreErasureClient | null {
  if (coreLinksClientFromEnv(env, fetchImpl) === null) return null;
  return createCoreErasureClient({ baseUrl: env.TRUST_CORE_LINKS_URL!, serviceToken: env.TRUST_CORE_SERVICE_TOKEN!, ...(fetchImpl ? { fetch: fetchImpl } : {}) });
}

export type CoreErasureLastError = CoreEraseErrorCode | "CORE_ERASURE_DISABLED";

export interface CoreErasureRecord {
  readonly account_id: string;
  readonly state: CoreErasureState;
  readonly attempts: number;
  readonly requested_at: string;
  readonly updated_at: string;
  readonly next_attempt_at: string | null;
  readonly completed_at: string | null;
  readonly last_error: CoreErasureLastError | null;
  readonly link_ended: boolean;
  readonly erased_account_links: number;
  readonly erased_review_cases: number;
  readonly erased_identity_links: number;
  readonly retained: readonly RetainedLink[];
}

export interface CoreErasureStoreFailure {
  readonly code: "CORE_ERASURE_STORE_FAILED";
}

export interface CoreErasureStore {
  get(accountId: string): Promise<Result<CoreErasureRecord | null, CoreErasureStoreFailure>>;
  /** Insert a `pending` row due now, or return the existing row unchanged (a repeated request). */
  open(accountId: string, at: string): Promise<Result<CoreErasureRecord, CoreErasureStoreFailure>>;
  /**
   * Write the outcome of one attempt that started from `base` and append the transition, merged
   * with the stored row by `mergeAttempt` under the row lock: `complete` is never left, counts are
   * added as this attempt's delta, and a stale failed attempt never overwrites a newer answer.
   */
  record(next: CoreErasureRecord, base: CoreErasureRecord): Promise<Result<CoreErasureRecord, CoreErasureStoreFailure>>;
  /** Claim up to `limit` rows due at `at` (not `complete`), pushing their next attempt by `leaseMs`. */
  claimDue(at: string, limit: number, leaseMs: number): Promise<Result<readonly CoreErasureRecord[], CoreErasureStoreFailure>>;
  /** Transition log for one account (no raw values exist to return). */
  events(accountId: string): Promise<Result<readonly CoreErasureEvent[], CoreErasureStoreFailure>>;
}

export interface CoreErasureEvent {
  readonly from_state: CoreErasureState | null;
  readonly to_state: CoreErasureState;
  readonly attempt: number;
  readonly error: CoreErasureLastError | null;
  readonly retained: number;
  readonly at: string;
}

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/**
 * How one attempt's outcome `next`, computed from the row it read (`base`), lands on the row that
 * is stored now (`cur`). Both stores apply it under their row lock (PostgreSQL: `for update`).
 *
 * The inline attempt in `request()` and the retry worker can hold the same row at once (`open()`
 * makes it due immediately), and a lease can run out while Core is slow. So:
 * - `complete` is terminal: `cur` is returned unchanged and nothing is appended.
 * - Counts are added as this attempt's delta (`next - base`, floor 0), never overwritten, so a
 *   slower zero-count answer cannot erase the evidence of a faster one.
 * - `attempts` is added the same way, so two concurrent calls to Core count as two attempts.
 * - If another attempt was recorded since `base` (attempts or updated_at moved), an outcome that
 *   is not an answer from Core (pending/failed/disabled) keeps the stored state, retained links,
 *   schedule and error; it is still appended to the event trail as `cur.state -> cur.state`.
 * - The event's `from_state` is the stored state, not the possibly stale `base.state`.
 * Returns `null` when nothing may be written.
 */
export function mergeAttempt(cur: CoreErasureRecord, base: CoreErasureRecord, next: CoreErasureRecord): { readonly row: CoreErasureRecord; readonly event: CoreErasureEvent } | null {
  if (cur.state === "complete") return null;
  const delta = (k: "erased_account_links" | "erased_review_cases" | "erased_identity_links") => cur[k] + Math.max(0, next[k] - base[k]);
  const attempts = cur.attempts + Math.max(0, next.attempts - base.attempts);
  const counts = {
    link_ended: cur.link_ended || next.link_ended,
    erased_account_links: delta("erased_account_links"),
    erased_review_cases: delta("erased_review_cases"),
    erased_identity_links: delta("erased_identity_links"),
  };
  const stale = cur.attempts !== base.attempts || cur.updated_at !== base.updated_at;
  const answered = next.state === "complete" || next.state === "retained";
  const row: CoreErasureRecord =
    stale && !answered
      ? { ...cur, ...counts, attempts, updated_at: next.updated_at > cur.updated_at ? next.updated_at : cur.updated_at }
      : { ...next, ...counts, attempts };
  return {
    row,
    event: { from_state: cur.state, to_state: row.state, attempt: attempts, error: next.last_error, retained: row.retained.length, at: next.updated_at },
  };
}

export function createMemoryCoreErasureStore(): CoreErasureStore {
  const rows = new Map<string, CoreErasureRecord>();
  const log = new Map<string, CoreErasureEvent[]>();
  const append = (id: string, e: CoreErasureEvent) => log.set(id, [...(log.get(id) ?? []), e]);
  return {
    async get(accountId) {
      const r = rows.get(accountId);
      return ok(r === undefined ? null : clone(r));
    },
    async open(accountId, at) {
      const existing = rows.get(accountId);
      if (existing !== undefined) return ok(clone(existing));
      const r = initialRecord(accountId, at);
      rows.set(accountId, r);
      append(accountId, { from_state: null, to_state: "pending", attempt: 0, error: null, retained: 0, at });
      return ok(clone(r));
    },
    async record(next, base) {
      const cur = rows.get(next.account_id);
      if (cur === undefined) return ok(clone(next));
      const merged = mergeAttempt(cur, base, next);
      if (merged === null) return ok(clone(cur));
      rows.set(next.account_id, clone(merged.row));
      append(next.account_id, merged.event);
      return ok(clone(merged.row));
    },
    async claimDue(at, limit, leaseMs) {
      const due = [...rows.values()]
        .filter((r) => r.state !== "complete" && r.next_attempt_at !== null && r.next_attempt_at <= at)
        .sort((a, b) => (a.next_attempt_at! < b.next_attempt_at! ? -1 : 1))
        .slice(0, limit);
      const lease = new Date(Date.parse(at) + leaseMs).toISOString();
      for (const r of due) rows.set(r.account_id, { ...r, next_attempt_at: lease });
      return ok(due.map(clone));
    },
    async events(accountId) {
      return ok(clone(log.get(accountId) ?? []));
    },
  };
}

export function initialRecord(accountId: string, at: string): CoreErasureRecord {
  return {
    account_id: accountId,
    state: "pending",
    attempts: 0,
    requested_at: at,
    updated_at: at,
    next_attempt_at: at,
    completed_at: null,
    last_error: null,
    link_ended: false,
    erased_account_links: 0,
    erased_review_cases: 0,
    erased_identity_links: 0,
    retained: [],
  };
}

// ── Service ────────────────────────────────────────────────────────────────────

export interface CoreErasureCadence {
  /** First retry after a retryable failure; doubles per attempt up to `maxBackoffMs`. */
  readonly baseBackoffMs: number;
  readonly maxBackoffMs: number;
  /** Re-ask Core about retained links (Core also re-checks on unlink; this is the safety net). */
  readonly retainedRecheckMs: number;
}

export const CORE_ERASURE_CADENCE_DEFAULT: CoreErasureCadence = Object.freeze({
  baseBackoffMs: 60_000,
  maxBackoffMs: 6 * 60 * 60_000,
  retainedRecheckMs: 24 * 60 * 60_000,
});

export interface CoreErasureView {
  readonly state: CoreErasureState;
  /** True only for `complete`. `retained`, `pending` and `failed` are not erasure. */
  readonly complete: boolean;
  readonly attempts: number;
  readonly last_error: CoreErasureLastError | null;
  readonly next_attempt_at: string | null;
  readonly completed_at: string | null;
  readonly link_ended: boolean;
  readonly erased: { readonly account_links: number; readonly review_cases: number; readonly identity_links: number };
  readonly retained: readonly RetainedLink[];
  readonly owner: "wasla-core";
}

export function viewOf(r: CoreErasureRecord): CoreErasureView {
  return {
    state: r.state,
    complete: r.state === "complete",
    attempts: r.attempts,
    last_error: r.last_error,
    next_attempt_at: r.next_attempt_at,
    completed_at: r.completed_at,
    link_ended: r.link_ended,
    erased: { account_links: r.erased_account_links, review_cases: r.erased_review_cases, identity_links: r.erased_identity_links },
    retained: r.retained.map((x) => ({ ...x })),
    owner: "wasla-core",
  };
}

export interface CoreErasureService {
  /** Open (or reuse) the ledger row for this account and make one attempt now. Idempotent. */
  request(accountId: string): Promise<Result<CoreErasureView, CoreErasureStoreFailure>>;
  status(accountId: string): Promise<Result<CoreErasureView | null, CoreErasureStoreFailure>>;
  /** One scheduled pass: attempts every due row once. */
  retryDue(limit?: number): Promise<Result<RetryPass, CoreErasureStoreFailure>>;
}

export interface RetryPass {
  readonly attempted: number;
  readonly complete: number;
  readonly retained: number;
  readonly pending: number;
  readonly failed: number;
}

export function createCoreErasureService(options: {
  readonly store: CoreErasureStore;
  readonly core: CoreErasureClient | null;
  readonly cadence?: CoreErasureCadence;
  readonly now?: () => Date;
}): CoreErasureService {
  const now = options.now ?? (() => new Date());
  const cadence = options.cadence ?? CORE_ERASURE_CADENCE_DEFAULT;
  const { store, core } = options;
  const later = (at: string, ms: number) => new Date(Date.parse(at) + ms).toISOString();
  const backoff = (attempts: number) => Math.min(cadence.baseBackoffMs * 2 ** Math.max(0, attempts - 1), cadence.maxBackoffMs);

  async function attempt(cur: CoreErasureRecord): Promise<Result<CoreErasureRecord, CoreErasureStoreFailure>> {
    if (cur.state === "complete") return ok(cur);
    const at = now().toISOString();
    if (core === null) {
      // Not configured: stays pending and due, so the first run with a Core client sends it.
      return store.record({ ...cur, state: "pending", updated_at: at, next_attempt_at: at, last_error: "CORE_ERASURE_DISABLED" }, cur);
    }
    const attempts = cur.attempts + 1;
    const r = await core.erase(cur.account_id);
    if (r.ok) {
      const v = r.value;
      const counts = {
        link_ended: cur.link_ended || v.link_ended,
        erased_account_links: cur.erased_account_links + v.erased_account_links,
        erased_review_cases: cur.erased_review_cases + v.erased_review_cases,
        erased_identity_links: cur.erased_identity_links + v.erased_identity_links,
      };
      if (v.erasure_complete) {
        return store.record({ ...cur, ...counts, state: "complete", attempts, updated_at: at, completed_at: at, next_attempt_at: null, last_error: null, retained: [] }, cur);
      }
      return store.record(
        { ...cur, ...counts, state: "retained", attempts, updated_at: at, next_attempt_at: later(at, cadence.retainedRecheckMs), last_error: null, retained: v.retained },
        cur,
      );
    }
    const e = r.error;
    if (e.code === "CORE_UNAVAILABLE" || e.code === "CORE_RATE_LIMITED") {
      const wait = Math.max(backoff(attempts), (e.retryAfterSeconds ?? 0) * 1000);
      // A retained row stays retained (Core already answered); otherwise pending.
      const state: CoreErasureState = cur.state === "retained" ? "retained" : "pending";
      return store.record({ ...cur, state, attempts, updated_at: at, next_attempt_at: later(at, wait), last_error: e.code }, cur);
    }
    return store.record({ ...cur, state: "failed", attempts, updated_at: at, next_attempt_at: later(at, cadence.maxBackoffMs), last_error: e.code }, cur);
  }

  return {
    async request(accountId) {
      if (!UUID.test(accountId)) return err({ code: "CORE_ERASURE_STORE_FAILED" });
      const opened = await store.open(accountId, now().toISOString());
      if (!opened.ok) return opened;
      const done = await attempt(opened.value);
      return done.ok ? ok(viewOf(done.value)) : done;
    },
    async status(accountId) {
      const r = await store.get(accountId);
      if (!r.ok) return r;
      return ok(r.value === null ? null : viewOf(r.value));
    },
    async retryDue(limit = 50) {
      const pass = { attempted: 0, complete: 0, retained: 0, pending: 0, failed: 0 };
      if (core === null) return ok(pass);
      const claimed = await store.claimDue(now().toISOString(), limit, cadence.baseBackoffMs);
      if (!claimed.ok) return claimed;
      for (const row of claimed.value) {
        const r = await attempt(row);
        if (!r.ok) return r;
        pass.attempted += 1;
        pass[r.value.state] += 1;
      }
      return ok(pass);
    },
  };
}
