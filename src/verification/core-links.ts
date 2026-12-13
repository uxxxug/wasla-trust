/**
 * الغرض: ربطُ حسابِ Trust بهويّةِ Core عبرَ `POST /v1/account-links` (ADR 0027 في Core) وعرضُ قضيّةِ مراجعةِ
 *   التعارضِ **للقراءةِ فقط** عبرَ `GET /v1/account-link-review-cases/{id}` (ADR 0031) — TR-10.
 * الحالة: منفَّذ ومختبَرٌ ضدَّ عقدِ Core المثبَّت (`contracts/core/`) وضدَّ Core حقيقيٍّ في `tests/core-live`.
 * ينتمي إلى: verification
 *
 * ## الحدود (قراراتُ المالك)
 *
 * - **Core يملكُ قضايا المراجعة.** لا طابورَ موازٍ في Trust: هذا العميلُ لا يملكُ نداءً لـ`assign` ولا
 *   `information-*` ولا `decision` ولا `appeal` ولا `unlink` (اختبارٌ يثبّتُ أنّه لا يطلبُ غيرَ المسارين). Trust يحفظُ
 *   معرّفَ القضيّةِ ونسخةً منها للعرضِ وحدَه.
 * - **هويّةُ Trust مستقلّة.** `identity_id` الذي يعيدُه Core لا يُحفَظُ ولا يُعرَض؛ يُحفَظُ `account_link_id` وحدَه.
 * - **التحقّقُ لا يمنحُ صلاحيّة.** الربطُ ولا القضيّةُ ولا قرارُها يغيّرُ دوراً أو صلاحيّةً في Trust
 *   (`grants_permissions: false` في كلِّ جواب).
 * - الربطُ يقومُ على قناةٍ وثّقَها Trust برمز (TR-10)، ويُرسَلُ معرّفُها الدقيقُ كما يشترطُ Core.
 */

import { randomUUID } from "node:crypto";
import { err, ok, type Result } from "../domain/result.js";
import type { ContactChannel, ContactStore } from "./contact.js";

export const CORE_REVIEW_STATUSES = ["open", "in_review", "awaiting_information", "resolved_upheld", "resolved_dismissed", "reopened"] as const;
/** حقولُ `AccountLink` + `AccountLinkResult` الإلزاميّةُ في core-v1.yaml عند الدبّوس — يقارنُها tests/core-live/contract-pin.test.ts بالملفِّ نفسِه. */
export const ACCOUNT_LINK_REQUIRED = ["account_link_id", "identity_id", "system", "account_id", "basis_channel_type", "basis_verified_at", "status", "linked_at", "unlinked_at"] as const;
export const ACCOUNT_LINK_RESULT_REQUIRED = [...ACCOUNT_LINK_REQUIRED, "created", "identity_created"] as const;
/** حقولُ `AccountLinkReviewCase` الإلزاميّة. */
export const REVIEW_CASE_REQUIRED = ["review_case_id", "system", "account_id", "conflict_kind", "status", "decision", "decision_reason", "assigned", "opened_at", "updated_at", "resolved_at"] as const;
export const CORE_CONFLICT_KINDS = ["account_linked_elsewhere", "identity_linked_elsewhere", "verified_channel_inactive"] as const;

/** ما يعرضُه Trust من قضيّةِ Core — حقولُ `AccountLinkReviewCase` في عقدِ Core، بلا أيِّ معرّفِ هويّة. */
export interface CoreReviewCase {
  readonly review_case_id: string;
  readonly system: "wasla-trust";
  readonly account_id: string;
  readonly conflict_kind: (typeof CORE_CONFLICT_KINDS)[number];
  readonly status: (typeof CORE_REVIEW_STATUSES)[number];
  readonly decision: "upheld" | "dismissed" | null;
  readonly decision_reason: string | null;
  readonly assigned: boolean;
  readonly opened_at: string;
  readonly updated_at: string;
  readonly resolved_at: string | null;
}

export type LinkOutcome =
  | { readonly kind: "linked"; readonly account_link_id: string; readonly created: boolean }
  | { readonly kind: "conflict"; readonly review_case_id: string | null };

export type CoreClientError = "CORE_UNAVAILABLE" | "CORE_REFUSED" | "CORE_CONTRACT_VIOLATION" | "CORE_INVALID_REQUEST";

export interface CoreAccountLinksClient {
  link(input: {
    readonly account_id: string;
    readonly channel_type: ContactChannel;
    readonly external_id: string;
    readonly verified_at: string;
  }): Promise<Result<LinkOutcome, CoreClientError>>;
  reviewCase(reviewCaseId: string): Promise<Result<CoreReviewCase | null, CoreClientError>>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isTime = (v: unknown): v is string => typeof v === "string" && DATE_TIME.test(v);
const isUuid = (v: unknown): v is string => typeof v === "string" && UUID.test(v);

/** `AccountLinkResult` في عقدِ Core: الحقولُ المطلوبةُ كلُّها وبأنواعِها، والمنتَجُ Trust. يعيدُ معرّفَ الربطِ وحدَه. */
export function parseAccountLinkResult(body: unknown, accountId: string): { account_link_id: string; created: boolean } | null {
  if (!isObject(body)) return null;
  const required = ACCOUNT_LINK_RESULT_REQUIRED;
  if (!required.every((k) => Object.hasOwn(body, k))) return null;
  if (!isUuid(body.account_link_id) || !isUuid(body.identity_id)) return null;
  if (body.system !== "wasla-trust" || body.account_id !== accountId) return null;
  if (!["telegram", "phone", "email"].includes(body.basis_channel_type as string)) return null;
  if (!isTime(body.basis_verified_at) || !isTime(body.linked_at)) return null;
  if (body.status !== "active" || body.unlinked_at !== null) return null;
  if (typeof body.created !== "boolean" || typeof body.identity_created !== "boolean") return null;
  return { account_link_id: body.account_link_id.toLowerCase(), created: body.created };
}

/** `AccountLinkReviewCase` في عقدِ Core، لقضيّةٍ لـTrust ولهذا الحسابِ وحدَه. */
export function parseReviewCase(body: unknown, accountId: string | null): CoreReviewCase | null {
  if (!isObject(body)) return null;
  const required = REVIEW_CASE_REQUIRED;
  if (!required.every((k) => Object.hasOwn(body, k))) return null;
  if (!isUuid(body.review_case_id) || body.system !== "wasla-trust" || typeof body.account_id !== "string") return null;
  if (accountId !== null && body.account_id !== accountId) return null;
  if (!(CORE_CONFLICT_KINDS as readonly unknown[]).includes(body.conflict_kind)) return null;
  if (!(CORE_REVIEW_STATUSES as readonly unknown[]).includes(body.status)) return null;
  if (body.decision !== null && body.decision !== "upheld" && body.decision !== "dismissed") return null;
  if (body.decision_reason !== null && typeof body.decision_reason !== "string") return null;
  if (typeof body.assigned !== "boolean" || !isTime(body.opened_at) || !isTime(body.updated_at)) return null;
  if (body.resolved_at !== null && !isTime(body.resolved_at)) return null;
  // ما يُعرَضُ فقط — لا يُنسَخُ أيُّ حقلٍ إضافيٍّ قد يضيفُه Core (ولا معرّفُ هويّة).
  return {
    review_case_id: body.review_case_id.toLowerCase(),
    system: "wasla-trust",
    account_id: body.account_id,
    conflict_kind: body.conflict_kind as CoreReviewCase["conflict_kind"],
    status: body.status as CoreReviewCase["status"],
    decision: body.decision as CoreReviewCase["decision"],
    decision_reason: body.decision_reason as string | null,
    assigned: body.assigned,
    opened_at: body.opened_at,
    updated_at: body.updated_at,
    resolved_at: body.resolved_at as string | null,
  };
}

export class CoreLinksConfigRefused extends Error {}

export interface CoreClientOptions {
  readonly baseUrl: string;
  /** اعتمادُ خدمةٍ من Core باسمِ `wasla-trust` ودورِ `service`. لا يُطبَعُ ولا يُسجَّل. */
  readonly serviceToken: string;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
}

export function createCoreAccountLinksClient(options: CoreClientOptions): CoreAccountLinksClient {
  const doFetch = options.fetch ?? fetch;
  const timeout = options.timeoutMs ?? 5000;
  async function call(method: "GET" | "POST", path: string, body?: unknown): Promise<{ status: number; json: unknown } | null> {
    try {
      const response = await doFetch(new URL(path, options.baseUrl), {
        method,
        headers: {
          authorization: `Bearer ${options.serviceToken}`,
          "content-type": "application/json",
          "x-correlation-id": `wasla-trust-${randomUUID()}`,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeout),
      });
      const text = await response.text();
      let json: unknown = null;
      try {
        json = text.length > 0 ? JSON.parse(text) : null;
      } catch {
        json = undefined;
      }
      return { status: response.status, json };
    } catch {
      return null;
    }
  }
  const failure = (status: number): CoreClientError =>
    status === 401 || status === 403 ? "CORE_REFUSED" : status === 400 ? "CORE_INVALID_REQUEST" : status >= 500 || status === 429 || status === 408 ? "CORE_UNAVAILABLE" : "CORE_CONTRACT_VIOLATION";

  return {
    async link(input) {
      const r = await call("POST", "/v1/account-links", input);
      if (r === null) return err("CORE_UNAVAILABLE");
      if (r.status === 200 || r.status === 201) {
        const parsed = parseAccountLinkResult(r.json, input.account_id);
        return parsed === null ? err("CORE_CONTRACT_VIOLATION") : ok({ kind: "linked", ...parsed });
      }
      if (r.status === 409) {
        // ADR 0031: الرفضُ يحملُ `details.review_case_id`. غيابُه ليسَ نجاحاً؛ يُعرَضُ تعارضاً بلا قضيّة.
        const details = isObject(r.json) && isObject(r.json.details) ? r.json.details : {};
        if (!isObject(r.json) || r.json.code !== "conflict") return err("CORE_CONTRACT_VIOLATION");
        const id = isUuid(details.review_case_id) ? details.review_case_id.toLowerCase() : null;
        return ok({ kind: "conflict", review_case_id: id });
      }
      return err(failure(r.status));
    },
    async reviewCase(reviewCaseId) {
      if (!isUuid(reviewCaseId)) return ok(null);
      const r = await call("GET", `/v1/account-link-review-cases/${reviewCaseId}`);
      if (r === null) return err("CORE_UNAVAILABLE");
      if (r.status === 404) return ok(null);
      if (r.status !== 200) return err(failure(r.status));
      const parsed = parseReviewCase(r.json, null);
      return parsed === null ? err("CORE_CONTRACT_VIOLATION") : ok(parsed);
    },
  };
}

/** `TRUST_CORE_LINKS_URL` + `TRUST_CORE_SERVICE_TOKEN`؛ كلاهما أو لا شيء. الإنتاجُ يشترطُ `https`. */
export function coreLinksClientFromEnv(env: Readonly<Record<string, string | undefined>>, fetchImpl?: typeof fetch): CoreAccountLinksClient | null {
  const url = env.TRUST_CORE_LINKS_URL;
  const token = env.TRUST_CORE_SERVICE_TOKEN;
  if ((url === undefined || url === "") && (token === undefined || token === "")) return null;
  if (!url || !token) throw new CoreLinksConfigRefused("TRUST_CORE_LINKS_URL and TRUST_CORE_SERVICE_TOKEN are set together or not at all.");
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new CoreLinksConfigRefused("TRUST_CORE_LINKS_URL is not a URL.");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new CoreLinksConfigRefused("TRUST_CORE_LINKS_URL must be http(s).");
  if (env.NODE_ENV === "production" && parsed.protocol !== "https:") throw new CoreLinksConfigRefused("NODE_ENV=production requires an https TRUST_CORE_LINKS_URL.");
  return createCoreAccountLinksClient({ baseUrl: url, serviceToken: token, ...(fetchImpl ? { fetch: fetchImpl } : {}) });
}

// ── السجلُّ المحلّيّ ─────────────────────────────────────────────────────────

export interface CoreLinkRecord {
  readonly account_id: string;
  readonly status: "linked" | "conflict";
  readonly channel: ContactChannel;
  readonly account_link_id: string | null;
  readonly review_case_id: string | null;
  readonly last_case: CoreReviewCase | null;
  readonly case_read_at: string | null;
  readonly updated_at: string;
}

export interface CoreLinkStoreFailure {
  readonly code: "CORE_LINK_STORE_FAILED";
}

export interface CoreLinkStore {
  get(accountId: string): Promise<Result<CoreLinkRecord | null, CoreLinkStoreFailure>>;
  put(record: CoreLinkRecord): Promise<Result<void, CoreLinkStoreFailure>>;
}

export function createMemoryCoreLinkStore(): CoreLinkStore {
  const rows = new Map<string, CoreLinkRecord>();
  return {
    async get(accountId) {
      const r = rows.get(accountId);
      return ok(r === undefined ? null : (JSON.parse(JSON.stringify(r)) as CoreLinkRecord));
    },
    async put(record) {
      rows.set(record.account_id, JSON.parse(JSON.stringify(record)) as CoreLinkRecord);
      return ok(undefined);
    },
  };
}

// ── الخدمة ───────────────────────────────────────────────────────────────────

export type CoreLinkErrorCode =
  | "INVALID_REQUEST"
  | "CHANNEL_NOT_VERIFIED"
  | "CORE_LINKS_DISABLED"
  | "CORE_LINK_STORE_UNAVAILABLE"
  | CoreClientError;

export interface CoreLinkView {
  readonly status: "not_linked" | "linked" | "conflict";
  readonly channel: ContactChannel | null;
  readonly account_link_id: string | null;
  /** قضيّةُ Core كما قرأها Trust آخرَ مرّة؛ `null` بلا تعارض. للعرضِ وحدَه. */
  readonly review_case: (Omit<CoreReviewCase, "system" | "account_id"> & { readonly read_at: string }) | null;
  /** `false` حينَ تعذّرت قراءةُ Core الآنَ فعُرِضَت النسخةُ المحفوظة. */
  readonly review_case_fresh: boolean;
  readonly review_owner: "wasla-core";
  readonly read_only: true;
  readonly grants_permissions: false;
}

export interface CoreLinkService {
  link(accountId: string, input: unknown): Promise<Result<CoreLinkView, CoreLinkErrorCode>>;
  status(accountId: string): Promise<Result<CoreLinkView, CoreLinkErrorCode>>;
}

export function createCoreLinkService(options: {
  readonly contact: ContactStore;
  readonly links: CoreLinkStore;
  readonly core: CoreAccountLinksClient | null;
  readonly now?: () => Date;
}): CoreLinkService {
  const now = options.now ?? (() => new Date());
  const { links, core } = options;

  function viewOf(r: CoreLinkRecord | null, fresh: boolean): CoreLinkView {
    const c = r?.last_case ?? null;
    return {
      status: r === null ? "not_linked" : r.status,
      channel: r?.channel ?? null,
      account_link_id: r?.account_link_id ?? null,
      review_case:
        c === null
          ? null
          : {
              review_case_id: c.review_case_id,
              conflict_kind: c.conflict_kind,
              status: c.status,
              decision: c.decision,
              decision_reason: c.decision_reason,
              assigned: c.assigned,
              opened_at: c.opened_at,
              updated_at: c.updated_at,
              resolved_at: c.resolved_at,
              read_at: r!.case_read_at!,
            },
      review_case_fresh: fresh,
      review_owner: "wasla-core",
      read_only: true,
      grants_permissions: false,
    };
  }

  /** يقرأُ القضيّةَ من Core ويحفظُ نسختَها؛ تعذّرُ Core ⇒ النسخةُ المحفوظةُ بعلامةِ `review_case_fresh: false`. */
  async function refresh(record: CoreLinkRecord): Promise<Result<CoreLinkView, CoreLinkErrorCode>> {
    if (record.status !== "conflict" || record.review_case_id === null || core === null) return ok(viewOf(record, record.status !== "conflict"));
    const read = await core.reviewCase(record.review_case_id);
    if (!read.ok || read.value === null || read.value.account_id !== record.account_id) return ok(viewOf(record, false));
    const next: CoreLinkRecord = { ...record, last_case: read.value, case_read_at: now().toISOString() };
    const saved = await links.put(next);
    return ok(viewOf(saved.ok ? next : record, true));
  }

  return {
    async link(accountId, input) {
      if (core === null) return err("CORE_LINKS_DISABLED");
      if (typeof input !== "object" || input === null) return err("INVALID_REQUEST");
      const channel = (input as Record<string, unknown>).channel;
      if (channel !== "email" && channel !== "phone") return err("INVALID_REQUEST");
      const verified = await options.contact.channels(accountId);
      if (!verified.ok) return err("CORE_LINK_STORE_UNAVAILABLE");
      const basis = verified.value.find((c) => c.channel === channel);
      if (basis === undefined) return err("CHANNEL_NOT_VERIFIED");
      const outcome = await core.link({ account_id: accountId, channel_type: channel, external_id: basis.destination, verified_at: basis.verified_at });
      if (!outcome.ok) return err(outcome.error);
      const at = now().toISOString();
      const record: CoreLinkRecord =
        outcome.value.kind === "linked"
          ? { account_id: accountId, status: "linked", channel, account_link_id: outcome.value.account_link_id, review_case_id: null, last_case: null, case_read_at: null, updated_at: at }
          : { account_id: accountId, status: "conflict", channel, account_link_id: null, review_case_id: outcome.value.review_case_id, last_case: null, case_read_at: null, updated_at: at };
      const saved = await links.put(record);
      if (!saved.ok) return err("CORE_LINK_STORE_UNAVAILABLE");
      return refresh(record);
    },
    async status(accountId) {
      const found = await links.get(accountId);
      if (!found.ok) return err("CORE_LINK_STORE_UNAVAILABLE");
      if (found.value === null) return ok(viewOf(null, true));
      return refresh(found.value);
    },
  };
}
