/**
 * الغرض: حكمُ تجزئةِ كلمةِ المرورِ (TR-8) — `scrypt` بلا اعتماديّةٍ جديدة، ولا كلمةَ مرورٍ صريحةً
 *   في المخرَج، ورفضُ الصيغِ التالفةِ بلا رمي (Fail-Closed).
 * الحالة: منفَّذ.
 */
import { describe, expect, it } from "vitest";
import {
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  hashPassword,
  passwordProblem,
  verifyPassword,
} from "../src/auth/password.js";

describe("password hashing (scrypt)", () => {
  it("round-trips a password and rejects a different one", async () => {
    const stored = await hashPassword("correct horse battery staple");
    expect(stored).toMatch(/^scrypt\$16384\$8\$1\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/);
    expect(await verifyPassword("correct horse battery staple", stored)).toBe(true);
    expect(await verifyPassword("correct horse battery stapl", stored)).toBe(false);
    expect(await verifyPassword("", stored)).toBe(false);
  });

  it("never stores the password itself and salts every hash", async () => {
    const secret = "unique-password-value-123";
    const first = await hashPassword(secret);
    const second = await hashPassword(secret);
    expect(first).not.toContain(secret);
    expect(second).not.toContain(secret);
    expect(first).not.toBe(second);
    expect(await verifyPassword(secret, first)).toBe(true);
    expect(await verifyPassword(secret, second)).toBe(true);
  });

  it("returns false for malformed stored values instead of throwing", async () => {
    for (const bad of [
      "",
      "plaintext",
      "scrypt$16384$8$1$only-five-parts",
      "bcrypt$16384$8$1$c2FsdA$aGFzaA",
      "scrypt$notanumber$8$1$c2FsdA$aGFzaA",
      "scrypt$999999999$8$1$c2FsdA$aGFzaA",
      "scrypt$16384$8$1$c2FsdA",
    ]) {
      expect(await verifyPassword("anything", bad)).toBe(false);
    }
  });

  it("enforces the length policy without arbitrary composition rules", () => {
    expect(PASSWORD_MIN_LENGTH).toBe(12);
    expect(passwordProblem("short")).toBe("too_short");
    expect(passwordProblem("a".repeat(PASSWORD_MIN_LENGTH))).toBeNull();
    expect(passwordProblem("a".repeat(PASSWORD_MAX_LENGTH + 1))).toBe("too_long");
    expect(passwordProblem(123)).toBe("too_short");
    expect(passwordProblem(undefined)).toBe("too_short");
  });
});
