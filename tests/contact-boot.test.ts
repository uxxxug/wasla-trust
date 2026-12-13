/**
 * الغرض: إقلاعُ TR-10 مغلقٌ عندَ الشكّ: منفذُ الإرسالِ `fake` مرفوضٌ في الإنتاج، وأيُّ مزوّدٍ آخرَ مرفوضٌ (لا مزوّدَ
 *   حقيقيٌّ معتمدٌ بعد — §2.1)، و`TRUST_OTP_SECRET` إلزاميٌّ في الإنتاجِ و32 حرفاً فأكثر، وعميلُ Core لربطِ الحسابِ
 *   يحتاجُ العنوانَ والاعتمادَ معاً و`https` في الإنتاج. والشعارُ يقولُ ما شُغِّل.
 * الحالة: منفَّذ.
 */
import { describe, expect, it } from "vitest";
import { bootFromEnv } from "../src/http/boot.js";
import { DevAuthRefused } from "../src/http/auth.js";
import { OtpSenderRefused, otpSecretFromEnv, otpSendersFromEnv } from "../src/verification/contact.js";

const DEV = { TRUST_DEV_AUTH: "1" };

describe("TR-10 boot", () => {
  it("says contact senders and Core account-links are off by default", () => {
    const { banner } = bootFromEnv(DEV);
    expect(banner).toMatch(/otp email none, otp sms none/);
    expect(banner).toMatch(/core account-links off/);
  });

  it("the fake sender is test-only and labelled so", () => {
    const { banner } = bootFromEnv({ ...DEV, TRUST_OTP_EMAIL_SENDER: "fake", TRUST_OTP_SMS_SENDER: "fake" });
    expect(banner).toMatch(/otp email fake-email \(test only\), otp sms fake-sms \(test only\)/);
    expect(() => otpSendersFromEnv({ NODE_ENV: "production", TRUST_OTP_EMAIL_SENDER: "fake" })).toThrow(OtpSenderRefused);
    expect(() => otpSendersFromEnv({ NODE_ENV: "production", TRUST_OTP_SMS_SENDER: "fake" })).toThrow(OtpSenderRefused);
  });

  it.each(["twilio", "ses", "smtp", "FAKE"])("refuses an unapproved sender %s", (name) => {
    expect(() => bootFromEnv({ ...DEV, TRUST_OTP_SMS_SENDER: name })).toThrow(DevAuthRefused);
  });

  it("requires a 32+ character TRUST_OTP_SECRET in production when a sender exists, and refuses a short one anywhere", () => {
    expect(() => bootFromEnv({ ...DEV, TRUST_OTP_SECRET: "short" })).toThrow(DevAuthRefused);
    expect(() => otpSecretFromEnv({ NODE_ENV: "production" })).toThrow(OtpSenderRefused);
    // بلا منفذِ إرسالٍ لا رمزَ يُصدَر، فلا يُشترَطُ المفتاح (والإنتاجُ اليومَ بلا منفذٍ معتمَد).
    expect(otpSecretFromEnv({ NODE_ENV: "production" }, false)).toMatch(/^[0-9a-f]{64}$/);
    expect(() => otpSecretFromEnv({ NODE_ENV: "production", TRUST_OTP_SECRET: "x".repeat(31) })).toThrow(OtpSenderRefused);
    expect(otpSecretFromEnv({ NODE_ENV: "production", TRUST_OTP_SECRET: "x".repeat(32) })).toBe("x".repeat(32));
    // الإقلاعُ الإنتاجيُّ نفسُه يرفضُ غيابَه (القاعدةُ لا يُتّصَلُ بها قبلَ أوّلِ طلب).
    const prod = { TRUST_AUTH_MODE: "native", NODE_ENV: "production", DATABASE_URL: "postgresql://x@127.0.0.1:1/x" };
    expect(() => bootFromEnv({ ...prod, TRUST_OTP_SECRET: "short" })).toThrow(/at least 32/);
    expect(() => bootFromEnv({ ...prod, TRUST_OTP_SECRET: "x".repeat(32), TRUST_OTP_EMAIL_SENDER: "fake" })).toThrow(/fake is refused/);
    expect(() => bootFromEnv({ ...prod, TRUST_OTP_SECRET: "x".repeat(32), TRUST_CORE_LINKS_URL: "http://core.example", TRUST_CORE_SERVICE_TOKEN: "t" })).toThrow(DevAuthRefused);
    // خارجَ الإنتاج: مفتاحٌ عشوائيٌّ لكلِّ عمليّة.
    expect(otpSecretFromEnv({})).not.toBe(otpSecretFromEnv({}));
  });

  it("Core account-links need the URL and the service credential together, https in production", () => {
    expect(() => bootFromEnv({ ...DEV, TRUST_CORE_LINKS_URL: "http://127.0.0.1:1" })).toThrow(DevAuthRefused);
    expect(() => bootFromEnv({ ...DEV, TRUST_CORE_SERVICE_TOKEN: "t" })).toThrow(DevAuthRefused);
    const on = bootFromEnv({ ...DEV, TRUST_CORE_LINKS_URL: "http://127.0.0.1:1", TRUST_CORE_SERVICE_TOKEN: "t" });
    expect(on.banner).toMatch(/core account-links on/);
    expect(on.banner).not.toContain("TRUST_CORE_SERVICE_TOKEN");
  });
});
