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
  /**
   * محاولاتُ دخولٍ فاشلةٌ مسموحةٌ في النافذةِ للبريدِ **من عميلٍ واحد** (أو للبريدِ وحدَه حينَ لا يُعرَفُ العميل).
   * كانَ هذا حدَّ البريدِ من كلِّ العملاء، فكانَ أيُّ أحدٍ يعرفُ بريداً يقفلُه على صاحبِه بخمسِ محاولات.
   */
  maxFailedLogins: 5,
  /**
   * سقفُ البريدِ من **كلِّ** العملاءِ معاً في النافذةِ نفسِها: 10 إخفاقاتٍ لكلِّ بريدٍ في 15 دقيقة — قرارُ المالك
   * (2026-12-18). يسري عُرِفَ العميلُ أم لا، وعلى تخمينِ كلمةِ المرورِ الحاليّةِ في `changePassword`.
   * لا يُغيَّرُ دونَ قرارٍ جديدٍ من المالك.
   */
  maxFailedLoginsPerEmail: 10,
  loginWindowMs: 15 * 60 * 1000,
  /** طلباتُ استعادةٍ مسموحةٌ للبريدِ نفسِه في الساعة. */
  maxRecoveryRequests: 5,
  recoveryWindowMs: 60 * 60 * 1000,
  /** عمرُ الجلسةِ وعمرُ رمزِ الاستعادة. */
  sessionTtlMs: 12 * 60 * 60 * 1000,
  recoveryTtlMs: 30 * 60 * 1000,
  emailMaxLength: 254,
  /**
   * حدودُ العميل (عنوانُ الشبكة) — طبقةٌ ثانيةٌ فوقَ حدِّ البريد: مهاجمٌ يجرّبُ كلمةً واحدةً على
   * آلافِ البُرُد لا يصطدمُ بحدِّ البريدِ أبداً، فيصطدمُ بهذا. قيمٌ غيرُ إنتاجيّةٍ قابلةٌ للضبط.
   */
  maxFailedLoginsPerClient: 50,
  maxRegistrationsPerClient: 20,
  registrationWindowMs: 60 * 60 * 1000,
  /** سقفُ صفحةِ قائمةِ الحساباتِ وصفحةِ سجلِّ التدقيقِ للمدير. */
  maxListLimit: 200,
  /** حجمُ صفحةِ سجلِّ التدقيقِ حينَ لا يُطلَبُ `limit`. */
  defaultAuditLimit: 100,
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
  | "CURRENT_PASSWORD_INVALID"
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

export type AttemptScope = "login" | "recovery" | "login_client" | "register_client";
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
  /**
   * يُنشئُ الحسابَ **وشخصَه في الشبكة** (`trust_person`، `identity_id` = `account_id`) في معاملةٍ واحدة،
   * فلا حسابَ بلا بطاقةٍ ولا بطاقةَ بلا حساب. يعيدُ `wasla_code` المولَّدَ أو `email_taken`.
   */
  readonly register: (input: {
    readonly account: AccountRecord;
    readonly displayName: string | null;
    readonly at: Date;
    readonly audit: AuditEntryInput;
  }) => Promise<Result<{ readonly wasla_code: string } | "email_taken", AccountStoreFailure>>;
  /** الجلساتُ الحيّةُ (غيرُ مُبطَلةٍ وغيرُ منتهية) لحساب، الأحدثُ أوّلاً. */
  readonly sessionsOf: (accountId: string, at: Date) => Promise<Result<readonly SessionRecord[], AccountStoreFailure>>;
  /** يُبطلُ جلسةً واحدةً يملكُها الحسابُ؛ `false` إن لم تكن له أو لم تكن حيّة. */
  readonly revokeSessionById: (input: {
    readonly accountId: string;
    readonly sessionId: string;
    readonly at: Date;
    readonly audit: AuditEntryInput;
  }) => Promise<Result<boolean, AccountStoreFailure>>;
  /** يُبطلُ كلَّ جلساتِ الحسابِ الحيّةِ عدا `exceptSessionId`؛ يعيدُ عددَ ما أُبطِل. */
  readonly revokeSessions: (input: {
    readonly accountId: string;
    readonly exceptSessionId: string | null;
    readonly at: Date;
    readonly audit: AuditEntryInput;
  }) => Promise<Result<number, AccountStoreFailure>>;
  /** يغيّرُ كلمةَ المرورِ ويُبطلُ كلَّ الجلساتِ عدا الحاليّةِ في معاملةٍ واحدة. */
  readonly changePassword: (input: {
    readonly accountId: string;
    readonly passwordHash: string;
    readonly keepSessionId: string;
    readonly at: Date;
    readonly audit: AuditEntryInput;
  }) => Promise<Result<boolean, AccountStoreFailure>>;
  /** صفحةُ حساباتٍ مرتّبةٌ بالبريد (`collate "C"`) بعدَ `afterEmail`. */
  readonly listAccounts: (input: {
    readonly limit: number;
    readonly afterEmail: string | null;
  }) => Promise<Result<readonly AccountRecord[], AccountStoreFailure>>;
  /**
   * أوّلُ مدير: يرقّي الحسابَ إلى `admin` **فقط** حينَ لا مديرَ نشطاً، تحتَ قفلٍ يمنعُ مديرَين متسابقَين.
   * مسارُ عمليّاتٍ (سطرُ أوامرٍ على القاعدة)، لا مسارَ HTTP.
   */
  readonly bootstrapAdmin: (input: {
    readonly email: string;
    readonly at: Date;
  }) => Promise<Result<"promoted" | "admin_exists" | "not_found" | "not_active", AccountStoreFailure>>;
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
  /**
   * يحجزُ محاولةً **ذرّيّاً** قبلَ أيِّ تحقّق (تدقيقُ TR-8، 2026-12-13): تحتَ قفلٍ على `(scope, keyHash)`
   * يعدُّ ما في النافذة (`countResult`، أو كلَّ ما ليسَ `blocked`: الطلبُ المرفوضُ لا يمدُّ حجبَه بنفسِه)، فإن بلغَ `limit` سجّلَ `blocked` مع `blockedAudit`
   * وأعادَ `admitted: false`؛ وإلّا أدرجَ صفَّ حجزٍ بنتيجةِ `failed` (تشاؤميّاً، فيُحتسَبُ فوراً لكلِّ
   * طلبٍ متزامن) وأعادَ رقمَه. لا يُعدُّ ثمّ يُتحقَّقُ ثمّ يُسجَّلُ في معاملاتٍ منفصلة: ذلك سمحَ لعشرينَ
   * تخميناً متوازياً بتجاوزِ حدِّ الخمسة.
   */
  readonly admitAttempt: (input: {
    readonly scope: AttemptScope;
    readonly keyHash: string;
    readonly since: Date;
    readonly limit: number;
    readonly countResult?: AttemptResult;
    readonly at: Date;
    readonly blockedAudit: AuditEntryInput;
  }) => Promise<Result<{ readonly admitted: true; readonly attemptId: number } | { readonly admitted: false }, AccountStoreFailure>>;
  /** يثبّتُ نتيجةَ محاولةٍ محجوزة (`succeeded` تُخرِجُها من عدِّ الفشل) ويكتبُ تدقيقَها إن وُجد. */
  readonly settleAttempt: (input: {
    readonly attemptId: number;
    readonly result: AttemptResult;
    readonly accountId: string | null;
    readonly at: Date;
    readonly audit: AuditEntryInput | null;
  }) => Promise<Result<void, AccountStoreFailure>>;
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
  /**
   * بترتيبِ `id` تصاعدياً. `page` يحصرُ القراءةَ في `id > afterId` وبحدٍّ أقصى `limit`؛ بدونِه يعودُ كلُّ شيء
   * (للاختباراتِ والأدواتِ الداخليّة فقط — مسارُ HTTP يمرُّ دائماً بصفحة).
   */
  readonly auditEntries: (
    accountId?: string,
    page?: { readonly afterId: number | null; readonly limit: number },
  ) => Promise<Result<readonly AuditRecord[], AccountStoreFailure>>;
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

/** جوابُ التسجيل: جلسةٌ + المعرّفُ العامُّ للشخصِ الذي أُنشئَ معه (إضافةٌ لا تكسرُ الشكلَ السابق). */
export interface RegistrationGrant extends SessionGrant {
  readonly person: { readonly wasla_code: string };
}

/** جلسةٌ كما يراها صاحبُها: بلا رمزٍ ولا تجزئة. */
export interface PublicSession {
  readonly session_id: string;
  readonly created_at: string;
  readonly expires_at: string;
  readonly current: boolean;
}

/** سياقُ الطلبِ الذي يحتاجُه حدُّ العميل؛ `client` عنوانُ الشبكةِ أو `null` حينَ لا يُعرَف. */
export interface RequestContext {
  readonly client: string | null;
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
  readonly register: (body: unknown, context?: RequestContext) => Promise<Result<RegistrationGrant, AccountErrorCode>>;
  readonly login: (body: unknown, context?: RequestContext) => Promise<Result<SessionGrant, AccountErrorCode>>;
  readonly session: (token: string | null) => Promise<Result<SessionView, AccountErrorCode>>;
  readonly logout: (token: string | null) => Promise<Result<void, AccountErrorCode>>;
  readonly requestRecovery: (body: unknown) => Promise<Result<void, AccountErrorCode>>;
  readonly confirmRecovery: (body: unknown) => Promise<Result<void, AccountErrorCode>>;
  readonly updateAccount: (
    token: string | null,
    accountId: string,
    body: unknown,
  ) => Promise<Result<PublicAccount, AccountErrorCode>>;
  /** يغيّرُ كلمةَ المرورِ بكلمةِ المرورِ الحاليّة، ويُبطلُ كلَّ جلسةٍ أخرى. */
  readonly changePassword: (token: string | null, body: unknown) => Promise<Result<void, AccountErrorCode>>;
  readonly sessions: (token: string | null) => Promise<Result<readonly PublicSession[], AccountErrorCode>>;
  readonly revokeSession: (token: string | null, sessionId: string) => Promise<Result<void, AccountErrorCode>>;
  /** «الخروجُ من كلِّ مكانٍ آخر»: يُبطلُ كلَّ جلسةٍ عدا الحاليّة ويعيدُ عددَها. */
  readonly revokeOtherSessions: (token: string | null) => Promise<Result<{ readonly revoked: number }, AccountErrorCode>>;
  /** للمديرِ وحدَه: صفحةُ حسابات. */
  readonly listAccounts: (
    token: string | null,
    query: { readonly limit?: string | null; readonly after?: string | null },
  ) => Promise<Result<{ readonly accounts: readonly PublicAccount[]; readonly next_after: string | null }, AccountErrorCode>>;
  /**
   * للمديرِ وحدَه: صفحةٌ من سجلِّ التدقيقِ الأمنيّ (اختيارياً لحسابٍ واحد)، بترتيبِ `id`. لا كلمةَ مرورٍ ولا رمزَ
   * فيه. `next_after` هو `id` آخرِ مدخلٍ حينَ تبقى بعدَه مدخلات، وإلّا `null`.
   */
  readonly auditLog: (
    token: string | null,
    accountId: string | null,
    query?: { readonly limit?: string | null; readonly after?: string | null },
  ) => Promise<Result<{ readonly entries: readonly AuditRecord[]; readonly next_after: string | null }, AccountErrorCode>>;
  /**
   * مَن صاحبُ هذا الرمز؟ للمصادقِ الأصيلِ على مساراتِ الشبكةِ والبطاقة: `account_id` أو
   * `UNAUTHENTICATED`، و`ACCOUNT_STORE_UNAVAILABLE` حينَ تعذّرَ الحكم (فيُردُّ 503 لا تمرير).
   */
  readonly principal: (token: string | null) => Promise<Result<AccountRecord, AccountErrorCode>>;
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

/** اسمُ العرضِ الاختياريّ: `null` حينَ يغيب، و`undefined` حينَ يكونُ معيباً (فيُرفَضُ الطلب). */
export const DISPLAY_NAME_MAX = 80;
function displayNameOf(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || Array.from(trimmed).length > DISPLAY_NAME_MAX) return undefined;
  // لا محارفَ تحكّمٍ في اسمٍ يُعرَضُ لآخرين.
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return undefined;
  return trimmed;
}

/** مفتاحُ حدِّ العميل: تجزئةُ العنوانِ لا العنوانُ نفسُه (لا يُخزَّنُ عنوانُ IP صريحاً). */
function clientKeyOf(context: RequestContext | undefined): string | null {
  const client = context?.client ?? null;
  if (client === null || client.length === 0 || client.length > 100) return null;
  return hashToken(`client:${client}`);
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
    register: async (body, context) => {
      const input = record(body);
      if (input === null || !exactKeys(input, ["email", "password", "display_name"])) return err("INVALID_REQUEST");
      const email = canonicalEmail(input.email);
      if (email === null) return err("INVALID_EMAIL");
      const problem = passwordProblem(input.password);
      if (problem !== null) return err("WEAK_PASSWORD");
      const displayName = displayNameOf(input.display_name);
      if (displayName === undefined) return err("INVALID_REQUEST");
      const at = now();
      const clientKey = clientKeyOf(context);
      let clientAttempt: number | null = null;
      if (clientKey !== null) {
        const admitted = await store.admitAttempt({
          scope: "register_client",
          keyHash: clientKey,
          since: new Date(at.getTime() - ACCOUNT_LIMITS.registrationWindowMs),
          limit: ACCOUNT_LIMITS.maxRegistrationsPerClient,
          at,
          blockedAudit: audit("account.registration_blocked", null, null, "rate_limited"),
        });
        if (!admitted.ok) return err("ACCOUNT_STORE_UNAVAILABLE");
        if (!admitted.value.admitted) return err("RATE_LIMITED");
        clientAttempt = admitted.value.attemptId;
      }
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
        displayName,
        at,
        audit: audit("account.registered", account.account_id, null, null),
      });
      if (!created.ok) return err("ACCOUNT_STORE_UNAVAILABLE");
      if (clientAttempt !== null) {
        const counted = await store.settleAttempt({
          attemptId: clientAttempt,
          accountId: created.value === "email_taken" ? null : account.account_id,
          result: created.value === "email_taken" ? "failed" : "succeeded",
          at,
          audit: audit("account.registration_attempt", null, null, created.value === "email_taken" ? "email_taken" : null),
        });
        if (!counted.ok) return err("ACCOUNT_STORE_UNAVAILABLE");
      }
      if (created.value === "email_taken") return err("EMAIL_TAKEN");
      const person = { wasla_code: created.value.wasla_code };
      const issued = await issue(account, at, "session.issued");
      if (!issued.ok) return issued;
      return ok({ ...issued.value, person });
    },

    login: async (body, context) => {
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
      const clientKey = clientKeyOf(context);
      // الحجزُ قبلَ scrypt وذرّيٌّ في المخزن: كلُّ محاولةٍ متزامنةٍ تُحتسَبُ فشلاً حتّى تثبتَ نجاحَها.
      let clientAttempt: number | null = null;
      if (clientKey !== null) {
        const admitted = await store.admitAttempt({
          scope: "login_client",
          keyHash: clientKey,
          since,
          limit: ACCOUNT_LIMITS.maxFailedLoginsPerClient,
          countResult: "failed",
          at,
          blockedAudit: audit("login.blocked", null, null, "client_rate_limited"),
        });
        if (!admitted.ok) return err("ACCOUNT_STORE_UNAVAILABLE");
        if (!admitted.value.admitted) return err("RATE_LIMITED");
        clientAttempt = admitted.value.attemptId;
      }
      const settleClient = async (result: AttemptResult, auditEntry: AuditEntryInput | null): Promise<boolean> => {
        if (clientAttempt === null) return true;
        const settled = await store.settleAttempt({ attemptId: clientAttempt, result, accountId: null, at, audit: auditEntry });
        return settled.ok;
      };
      const admitted = await store.admitAttempt({
        scope: "login",
        keyHash,
        since,
        limit: ACCOUNT_LIMITS.maxFailedLoginsPerEmail,
        countResult: "failed",
        at,
        blockedAudit: audit("login.blocked", null, null, "rate_limited"),
      });
      if (!admitted.ok) return err("ACCOUNT_STORE_UNAVAILABLE");
      if (!admitted.value.admitted) {
        // لم تُجرَّبْ كلمةُ مرور: لا تُحتسَبُ فشلاً على العميل.
        if (!(await settleClient("blocked", null))) return err("ACCOUNT_STORE_UNAVAILABLE");
        return err("RATE_LIMITED");
      }
      const emailAttempt = admitted.value.attemptId;
      // حدُّ البريدِ من هذا العميل: مفتاحٌ مستقلٌّ في النطاقِ نفسِه (`login`) فلا هجرة. فشلُ عميلٍ آخرَ
      // لا يقفلُ صاحبَ البريد؛ يقفلُه سقفُ `maxFailedLoginsPerEmail` الموزَّعُ وحدَه.
      // بلا عميلٍ معروفٍ تُعامَلُ كلُّ الطلباتِ عميلاً واحداً «مجهولاً»: يبقى حدُّ 5 كما كان، وسقفُ البريدِ 10 فوقَه.
      let pairAttempt: number | null = null;
      {
        const pair = await store.admitAttempt({
          scope: "login",
          keyHash: hashToken(`login-pair:${email}\n${clientKey ?? "\u0000unknown-client"}`),
          since,
          limit: ACCOUNT_LIMITS.maxFailedLogins,
          countResult: "failed",
          at,
          blockedAudit: audit("login.blocked", null, null, "client_email_rate_limited"),
        });
        if (!pair.ok) return err("ACCOUNT_STORE_UNAVAILABLE");
        if (!pair.value.admitted) {
          const clientSettled = await settleClient("blocked", null);
          const emailSettled = (await store.settleAttempt({ attemptId: emailAttempt, result: "blocked", accountId: null, at, audit: null })).ok;
          if (!clientSettled || !emailSettled) return err("ACCOUNT_STORE_UNAVAILABLE");
          return err("RATE_LIMITED");
        }
        pairAttempt = pair.value.attemptId;
      }
      const settleEmail = async (result: AttemptResult, accountId: string | null, auditEntry: AuditEntryInput): Promise<boolean> => {
        const settled = await store.settleAttempt({ attemptId: emailAttempt, result, accountId, at, audit: auditEntry });
        if (!settled.ok) return false;
        if (pairAttempt === null) return true;
        return (await store.settleAttempt({ attemptId: pairAttempt, result, accountId, at, audit: null })).ok;
      };

      const found = await store.accountByEmail(email);
      if (!found.ok) return err("ACCOUNT_STORE_UNAVAILABLE");
      const account = found.value;
      const matches = await verifyPassword(
        input.password,
        account === null ? DUMMY_HASH : account.password_hash,
      );
      if (account === null || !matches) {
        const clientSettled = await settleClient("failed", audit("login.client_failed", null, null, null));
        const emailSettled = await settleEmail(
          "failed",
          account?.account_id ?? null,
          audit("login.failed", account?.account_id ?? null, null, "invalid_credentials"),
        );
        if (!clientSettled || !emailSettled) return err("ACCOUNT_STORE_UNAVAILABLE");
        return err("INVALID_CREDENTIALS");
      }
      if (account.status !== "active") {
        const clientSettled = await settleClient("blocked", null);
        const emailSettled = await settleEmail(
          "blocked",
          account.account_id,
          audit("login.blocked", account.account_id, null, "account_suspended"),
        );
        if (!clientSettled || !emailSettled) return err("ACCOUNT_STORE_UNAVAILABLE");
        return err("ACCOUNT_SUSPENDED");
      }
      const clientSettled = await settleClient("succeeded", null);
      const emailSettled = await settleEmail("succeeded", account.account_id, audit("login.succeeded", account.account_id, null, null));
      if (!clientSettled || !emailSettled) return err("ACCOUNT_STORE_UNAVAILABLE");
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

      const found = await store.accountByEmail(email);
      if (!found.ok) return err("ACCOUNT_STORE_UNAVAILABLE");
      const account = found.value;

      const admitted = await store.admitAttempt({
        scope: "recovery",
        keyHash,
        since,
        limit: ACCOUNT_LIMITS.maxRecoveryRequests,
        at,
        blockedAudit: audit("recovery.throttled", account?.account_id ?? null, null, "rate_limited"),
      });
      if (!admitted.ok) return err("ACCOUNT_STORE_UNAVAILABLE");
      if (!admitted.value.admitted) return ok(undefined);
      const settled = await store.settleAttempt({
        attemptId: admitted.value.attemptId,
        accountId: account?.account_id ?? null,
        result: account === null ? "failed" : "succeeded",
        at,
        audit: audit("recovery.requested", account?.account_id ?? null, null, null),
      });
      if (!settled.ok) return err("ACCOUNT_STORE_UNAVAILABLE");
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

    changePassword: async (token, body) => {
      const at = now();
      const actor = await resolve(token, at);
      if (!actor.ok) return actor;
      const input = record(body);
      if (input === null || !exactKeys(input, ["current_password", "new_password"])) return err("INVALID_REQUEST");
      if (typeof input.current_password !== "string" || input.current_password.length === 0 || input.current_password.length > 1024) {
        return err("INVALID_REQUEST");
      }
      if (passwordProblem(input.new_password) !== null) return err("WEAK_PASSWORD");
      const account = actor.value.account;
      // كلمةُ المرورِ الحاليّةُ تُخمَّنُ هنا أيضاً: الفشلُ يُحتسَبُ في حدِّ البريدِ نفسِه الذي يحكمُ الدخول.
      const keyHash = hashToken(account.email);
      const since = new Date(at.getTime() - ACCOUNT_LIMITS.loginWindowMs);
      const admitted = await store.admitAttempt({
        scope: "login",
        keyHash,
        since,
        limit: ACCOUNT_LIMITS.maxFailedLoginsPerEmail,
        countResult: "failed",
        at,
        blockedAudit: audit("account.password_change_blocked", account.account_id, account.account_id, "rate_limited"),
      });
      if (!admitted.ok) return err("ACCOUNT_STORE_UNAVAILABLE");
      if (!admitted.value.admitted) return err("RATE_LIMITED");
      if (!(await verifyPassword(input.current_password, account.password_hash))) {
        const settled = await store.settleAttempt({
          attemptId: admitted.value.attemptId,
          accountId: account.account_id,
          result: "failed",
          at,
          audit: audit("account.password_change_failed", account.account_id, account.account_id, "invalid_current_password"),
        });
        if (!settled.ok) return err("ACCOUNT_STORE_UNAVAILABLE");
        return err("CURRENT_PASSWORD_INVALID");
      }
      const verified = await store.settleAttempt({
        attemptId: admitted.value.attemptId,
        accountId: account.account_id,
        result: "succeeded",
        at,
        audit: null,
      });
      if (!verified.ok) return err("ACCOUNT_STORE_UNAVAILABLE");
      const passwordHash = await hashPassword(input.new_password as string);
      const changed = await store.changePassword({
        accountId: account.account_id,
        passwordHash,
        keepSessionId: actor.value.session.session_id,
        at,
        audit: audit("account.password_changed", account.account_id, account.account_id, null),
      });
      if (!changed.ok) return err("ACCOUNT_STORE_UNAVAILABLE");
      if (!changed.value) return err("UNAUTHENTICATED");
      return ok(undefined);
    },

    sessions: async (token) => {
      const at = now();
      const actor = await resolve(token, at);
      if (!actor.ok) return actor;
      const listed = await store.sessionsOf(actor.value.account.account_id, at);
      if (!listed.ok) return err("ACCOUNT_STORE_UNAVAILABLE");
      return ok(
        listed.value.map((s) => ({
          session_id: s.session_id,
          created_at: s.created_at,
          expires_at: s.expires_at,
          current: s.session_id === actor.value.session.session_id,
        })),
      );
    },

    revokeSession: async (token, sessionId) => {
      const at = now();
      const actor = await resolve(token, at);
      if (!actor.ok) return actor;
      if (!UUID.test(sessionId)) return err("NOT_FOUND");
      const revoked = await store.revokeSessionById({
        accountId: actor.value.account.account_id,
        sessionId: sessionId.toLowerCase(),
        at,
        audit: audit("session.revoked", actor.value.account.account_id, actor.value.account.account_id, "by_owner"),
      });
      if (!revoked.ok) return err("ACCOUNT_STORE_UNAVAILABLE");
      if (!revoked.value) return err("NOT_FOUND");
      return ok(undefined);
    },

    revokeOtherSessions: async (token) => {
      const at = now();
      const actor = await resolve(token, at);
      if (!actor.ok) return actor;
      const revoked = await store.revokeSessions({
        accountId: actor.value.account.account_id,
        exceptSessionId: actor.value.session.session_id,
        at,
        audit: audit("session.revoked_others", actor.value.account.account_id, actor.value.account.account_id, null),
      });
      if (!revoked.ok) return err("ACCOUNT_STORE_UNAVAILABLE");
      return ok({ revoked: revoked.value });
    },

    listAccounts: async (token, query) => {
      const at = now();
      const actor = await resolve(token, at);
      if (!actor.ok) return actor;
      if (actor.value.account.role !== "admin") return err("FORBIDDEN");
      const limitText = query.limit ?? null;
      let limit = 50;
      if (limitText !== null) {
        if (!/^[0-9]{1,4}$/.test(limitText)) return err("INVALID_REQUEST");
        limit = Number(limitText);
        if (limit < 1 || limit > ACCOUNT_LIMITS.maxListLimit) return err("INVALID_REQUEST");
      }
      const after = query.after ?? null;
      if (after !== null && canonicalEmail(after) === null) return err("INVALID_REQUEST");
      const listed = await store.listAccounts({ limit: limit + 1, afterEmail: after });
      if (!listed.ok) return err("ACCOUNT_STORE_UNAVAILABLE");
      const page = listed.value.slice(0, limit);
      const nextAfter = listed.value.length > limit ? page[page.length - 1]!.email : null;
      return ok({ accounts: page.map(publicAccount), next_after: nextAfter });
    },

    auditLog: async (token, accountId, query = {}) => {
      const at = now();
      const actor = await resolve(token, at);
      if (!actor.ok) return actor;
      if (actor.value.account.role !== "admin") return err("FORBIDDEN");
      if (accountId !== null && !UUID.test(accountId)) return err("INVALID_REQUEST");
      // P3 (سجلُّ الثقة): كانَ الجوابُ الجدولَ كلَّه بلا حدّ، وهو جدولٌ إلحاقيٌّ ينمو مع كلِّ دخول.
      const limitText = query.limit ?? null;
      let limit: number = ACCOUNT_LIMITS.defaultAuditLimit;
      if (limitText !== null) {
        if (!/^[0-9]{1,4}$/.test(limitText)) return err("INVALID_REQUEST");
        limit = Number(limitText);
        if (limit < 1 || limit > ACCOUNT_LIMITS.maxListLimit) return err("INVALID_REQUEST");
      }
      const afterText = query.after ?? null;
      if (afterText !== null && !/^[0-9]{1,15}$/.test(afterText)) return err("INVALID_REQUEST");
      const afterId = afterText === null ? null : Number(afterText);
      const entries = await store.auditEntries(accountId === null ? undefined : accountId.toLowerCase(), {
        afterId,
        limit: limit + 1,
      });
      if (!entries.ok) return err("ACCOUNT_STORE_UNAVAILABLE");
      const page = entries.value.slice(0, limit);
      const nextAfter = entries.value.length > limit ? String(page[page.length - 1]!.id) : null;
      return ok({ entries: page, next_after: nextAfter });
    },

    principal: async (token) => {
      const resolved = await resolve(token, now());
      if (!resolved.ok) return resolved;
      return ok(resolved.value.account);
    },
  };
}

/** يقرأُ رمزَ الحاملِ من رأسِ الطلبِ لمساراتِ الحسابِ الأصيلة (لا علاقةَ له بمصادقةِ Core). */
export { bearerToken };
