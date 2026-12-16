/**
 * الغرض: توثيقُ قنواتِ الاتّصالِ برمزٍ لمرّةٍ واحدة (TR-10) — منفذا الإرسالِ (بريد/رسالة نصّيّة) ومحوّلاتٌ
 *   اختباريّةٌ فقط، ومنفذُ المخزنِ وتنفيذُ الذاكرة، والخدمة. نجاحُ الرمزِ يوثّقُ القناةَ ثمّ يعتمدُ قضيّةَ
 *   `account` عبرَ `approveContactBySystem` (آلةُ الحالاتِ نفسُها وسجلُّ القراراتِ نفسُه، TR-9).
 * الحالة: منفَّذ ومختبَرٌ على الذاكرةِ وPostgreSQL. **لا مزوّدَ بريدٍ أو رسائلَ حقيقيّاً** (قرارُ المالك §2.1):
 *   المحوّلُ الوحيدُ `fake` مرفوضٌ في `NODE_ENV=production`، وأيُّ اسمٍ آخرَ يرفضُ الإقلاع.
 * ينتمي إلى: verification
 *
 * ## خصائصُ الرمز
 *
 * - **مُجزَّأ:** لا يُحفَظُ الرمز؛ `HMAC-SHA256(secret, otp_id ":" code)` — المفتاحُ خارجَ القاعدة، فسرقةُ القاعدةِ
 *   لا تكفي لتخمينِ ستِّ خاناتٍ دونَ الاتّصال، والربطُ بـ`otp_id` يمنعُ نقلَ رمزٍ إلى طلبٍ آخر.
 * - **منتهٍ:** عشرُ دقائق؛ القاعدةُ تمنعُ عمراً أطولَ من ساعة.
 * - **محدودُ المحاولات:** خمس. المحاولةُ تُحتسَبُ ذرّيّاً (قفلُ الصفِّ ثمّ زيادةٌ بواحد) قبلَ المقارنة، فلا تتجاوزُ
 *   المحاولاتُ المتوازيةُ الحدّ.
 * - **لمرّةٍ واحدة ومقاومٌ للإعادة:** النجاحُ يختمُ `consumed_at` في المعاملةِ نفسِها؛ الرمزُ المستهلَكُ أو الملغى
 *   نهائيّ (مشغّلٌ في القاعدة)، وإصدارُ رمزٍ جديدٍ يُلغي الحيَّ السابقَ للقناةِ نفسِها، ورمزُ حسابٍ آخرَ `NOT_FOUND`.
 * - **حدُّ الإصدار:** خمسةٌ في الساعةِ للحسابِ والقناة، وخمسةٌ للوجهةِ نفسِها عبرَ الحسابات — تحتَ قفلٍ.
 * - **لا يُعادُ الرمزُ في أيِّ جوابٍ ولا يُسجَّل**؛ الجوابُ يحملُ تلميحَ الوجهةِ لا الوجهة.
 */

import { createHash, createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { err, ok, type Result } from "../domain/result.js";
import type { LevelView, VerificationService } from "./service.js";

export const CONTACT_CHANNELS = ["email", "phone"] as const;
export type ContactChannel = (typeof CONTACT_CHANNELS)[number];

export const OTP_POLICY = Object.freeze({
  digits: 6,
  ttlMinutes: 10,
  maxAttempts: 5,
  issuesPerAccountChannelPerHour: 5,
  issuesPerDestinationPerHour: 5,
});

// ── منفذُ الإرسال ─────────────────────────────────────────────────────────────

export interface OtpMessage {
  readonly destination: string;
  readonly code: string;
  readonly expires_at: string;
  readonly purpose: "contact_verification";
}

export interface OtpSender {
  /** `email` للبريد، `sms` للهاتف. */
  readonly transport: "email" | "sms";
  readonly name: string;
  /** لا محوّلَ إنتاجيٌّ معتمَدٌ بعد؛ كلُّ محوّلٍ هنا `false`. */
  readonly productionGrade: boolean;
  send(message: OtpMessage): Promise<"sent" | "unavailable">;
}

export interface FakeOtpSender extends OtpSender {
  /** ما «أُرسِل» — للاختبارِ وحدَه؛ لا يُطبَعُ ولا يُعرَضُ في أيِّ جواب. */
  readonly sent: OtpMessage[];
  down: boolean;
}

/** محوّلٌ اختباريّ: يحفظُ الرسائلَ في الذاكرة. لا شبكةَ ولا مزوّد. */
export function createFakeOtpSender(transport: "email" | "sms"): FakeOtpSender {
  const sent: OtpMessage[] = [];
  const sender: FakeOtpSender = {
    transport,
    name: `fake-${transport}`,
    productionGrade: false,
    sent,
    down: false,
    async send(message) {
      if (sender.down) return "unavailable";
      sent.push({ ...message });
      return "sent";
    },
  };
  return sender;
}

export class OtpSenderRefused extends Error {}

/**
 * `TRUST_OTP_EMAIL_SENDER` و`TRUST_OTP_SMS_SENDER`: `fake` وحدَه خارجَ الإنتاج؛ الغيابُ ⇒ لا إرسالَ (`503`)؛
 * أيُّ قيمةٍ أخرى ترفضُ الإقلاع — لا مزوّدَ حقيقيٌّ معتمَد (§2.1).
 */
export function otpSendersFromEnv(env: Readonly<Record<string, string | undefined>>): { email: OtpSender | null; sms: OtpSender | null } {
  const pick = (variable: string, transport: "email" | "sms"): OtpSender | null => {
    const value = env[variable];
    if (value === undefined || value === "") return null;
    if (value === "fake") {
      if (env.NODE_ENV === "production") throw new OtpSenderRefused(`${variable}=fake is refused when NODE_ENV=production.`);
      return createFakeOtpSender(transport);
    }
    throw new OtpSenderRefused(`${variable}=${JSON.stringify(value)} is not a known sender; no real email/SMS provider is approved yet.`);
  };
  return { email: pick("TRUST_OTP_EMAIL_SENDER", "email"), sms: pick("TRUST_OTP_SMS_SENDER", "sms") };
}

/**
 * مفتاحُ HMAC من `TRUST_OTP_SECRET` (32 حرفاً فأكثر). في الإنتاجِ يُشترَطُ متى وُجِدَ منفذُ إرسال (`senders: true`)؛
 * بلا منفذٍ لا يُصدَرُ رمزٌ أصلاً فلا يُشترَط. خارجَ الإنتاجِ مفتاحٌ عشوائيٌّ للعمليّة. القيمةُ القصيرةُ مرفوضةٌ دائماً.
 */
export function otpSecretFromEnv(env: Readonly<Record<string, string | undefined>>, senders = true): string {
  const value = env.TRUST_OTP_SECRET;
  if (value !== undefined && value !== "") {
    if (value.length < 32) throw new OtpSenderRefused("TRUST_OTP_SECRET must be at least 32 characters.");
    return value;
  }
  if (env.NODE_ENV === "production" && senders) throw new OtpSenderRefused("NODE_ENV=production with an OTP sender requires TRUST_OTP_SECRET.");
  return randomBytes(32).toString("hex");
}

// ── الوجهة ───────────────────────────────────────────────────────────────────

const EMAIL = /^[^\s@]{1,64}@[^\s@]+\.[^\s@]{2,}$/;
const E164 = /^\+[1-9]\d{7,14}$/;

/** صيغةٌ قانونيّةٌ واحدة: البريدُ بأحرفٍ صغيرة، والهاتفُ E.164 بلا فواصل. `null` إن لم تصحّ. */
export function normalizeDestination(channel: ContactChannel, raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 254) return null;
  if (channel === "email") {
    const v = raw.trim().toLowerCase();
    return EMAIL.test(v) && v.length <= 254 ? v : null;
  }
  const v = raw.replace(/[\s\-().]/g, "");
  return E164.test(v) ? v : null;
}

export function destinationHint(channel: ContactChannel, destination: string): string {
  if (channel === "email") {
    const [local, domain] = destination.split("@") as [string, string];
    return `${local.slice(0, 1)}***@${domain}`;
  }
  return `***${destination.slice(-4)}`;
}

export const destinationHash = (channel: ContactChannel, destination: string): string =>
  createHash("sha256").update(`${channel}:${destination}`).digest("hex");

export function otpCodeHash(secret: string, otpId: string, code: string): string {
  return createHmac("sha256", secret).update(`${otpId}:${code}`).digest("hex");
}

// ── المخزن ───────────────────────────────────────────────────────────────────

export interface OtpRow {
  readonly otp_id: string;
  readonly account_id: string;
  readonly channel: ContactChannel;
  readonly destination: string;
  readonly destination_hash: string;
  readonly destination_hint: string;
  readonly code_hash: string;
  readonly attempts: number;
  readonly max_attempts: number;
  readonly created_at: string;
  readonly expires_at: string;
  readonly consumed_at: string | null;
  readonly voided_at: string | null;
}

export interface VerifiedChannel {
  readonly account_id: string;
  readonly channel: ContactChannel;
  readonly destination: string;
  readonly destination_hint: string;
  readonly verified_at: string;
  readonly otp_id: string;
}

export interface ContactStoreFailure {
  readonly code: "CONTACT_STORE_FAILED";
}

export type AttemptOutcome =
  | { readonly kind: "verified"; readonly channel: VerifiedChannel }
  | { readonly kind: "mismatch"; readonly attempts_remaining: number }
  | { readonly kind: "expired" | "locked" | "used" | "not_found" };

export interface ContactStore {
  /**
   * معاملةٌ واحدةٌ تحتَ قفلَي الحسابِ ثمّ الوجهة: يعدُّ إصداراتِ الساعةِ الأخيرة، فإن تجاوزت الحدَّ عادَ
   * `rate_limited` ولم يكتب؛ وإلّا ألغى الرمزَ الحيَّ للقناةِ وأدرجَ الجديد.
   */
  issueOtp(input: {
    readonly row: OtpRow;
    readonly windowStart: string;
    readonly perAccountChannel: number;
    readonly perDestination: number;
  }): Promise<Result<"issued" | "rate_limited", ContactStoreFailure>>;
  voidOtp(otpId: string, at: string): Promise<Result<void, ContactStoreFailure>>;
  /**
   * محاولةٌ واحدةٌ ذرّيّة: قفلُ الصفّ، ثمّ (إن كانَ حيّاً وغيرَ منتهٍ ودونَ الحدّ) زيادةُ المحاولات، ثمّ
   * `matches(code_hash)`؛ النجاحُ يستهلكُ الرمزَ ويكتبُ القناةَ الموثَّقةَ في المعاملةِ نفسِها.
   */
  attemptOtp(input: {
    readonly otpId: string;
    readonly accountId: string;
    readonly at: string;
    readonly matches: (codeHash: string) => boolean;
  }): Promise<Result<AttemptOutcome, ContactStoreFailure>>;
  channels(accountId: string): Promise<Result<readonly VerifiedChannel[], ContactStoreFailure>>;
  /**
   * محوُ قنواتِ الحسابِ لصاحبِها (F-13، `0010`) في معاملةٍ واحدة: يُلغي الرمزَ الحيّ، ثمّ يمحو الوجهةَ وتجزئتَها من كلِّ
   * رموزِه (`destination_hint` ← `[erased]`)، ثمّ يحذفُ قنواتِه الموثَّقة. متكرّرٌ بأمان: الممحوُّ لا يُعدُّ ثانية.
   */
  eraseAccount(accountId: string, at: string): Promise<Result<{ readonly channels: number; readonly codes: number }, ContactStoreFailure>>;
}

/** الصفُّ كما يُحفَظ: بعدَ المحوِ تصيرُ الوجهةُ وتجزئتُها `null`. */
export type StoredOtpRow = Omit<OtpRow, "destination" | "destination_hash"> & {
  readonly destination: string | null;
  readonly destination_hash: string | null;
  readonly destination_erased_at: string | null;
};

export const ERASED_HINT = "[erased]";

const clone = <T>(v: T): T => (v === null || v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T));

export interface MemoryContactStore extends ContactStore {
  readonly otps: () => readonly StoredOtpRow[];
}

export function createMemoryContactStore(): MemoryContactStore {
  const otps = new Map<string, StoredOtpRow>();
  const channels = new Map<string, VerifiedChannel>();
  return {
    otps: () => [...otps.values()].map(clone),
    async issueOtp({ row, windowStart, perAccountChannel, perDestination }) {
      const recent = [...otps.values()].filter((o) => o.created_at >= windowStart);
      if (recent.filter((o) => o.account_id === row.account_id && o.channel === row.channel).length >= perAccountChannel) {
        return ok("rate_limited");
      }
      if (recent.filter((o) => o.destination_hash === row.destination_hash).length >= perDestination) return ok("rate_limited");
      for (const o of otps.values()) {
        if (o.account_id === row.account_id && o.channel === row.channel && o.consumed_at === null && o.voided_at === null) {
          otps.set(o.otp_id, { ...o, voided_at: row.created_at });
        }
      }
      otps.set(row.otp_id, { ...clone(row), destination_erased_at: null });
      return ok("issued");
    },
    async voidOtp(otpId, at) {
      const o = otps.get(otpId);
      if (o !== undefined && o.consumed_at === null && o.voided_at === null) otps.set(otpId, { ...o, voided_at: at });
      return ok(undefined);
    },
    async attemptOtp({ otpId, accountId, at, matches }) {
      const o = otps.get(otpId);
      if (o === undefined || o.account_id !== accountId) return ok({ kind: "not_found" });
      if (o.consumed_at !== null || o.voided_at !== null) return ok({ kind: "used" });
      if (o.expires_at <= at) return ok({ kind: "expired" });
      if (o.attempts >= o.max_attempts) return ok({ kind: "locked" });
      const attempts = o.attempts + 1;
      if (!matches(o.code_hash)) {
        otps.set(otpId, { ...o, attempts });
        return ok({ kind: "mismatch", attempts_remaining: o.max_attempts - attempts });
      }
      otps.set(otpId, { ...o, attempts, consumed_at: at });
      const channel: VerifiedChannel = {
        account_id: o.account_id,
        channel: o.channel,
        destination: o.destination!,
        destination_hint: o.destination_hint,
        verified_at: at,
        otp_id: o.otp_id,
      };
      channels.set(`${o.account_id}|${o.channel}`, channel);
      return ok({ kind: "verified", channel: clone(channel) });
    },
    async channels(accountId) {
      return ok(
        [...channels.values()]
          .filter((c) => c.account_id === accountId)
          .sort((a, b) => (a.channel < b.channel ? -1 : 1))
          .map(clone),
      );
    },
    async eraseAccount(accountId, at) {
      let codes = 0;
      let removed = 0;
      for (const o of [...otps.values()]) {
        if (o.account_id !== accountId || o.destination_erased_at !== null) continue;
        const final = o.consumed_at !== null || o.voided_at !== null ? o : { ...o, voided_at: at };
        otps.set(o.otp_id, { ...final, destination: null, destination_hash: null, destination_hint: ERASED_HINT, destination_erased_at: at });
        codes++;
      }
      for (const [key, c] of [...channels.entries()]) {
        if (c.account_id === accountId) {
          channels.delete(key);
          removed++;
        }
      }
      return ok({ channels: removed, codes });
    },
  };
}

// ── الخدمة ───────────────────────────────────────────────────────────────────

export type ContactErrorCode =
  | "INVALID_REQUEST"
  | "RATE_LIMITED"
  | "NOT_FOUND"
  | "OTP_EXPIRED"
  | "OTP_USED"
  | "OTP_LOCKED"
  | "OTP_MISMATCH"
  | "SENDER_UNAVAILABLE"
  | "CONTACT_STORE_UNAVAILABLE"
  | "VERIFICATION_UNAVAILABLE";

export interface ContactFailure {
  readonly code: ContactErrorCode;
  readonly attempts_remaining?: number;
}

export interface IssuedOtpView {
  readonly otp_id: string;
  readonly channel: ContactChannel;
  readonly destination_hint: string;
  readonly expires_at: string;
}

export interface ChannelView {
  readonly channel: ContactChannel;
  readonly destination_hint: string;
  readonly verified_at: string;
}

export interface ContactService {
  issue(accountId: string, input: unknown): Promise<Result<IssuedOtpView, ContactFailure>>;
  confirm(accountId: string, input: unknown): Promise<Result<{ readonly channel: ChannelView; readonly level: LevelView }, ContactFailure>>;
  channels(accountId: string): Promise<Result<readonly ChannelView[], ContactFailure>>;
  /** لتصديرِ صاحبِ البيانات وحدَه (`GET /v1/me/export`): الوجهةُ كاملةً لأنّها بياناتُه. لا رمزَ ولا تجزئة. */
  exportChannels(accountId: string): Promise<Result<readonly (ChannelView & { readonly destination: string })[], ContactFailure>>;
  /** يعيدُ محاولةَ اعتمادِ قضيّةِ `account` لقناةٍ موثَّقةٍ سلفاً (إن تعذّرَ الاعتمادُ بعدَ الاستهلاك). متكرّرٌ بأمان. */
  approve(accountId: string): Promise<Result<LevelView, ContactFailure>>;
  /** محوُ قنواتِ الحسابِ ورموزِه لصاحبِ البيانات (F-13). يُستدعى من مسارِ المحوِ الإداريِّ بعدَ محوِ القضايا. */
  erase(accountId: string): Promise<Result<{ readonly channels: number; readonly codes: number }, ContactFailure>>;
}

export interface ContactServiceOptions {
  readonly store: ContactStore;
  readonly verification: VerificationService;
  readonly senders: { readonly email: OtpSender | null; readonly sms: OtpSender | null };
  readonly secret: string;
  readonly now?: () => Date;
  readonly newId?: () => string;
  /** للاختبار: رمزٌ حتميّ. الافتراضيُّ `crypto.randomInt`. */
  readonly newCode?: () => string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODE = /^\d{6}$/;
const MINUTE_MS = 60_000;

const fail = (code: ContactErrorCode, extra: Partial<ContactFailure> = {}): { ok: false; error: ContactFailure } => err({ code, ...extra });

export function createContactService(options: ContactServiceOptions): ContactService {
  const { store, verification } = options;
  if (typeof options.secret !== "string" || options.secret.length < 32) throw new RangeError("otp secret must be at least 32 characters");
  const now = options.now ?? (() => new Date());
  const newId = options.newId ?? (() => randomUUID());
  const newCode = options.newCode ?? (() => String(randomInt(0, 10 ** OTP_POLICY.digits)).padStart(OTP_POLICY.digits, "0"));
  const view = (c: VerifiedChannel): ChannelView => ({ channel: c.channel, destination_hint: c.destination_hint, verified_at: c.verified_at });

  async function approveLevel(accountId: string, channel: ContactChannel): Promise<Result<LevelView, ContactFailure>> {
    const approved = await verification.approveContactBySystem(accountId, channel);
    if (!approved.ok) return fail("VERIFICATION_UNAVAILABLE");
    const level = await verification.level(accountId);
    return level.ok ? ok(level.value) : fail("VERIFICATION_UNAVAILABLE");
  }

  return {
    async issue(accountId, input) {
      if (typeof input !== "object" || input === null) return fail("INVALID_REQUEST");
      const body = input as Record<string, unknown>;
      const channel = body.channel;
      if (channel !== "email" && channel !== "phone") return fail("INVALID_REQUEST");
      const destination = normalizeDestination(channel, body.destination);
      if (destination === null) return fail("INVALID_REQUEST");
      const sender = channel === "email" ? options.senders.email : options.senders.sms;
      if (sender === null) return fail("SENDER_UNAVAILABLE");
      const at = now();
      const otpId = newId();
      const code = newCode();
      if (!CODE.test(code)) throw new Error("otp code generator must produce six digits");
      const row: OtpRow = {
        otp_id: otpId,
        account_id: accountId,
        channel,
        destination,
        destination_hash: destinationHash(channel, destination),
        destination_hint: destinationHint(channel, destination),
        code_hash: otpCodeHash(options.secret, otpId, code),
        attempts: 0,
        max_attempts: OTP_POLICY.maxAttempts,
        created_at: at.toISOString(),
        expires_at: new Date(at.getTime() + OTP_POLICY.ttlMinutes * MINUTE_MS).toISOString(),
        consumed_at: null,
        voided_at: null,
      };
      const issued = await store.issueOtp({
        row,
        windowStart: new Date(at.getTime() - 60 * MINUTE_MS).toISOString(),
        perAccountChannel: OTP_POLICY.issuesPerAccountChannelPerHour,
        perDestination: OTP_POLICY.issuesPerDestinationPerHour,
      });
      if (!issued.ok) return fail("CONTACT_STORE_UNAVAILABLE");
      if (issued.value === "rate_limited") return fail("RATE_LIMITED");
      const sent = await sender.send({ destination, code, expires_at: row.expires_at, purpose: "contact_verification" }).catch(() => "unavailable" as const);
      if (sent !== "sent") {
        // رمزٌ لم يصل لا يبقى حيّاً: يُلغى فلا يُخمَّنُ ما لم يُرسَل.
        await store.voidOtp(otpId, now().toISOString());
        return fail("SENDER_UNAVAILABLE");
      }
      return ok({ otp_id: otpId, channel, destination_hint: row.destination_hint, expires_at: row.expires_at });
    },

    async confirm(accountId, input) {
      if (typeof input !== "object" || input === null) return fail("INVALID_REQUEST");
      const body = input as Record<string, unknown>;
      if (typeof body.otp_id !== "string" || !UUID.test(body.otp_id)) return fail("INVALID_REQUEST");
      if (typeof body.code !== "string" || !CODE.test(body.code)) return fail("INVALID_REQUEST");
      const otpId = body.otp_id.toLowerCase();
      const expected = Buffer.from(otpCodeHash(options.secret, otpId, body.code), "hex");
      const attempt = await store.attemptOtp({
        otpId,
        accountId,
        at: now().toISOString(),
        matches: (codeHash) => {
          const stored = Buffer.from(codeHash, "hex");
          return stored.length === expected.length && timingSafeEqual(stored, expected);
        },
      });
      if (!attempt.ok) return fail("CONTACT_STORE_UNAVAILABLE");
      const outcome = attempt.value;
      switch (outcome.kind) {
        case "not_found":
          return fail("NOT_FOUND");
        case "used":
          return fail("OTP_USED");
        case "expired":
          return fail("OTP_EXPIRED");
        case "locked":
          return fail("OTP_LOCKED");
        case "mismatch":
          return fail(outcome.attempts_remaining === 0 ? "OTP_LOCKED" : "OTP_MISMATCH", { attempts_remaining: outcome.attempts_remaining });
        case "verified": {
          const level = await approveLevel(accountId, outcome.channel.channel);
          if (!level.ok) return level;
          return ok({ channel: view(outcome.channel), level: level.value });
        }
      }
    },

    async channels(accountId) {
      const rows = await store.channels(accountId);
      return rows.ok ? ok(rows.value.map(view)) : fail("CONTACT_STORE_UNAVAILABLE");
    },

    async exportChannels(accountId) {
      const rows = await store.channels(accountId);
      return rows.ok ? ok(rows.value.map((r) => ({ ...view(r), destination: r.destination }))) : fail("CONTACT_STORE_UNAVAILABLE");
    },

    async erase(accountId) {
      if (!UUID.test(accountId)) return fail("INVALID_REQUEST");
      const erased = await store.eraseAccount(accountId.toLowerCase(), now().toISOString());
      return erased.ok ? ok(erased.value) : fail("CONTACT_STORE_UNAVAILABLE");
    },

    async approve(accountId) {
      const rows = await store.channels(accountId);
      if (!rows.ok) return fail("CONTACT_STORE_UNAVAILABLE");
      const first = rows.value[0];
      if (first === undefined) return fail("NOT_FOUND");
      return approveLevel(accountId, first.channel);
    },
  };
}
