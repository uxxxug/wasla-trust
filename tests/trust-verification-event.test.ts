/**
 * الغرض: تثبيتُ عقدِ `trust.verification.changed` v1 (TR-10): `grants_permissions` ثابتٌ `false` وإلزاميٌّ في
 *   الملفّ، والمنتِجُ لا يكتبُ غيرَه، والمدقِّقُ يرفضُ ما سواه؛ ومدقِّقُ TypeScript يطابقُ ملفَّ المخطّطِ حقلاً بحقل
 *   (الحقولُ الإلزاميّة، `additionalProperties: false`، القيمُ المسموحة)، ولا يحملُ الحدثُ دليلاً ولا وجهةَ اتّصال.
 *   الكتابةُ الفعليّةُ في `trust_outbox` على PostgreSQL في tests/pg/contact-integrity.test.ts.
 * الحالة: منفَّذ.
 */
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  LEVEL_CAUSE_ACTIONS,
  TRUST_PRODUCER,
  TRUST_VERIFICATION_CHANGED,
  verificationChangedEvent,
  verificationChangedViolation,
} from "../src/events/trust-verification.js";
import { TRUST_LEVELS } from "../src/verification/model.js";
import type { LevelChange } from "../src/verification/service.js";

const schema = JSON.parse(readFileSync(new URL("../contracts/events/trust.verification.changed.v1.schema.json", import.meta.url), "utf8"));
const payload = schema.properties.payload;

function change(over: Partial<LevelChange> = {}): LevelChange {
  return {
    account_id: randomUUID(),
    previous: "none",
    level: "contact_verified",
    cause: { case_id: randomUUID(), kind: "account", action: "approve" },
    at: "2026-12-13T09:00:00.000Z",
    ...over,
  } as LevelChange;
}

describe("trust.verification.changed v1", () => {
  it("pins grants_permissions: const false and required, in the contract file", () => {
    expect(payload.properties.grants_permissions.const).toBe(false);
    expect(payload.required).toContain("grants_permissions");
    expect(payload.additionalProperties).toBe(false);
  });

  it("produces only grants_permissions: false, and the validator refuses anything else", () => {
    const { envelope } = verificationChangedEvent(change());
    const e = envelope as { payload: Record<string, unknown> };
    expect(e.payload.grants_permissions).toBe(false);
    expect(verificationChangedViolation(e)).toBeNull();
    for (const v of [true, "false", 0, null, undefined]) {
      expect(verificationChangedViolation({ ...e, payload: { ...e.payload, grants_permissions: v } })).toBe("payload.grants_permissions");
    }
    const { grants_permissions: _drop, ...without } = e.payload;
    expect(verificationChangedViolation({ ...e, payload: without })).toBe("payload keys");
  });

  it("the TypeScript validator matches the schema file field for field", () => {
    expect(schema.additionalProperties).toBe(false);
    expect(schema.properties.event_type.const).toBe(TRUST_VERIFICATION_CHANGED);
    expect(schema.properties.producer.const).toBe(TRUST_PRODUCER);
    expect(schema.properties.version.const).toBe(1);
    expect(schema.properties.entity_type.const).toBe("trust_account");
    expect(payload.properties.level.enum).toEqual([...TRUST_LEVELS]);
    expect(payload.properties.previous_level.enum).toEqual([...TRUST_LEVELS]);
    expect(payload.properties.cause.properties.action.enum).toEqual([...LEVEL_CAUSE_ACTIONS]);
    expect(payload.properties.cause.additionalProperties).toBe(false);
    const { envelope } = verificationChangedEvent(change());
    const e = envelope as Record<string, Record<string, unknown>>;
    expect(Object.keys(e).sort()).toEqual([...schema.required].sort());
    expect(Object.keys(e.payload!).sort()).toEqual([...payload.required].sort());
    expect(Object.keys(e.payload!.cause as object).sort()).toEqual([...payload.properties.cause.required].sort());
    // كلُّ حقلٍ إضافيٍّ مرفوضٌ في كلِّ مستوى، كـ`additionalProperties: false`.
    expect(verificationChangedViolation({ ...e, extra: 1 })).toBe("envelope keys");
    expect(verificationChangedViolation({ ...e, payload: { ...e.payload, email: "x@example.com" } })).toBe("payload keys");
    for (const example of schema.examples) expect(verificationChangedViolation(example)).toBeNull();
  });

  it("covers every level and cause action, and refuses a non-level action at production time", () => {
    for (const level of TRUST_LEVELS)
      for (const action of LEVEL_CAUSE_ACTIONS)
        expect(verificationChangedViolation(verificationChangedEvent(change({ level, cause: { case_id: randomUUID(), kind: "identity", action } } as Partial<LevelChange>)).envelope)).toBeNull();
    expect(() => verificationChangedEvent(change({ cause: { case_id: randomUUID(), kind: "account", action: "submit" } } as unknown as Partial<LevelChange>))).toThrow();
  });

  it("carries only the account id, the two levels and the cause — no evidence, destination or Core identity", () => {
    const { envelope } = verificationChangedEvent(change());
    const text = JSON.stringify(envelope);
    for (const word of ["evidence", "document", "destination", "email", "phone", "identity_id", "code"]) expect(text).not.toContain(word);
  });
});
