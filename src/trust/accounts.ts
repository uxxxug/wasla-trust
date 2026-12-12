/**
 * الغرض: حالاتُ استخدامِ الحسابِ الأصيلِ في Trust (TR-8، ADR 0001): التسجيلُ والدخولُ وإصدارُ
 *   الجلساتِ المعتمةِ وإبطالُها، وحياةُ الحسابِ (active/suspended)، والأدوارُ الداخليّةُ
 *   (member/reviewer/admin)، واستعادةُ الوصولِ برمزٍ لمرّةٍ واحدة، وحدُّ محاولاتِ الدخول.
 * الحالة: منفَّذ. طبقةُ استخدامٍ بلا قاعدةٍ ولا HTTP: كلُّ حكمٍ هنا، والمخزنُ منفذٌ يُحقَن.
 * ينتمي إلى: trust
 *
 * ## الاستقلالُ عن Core
 *
 * لا يقرأُ هذا الملفُّ ولا يكتبُ `identity_id` ولا يتّصلُ بـCore. الحسابُ هويّةٌ يملكُها Trust
 * وحدَه؛ وضعُ Core (TR-6) مسارُ مصادقةٍ آخرُ لا صلةَ له بهذا الحساب (لا ربطَ ضمنيّاً ولا صريحاً).
 *
 * ## الأمانُ (انظر `docs/SECURITY.md` S-12)
 *
 * - كلمةُ المرورِ لا تُخزَّنُ ولا تُسجَّلُ؛ يُخزَّنُ ناتجُ scrypt وحدَه (`src/auth/password.ts`).
 * - رمزُ الجلسةِ والاستعادةِ معتمٌ (2^256)، ولا يُخزَّنُ إلّا sha256 منه (`src/auth/tokens.ts`).
 * - الدخولُ محدودٌ: خمسُ محاولاتٍ فاشلةٍ في نافذةِ ربعِ ساعةٍ ⇒ `RATE_LIMITED`، والقفلُ لا يمتدُّ
 *   بالمحاولاتِ المحجوبةِ نفسِها (تُسجَّلُ `blocked` ولا تُحتسَبُ فشلاً جديداً).
 * - بريدٌ غيرُ موجودٍ يُكلِّفُ التحقّقَ نفسَه (تجزئةٌ وهميّة) كي لا يفرقَ زمنُ الردِّ بينَه وبينَ
 *   كلمةِ مرورٍ خاطئة.
 * - طلبُ الاستعادةِ يعيدُ النجاحَ نفسَه دائماً (لا كشفَ لوجودِ الحساب)، والرمزُ يُسلَّمُ عبرَ منفذِ
 *   تسليمٍ يُحقَن؛ لا يُعادُ في جسمِ الجوابِ أبداً.
 * - الحسابُ الموقوفُ لا تُقبلُ جلساتُه ولا دخولُه، ويُوقَفُ بعدَ التحقّقِ من كلمةِ المرورِ فقط.
 */

import { err, ok, type Result } from "../domain/result.js";
import { hashPassword, passwordProblem, verifyPassword } from "../auth/password.js";
import { bearerToken, hashToken, newAccountId, newOpaqueToken } from "../auth/tokens.js";

export const ACCOUNT_ROLES = ["member", "reviewer", "admin"] as const;
export type AccountRole = (typeof ACCOUNT_ROLES)[number];
export const ACCOUNT_STATUSES = ["active", "suspended"] as const;
export type AccountStatus = (typeof ACCOUNT_STATUSES)[number];

export const ACCOUNT_LIMITS = Object.freeze({
  /** محاولاتُ دخولٍ فاشلةٌ مسموحةٌ في النافذة. */
  maxFailedLogins: 5,
  loginWindowMs: 15 * 60 * 1000,
  /** طلباتُ استعادةٍ مسموحةٌ للبريدِ نفسِه في الساعة. */
  maxRecoveryRequests: 5,
  recoveryWindowMs: 60 * 60 * 1000,
  /** عمرُ الجلسةِ وعمرُ رمزِ الاستعادة. */
  sessionTtlMs: 12 * 60 * 60 * 1000,
  recoveryTtlMs: 30 * 60 * 1000,
  emailMaxLength: 254,
});

export type AccountErrorCode =
  | "INVALID_REQUEST"
  | "INVALID_EMAIL"
  | "WEAK_PASSWORD"
  | "EMAIL_TAKEN"
  | "INVALID_CREDENTIALS"
  | "ACCOUNT_SUSPENDED"
  | "RATE_LIMITED"
  | "UNAUTHENTICATED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "RECOVERY_TOKEN_INVALID"
  | "ACCOUNT_STORE_UNAVAILABLE";

export interface AccountRecord {
  readonly account_id: string;
  readonly email: string;
  readonly password_hash: string;
  readonly role: AccountRole;
  readonly status: AccountStatus;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface SessionRecord {
  readonly session_id: string;
  readonly account_id: string;
  readonly token_hash: string;
  readonly created_at: string;
  readonly expires_at: string;
  readonly revoked_at: string | null;
}

export interface RecoveryRecord {
  readonly token_id: string;
  readonly account_id: string;
  readonly token_hash: string;
  readonly created_at: string;
  readonly expires_at: string;
}

export type AttemptScope = "login" | "recovery";
export type AttemptResult = "failed" | "succeeded" | "blocked";

export interface AuditEntryInput {
  readonly event: string;
  readonly account_id: string | null;
  readonly actor_account_id: string | null;
  readonly detail: string | null;
}

export interface SessionAuditInput {
  readonly event: string;
  readonly actor_account_id: string | null;
  readonly detail: string | null;
}

export interface RecoveryAuditInput {
  readonly event: string;
  readonly detail: string | null;
}

export interface AuditRecord {
  readonly id: number;
  readonly account_id: string | null;
  readonly actor_account_id: string | null;
  readonly event: string;
  readonly detail: string | null;
  readonly created_at: string;
}

export interface AccountStoreFailure {
  readonly code: "ACCOUNT_STORE_FAILED";
}

const STORE_FAILED: AccountStoreFailure = { code: "ACCOUNT_STORE_FAILED" };

export interface AccountStore {
  readonly register: (input: {
    readonly account: AccountRecord;
    readonly at: Date;
    readonly audit: AuditEntryInput;
  }) => Promise<Result<"ok" | "email_taken", AccountStoreFailure>>;
  readonly accountByEmail: (email: string) => Promise<Result<AccountRecord | null, AccountStoreFailure>>;
  readonly accountById: (accountId: string) => Promise<Result<AccountRecord | null, AccountStoreFailure>>;
  readonly sessionByTokenHash: (
    tokenHash: string,
    at: Date,
  ) => Promise<Result<{ readonly session: SessionRecord; readonly account: AccountRecord } | null, AccountStoreFailure>>;
  readonly issueSession: (input: {
    readonly session: SessionRecord;
    readonly at: Date;
    readonly audit: AuditEntryInput;
  }) => Promise<Result<void, AccountStoreFailure>>;
  readonly revokeSession: (input: {
    readonly tokenHash: string;
    readonly at: Date;
    readonly audit: SessionAuditInput;
  }) => Promise<Result<boolean, AccountStoreFailure>>;
  readonly recordAttempt: (input: {
    readonly scope: AttemptScope;
    readonly keyHash: string;
    readonly accountId: string | null;
    readonly result: AttemptResult;
    readonly at: Date;
    readonly audit: AuditEntryInput;
  }) => Promise<Result<void, AccountStoreFailure>>;
  readonly attemptCount: (input: {
    readonly scope: AttemptScope;
    readonly keyHash: string;
    readonly since: Date;
    readonly result?: AttemptResult;
  }) => Promise<Result<number, AccountStoreFailure>>;
  readonly requestRecovery: (input: {
    readonly token: RecoveryRecord;
    readonly at: Date;
    readonly audit: AuditEntryInput;
  }) => Promise<Result<void, AccountStoreFailure>>;
  /** يستهلكُ الرمزَ ويغيّرُ كلمةَ المرورِ ويُبطلُ كلَّ الجلساتِ في معاملةٍ واحدة. يعيدُ `account_id` أو `null`. */
  readonly completeRecovery: (input: {
    readonly tokenHash: string;
    readonly passwordHash: string;
    readonly at: Date;
    readonly audit: RecoveryAuditInput;
  }) => Promise<Result<string | null, AccountStoreFailure>>;
  readonly updateAccount: (input: {
    readonly accountId: string;
    readonly status?: AccountStatus;
    readonly role?: AccountRole;
    readonly at: Date;
    readonly audit: AuditEntryInput;
  }) => Promise<Result<AccountRecord | null, AccountStoreFailure>>;
  readonly auditEntries: (accountId?: string) => Promise<Result<readonly AuditRecord[], AccountStoreFailure>>;
}

export interface PublicAccount {
  readonly account_id: string;
  readonly email: string;
  readonly role: AccountRole;
  readonly status: AccountStatus;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface SessionGrant {
  readonly token: string;
  readonly expires_at: string;
  readonly account: PublicAccount;
}

export interface SessionView {
  readonly session_id: string;
  readonly expires_at: string;
  readonly account: PublicAccount;
}

/** ما يُسلَّمُ عبرَ منفذِ الاستعادةِ — لا يُعادُ في أيِّ جوابِ HTTP. */
export interface RecoveryDelivery {
  readonly account_id: string;
  readonly email: string;
  readonly token: string;
}

export interface AccountServiceOptions {
  readonly store: AccountStore;
  readonly now?: () => Date;
  readonly newId?: () => string;
  readonly newToken?: () => string;
  /** منفذُ تسليمِ رمزِ الاستعادةِ (بريدٌ في الإنتاج). غيابُه يعني عدمَ تسليمٍ — لا يُعادُ الرمزُ في الجواب. */
  readonly deliverRecovery?: (delivery: RecoveryDelivery) => void | Promise<void>;
}

export interface AccountService {
  readonly register: (body: unknown) => Promise<Result<SessionGrant, AccountErrorCode>>;
  readonly login: (body: unknown) => Promise<Result<SessionGrant, AccountErrorCode>>;
  readonly session: (token: string | null) => Promise<Result<SessionView, AccountErrorCode>>;
  readonly logout: (token: string | null) => Promise<Result<void, AccountErrorCode>>;
  readonly requestRecovery: (body: unknown) => Promise<Result<void, AccountErrorCode>>;
  readonly confirmRecovery: (body: unknown) => Promise<Result<void, AccountErrorCode>>;
  readonly updateAccount: (
    token: string | null,
    accountId: string,
    body: unknown,
  ) => Promise<Result<PublicAccount, AccountErrorCode>>;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{20,512}$/;

/**
 * تجزئةٌ وهميّةٌ صالحةٌ ليُكلِّفَ بريدٌ مجهولٌ التحقّقَ نفسَه. ليست سرّاً: تجزئةُ عبارةٍ عشوائيّة،
 * ولا تُطابقُ أيَّ كلمةِ مرورٍ يُدخِلُها أحد.
 */
const DUMMY_HASH =
  "scrypt$16384$8$1$d2FzbGEtdHJ1c3QtZHVtbXk$BzQDulIDT1TTnLx0yGjPz6Ajz9W18PjQNrtWS_3nTEM";

function record(body: unknown): Record<string, unknown> | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  return body as Record<string, unknown>;
}

function exactKeys(body: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(body).every((key) => allowed.includes(key));
}

/** بريدٌ موحَّدٌ (trim ثمَّ lower) أو `null`. الموحَّدُ هو ما يُخزَّنُ ويُفهرَسُ ويُقارَن. */
export function canonicalEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  if (email.length < 3 || email.length > ACCOUNT_LIMITS.emailMaxLength) return null;
  if (!EMAIL.test(email)) return null;
  return email;
}

export function isAccountRole(value: unknown): value is AccountRole {
  return typeof value === "string" && (ACCOUNT_ROLES as readonly string[]).includes(value);
}

export function isAccountStatus(value: unknown): value is AccountStatus {
  return typeof value === "string" && (ACCOUNT_STATUSES as readonly string[]).includes(value);
}

export function publicAccount(account: AccountRecord): PublicAccount {
  return {
    account_id: account.account_id,
    email: account.email,
    role: account.role,
    status: account.status,
    created_at: account.created_at,
    updated_at: account.updated_at,
  };
}

function isToken(value: unknown): value is string {
  return typeof value === "string" && TOKEN_SHAPE.test(value);
}

export function createAccountService(options: AccountServiceOptions): AccountService {
  const store = options.store;
  const now = options.now ?? (() => new Date());
  const newId = options.newId ?? newAccountId;
  const newToken = options.newToken ?? newOpaqueToken;
  const deliver = options.deliverRecovery ?? (() => {});

  function audit(
    event: string,
    accountId: string | null,
    actorId: string | null = null,
    detail: string | null = null,
  ): AuditEntryInput {
    return { event, account_id: accountId, actor_account_id: actorId, detail };
  }

  function grant(account: AccountRecord, token: string, expiresAt: string): SessionGrant {
    return { token, expires_at: expiresAt, account: publicAccount(account) };
  }

  async function issue(account: AccountRecord, at: Date, event: string): Promise<Result<SessionGrant, AccountErrorCode>> {
    const token = newToken();
    const session: SessionRecord = {
      session_id: newId(),
      account_id: account.account_id,
      token_hash: hashToken(token),
      created_at: at.toISOString(),
      expires_at: new Date(at.getTime() + ACCOUNT_LIMITS.sessionTtlMs).toISOString(),
      revoked_at: null,
    };
    const issued = await store.issueSession({
      session,
      at,
      audit: audit(event, account.account_id, null, null),
    });
    if (!issued.ok) return err("ACCOUNT_STORE_UNAVAILABLE");
    return ok(grant(account, token, session.expires_at));
  }

  async function resolve(token: string | null, at: Date): Promise<Result<{ account: AccountRecord; session: SessionRecord }, AccountErrorCode>> {
    if (token === null) return err("UNAUTHENTICATED");
    const found = await store.sessionByTokenHash(hashToken(token), at);
    if (!found.ok) return err("ACCOUNT_STORE_UNAVAILABLE");
    if (found.value === null) return err("UNAUTHENTICATED");
    if (found.value.account.status !== "active") return err("UNAUTHENTICATED");
    return ok(found.value);
  }

  return {
    register: async (body) => {
      const input = record(body);
      if (input === null || !exactKeys(input, ["email", "password"])) return err("INVALID_REQUEST");
      const email = canonicalEmail(input.email);
      if (email === null) return err("INVALID_EMAIL");
      const problem = passwordProblem(input.password);
      if (problem !== null) return err("WEAK_PASSWORD");
      const at = now();
      const passwordHash = await hashPassword(input.password as string);
      const account: AccountRecord = {
        account_id: newId(),
        email,
        password_hash: passwordHash,
        role: "member",
        status: "active",
        created_at: at.toISOString(),
        updated_at: at.toISOString(),
      };
      const created = await store.register({
        account,
        at,
        audit: audit("account.registered", account.account_id, null, null),
      });
      if (!created.ok) return err("ACCOUNT_STORE_UNAVAILABLE");
      if (created.value === "email_taken") return err("EMAIL_TAKEN");
      return issue(account, at, "session.issued");
    },

    login: async (body) => {
      const input = record(body);
      if (input === null || !exactKeys(input, ["email", "password"])) return err("INVALID_REQUEST");
      const email = canonicalEmail(input.email);
      if (email === null) return err("INVALID_REQUEST");
      if (typeof input.password !== "string" || input.password.length === 0 || input.password.length > 1024) {
        return err("INVALID_REQUEST");
      }
      const at = now();
      const keyHash = hashToken(email);
      const since = new Date(at.getTime() - ACCOUNT_LIMITS.loginWindowMs);
      const attempts = await store.attemptCount({ scope: "login", keyHash, since, result: "failed" });
      if (!attempts.ok) return err("ACCOUNT_STORE_UNAVAILABLE");
      if (attempts.value >= ACCOUNT_LIMITS.maxFailedLogins) {
        await store.recordAttempt({
          scope: "login",
          keyHash,
          accountId: null,
          result: "blocked",
          at,
          audit: audit("login.blocked", null, null, "rate_limited"),
        });
        return err("RATE_LIMITED");
      }

      const found = await store.accountByEmail(email);
      if (!found.ok) return err("ACCOUNT_STORE_UNAVAILABLE");
      const account = found.value;
      const matches = await verifyPassword(
        input.password,
        account === null ? DUMMY_HASH : account.password_hash,
      );
      if (account === null || !matches) {
        await store.recordAttempt({
          scope: "login",
          keyHash,
          accountId: account?.account_id ?? null,
          result: "failed",
          at,
          audit: audit("login.failed", account?.account_id ?? null, null, "invalid_credentials"),
        });
        return err("INVALID_CREDENTIALS");
      }
      if (account.status !== "active") {
        await store.recordAttempt({
          scope: "login",
          keyHash,
          accountId: account.account_id,
          result: "blocked",
          at,
          audit: audit("login.blocked", account.account_id, null, "account_suspended"),
        });
        return err("ACCOUNT_SUSPENDED");
      }
      await store.recordAttempt({
        scope: "login",
        keyHash,
        accountId: account.account_id,
        result: "succeeded",
        at,
        audit: audit("login.succeeded", account.account_id, null, null),
      });
      return issue(account, at, "session.issued");
    },

    session: async (token) => {
      const at = now();
      const resolved = await resolve(token, at);
      if (!resolved.ok) return resolved;
      return ok({
        session_id: resolved.value.session.session_id,
        expires_at: resolved.value.session.expires_at,
        account: publicAccount(resolved.value.account),
      });
    },

    logout: async (token) => {
      if (token === null) return err("UNAUTHENTICATED");
      const at = now();
      const result = await store.revokeSession({
        tokenHash: hashToken(token),
        at,
        audit: { event: "session.revoked", actor_account_id: null, detail: null },
      });
      if (!result.ok) return err("ACCOUNT_STORE_UNAVAILABLE");
      if (!result.value) return err("UNAUTHENTICATED");
      return ok(undefined);
    },

    requestRecovery: async (body) => {
      const input = record(body);
      if (input === null || !exactKeys(input, ["email"])) return err("INVALID_REQUEST");
      const email = canonicalEmail(input.email);
      if (email === null) return err("INVALID_EMAIL");
      const at = now();
      const keyHash = hashToken(email);
      const since = new Date(at.getTime() - ACCOUNT_LIMITS.recoveryWindowMs);
      const recent = await store.attemptCount({ scope: "recovery", keyHash, since });
      if (!recent.ok) return err("ACCOUNT_STORE_UNAVAILABLE");

      const found = await store.accountByEmail(email);
      if (!found.ok) return err("ACCOUNT_STORE_UNAVAILABLE");
      const account = found.value;

      if (recent.value >= ACCOUNT_LIMITS.maxRecoveryRequests) {
        await store.recordAttempt({
          scope: "recovery",
          keyHash,
          accountId: account?.account_id ?? null,
          result: "blocked",
          at,
          audit: audit("recovery.throttled", account?.account_id ?? null, null, "rate_limited"),
        });
        return ok(undefined);
      }

      await store.recordAttempt({
        scope: "recovery",
        keyHash,
        accountId: account?.account_id ?? null,
        result: account === null ? "failed" : "succeeded",
        at,
        audit: audit("recovery.requested", account?.account_id ?? null, null, null),
      });
      if (account === null || account.status !== "active") return ok(undefined);

      const token = newToken();
      const recovery: RecoveryRecord = {
        token_id: newId(),
        account_id: account.account_id,
        token_hash: hashToken(token),
        created_at: at.toISOString(),
        expires_at: new Date(at.getTime() + ACCOUNT_LIMITS.recoveryTtlMs).toISOString(),
      };
      const stored = await store.requestRecovery({
        token: recovery,
        at,
        audit: audit("recovery.issued", account.account_id, null, null),
      });
      if (!stored.ok) return err("ACCOUNT_STORE_UNAVAILABLE");
      try {
        await deliver({ account_id: account.account_id, email: account.email, token });
      } catch {
        // فشلُ التسليمِ لا يجبُ أن يكشفَ وجودَ الحساب؛ الرمزُ يبقى صالحاً لطلبٍ لاحق.
      }
      return ok(undefined);
    },

    confirmRecovery: async (body) => {
      const input = record(body);
      if (input === null || !exactKeys(input, ["token", "new_password"])) return err("INVALID_REQUEST");
      if (!isToken(input.token)) return err("RECOVERY_TOKEN_INVALID");
      const problem = passwordProblem(input.new_password);
      if (problem !== null) return err("WEAK_PASSWORD");
      const at = now();
      const passwordHash = await hashPassword(input.new_password as string);
      const completed = await store.completeRecovery({
        tokenHash: hashToken(input.token),
        passwordHash,
        at,
        audit: { event: "recovery.completed", detail: null },
      });
      if (!completed.ok) return err("ACCOUNT_STORE_UNAVAILABLE");
      if (completed.value === null) return err("RECOVERY_TOKEN_INVALID");
      return ok(undefined);
    },

    updateAccount: async (token, accountId, body) => {
      const at = now();
      const actor = await resolve(token, at);
      if (!actor.ok) return actor;
      if (actor.value.account.role !== "admin") return err("FORBIDDEN");
      if (!UUID.test(accountId)) return err("NOT_FOUND");
      const input = record(body);
      if (input === null || !exactKeys(input, ["status", "role"])) return err("INVALID_REQUEST");
      const hasStatus = input.status !== undefined;
      const hasRole = input.role !== undefined;
      if (!hasStatus && !hasRole) return err("INVALID_REQUEST");
      if (hasStatus && !isAccountStatus(input.status)) return err("INVALID_REQUEST");
      if (hasRole && !isAccountRole(input.role)) return err("INVALID_REQUEST");
      // لا يُغيّرُ المديرُ حالَ نفسِه ولا دورَها: يمنعُ قفلَ النفسِ خارجَ الإدارة.
      if (accountId.toLowerCase() === actor.value.account.account_id) return err("INVALID_REQUEST");

      const status = hasStatus ? (input.status as AccountStatus) : undefined;
      const role = hasRole ? (input.role as AccountRole) : undefined;
      const event = status !== undefined
        ? status === "suspended" ? "account.suspended" : "account.reactivated"
        : "account.role_changed";
      const updated = await store.updateAccount({
        accountId,
        ...(status !== undefined ? { status } : {}),
        ...(role !== undefined ? { role } : {}),
        at,
        audit: audit(event, accountId, actor.value.account.account_id, role ?? status ?? null),
      });
      if (!updated.ok) return err("ACCOUNT_STORE_UNAVAILABLE");
      if (updated.value === null) return err("NOT_FOUND");
      return ok(publicAccount(updated.value));
    },
  };
}

/** يقرأُ رمزَ الحاملِ من رأسِ الطلبِ لمساراتِ الحسابِ الأصيلة (لا علاقةَ له بمصادقةِ Core). */
export { bearerToken };
