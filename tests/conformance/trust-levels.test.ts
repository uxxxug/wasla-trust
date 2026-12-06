/**
 * المستوياتُ الستّ — أولويّةٌ ثابتةٌ لا تُقرَّرُ في الواجهة.
 *
 * الترتيبُ هو العقد: `BLOCKED` ← `RESTRICTED` ← `ACTIVE_ENGAGEMENT` ← `CIRCLE_MEMBER` ←
 * `VERIFIED_COUNTERPART` ← `REQUEST_PENDING` ← `SAVED_CONTACT` ← `NONE`. كلُّ اختبارٍ هنا
 * يضعُ حالتينِ معًا ويسألُ: أيُّهما يغلب؟ لأنَّ الغلطَ في الترتيبِ يعني بطاقةً تكشفُ ما
 * ينبغي أن يبقى مخفيًّا، أو تحجبُ ما يجوزُ رؤيتُه.
 */
import { describe, expect, it } from "vitest";
import { conformance } from "./backends.js";
import { command, person, row as readRow } from "../helpers.js";
import { presentPerson, levelOf, relationshipPolicy } from "../../src/trust/contracts.js";

conformance("relationship level", (backend) => {
  it("is SAVED_CONTACT with nothing else between them", async () => {
    const viewer = person({ full_name: "نورة" });
    const target = person({ full_name: "سالم" });
    const w = await backend.world(viewer, target);
    await command(w.store, viewer.identity_id, "relationship.set", {
      wasla_code: target.wasla_code,
      state: "saved",
    });
    const row = (await readRow(w.store, viewer.identity_id, target.wasla_code)) as unknown as { level: string };
    expect(row.level).toBe("SAVED_CONTACT");
  });

  it("is REQUEST_PENDING while an invite is live, above SAVED_CONTACT", async () => {
    const viewer = person({ full_name: "نورة" });
    const target = person({ full_name: "سالم" });
    const w = await backend.world(viewer, target);
    const created = await command(w.store, target.identity_id, "circle.create", { name: "العائلة" });
    if (!created.ok || !created.circle_id) throw new Error("circle not created");
    await command(w.store, target.identity_id, "circle.invite", {
      circle_id: created.circle_id,
      wasla_code: viewer.wasla_code,
    });
    await command(w.store, viewer.identity_id, "relationship.set", {
      wasla_code: target.wasla_code,
      state: "saved",
    });
    const row = (await readRow(w.store, viewer.identity_id, target.wasla_code)) as unknown as { level: string };
    expect(row.level).toBe("REQUEST_PENDING");
  });

  it("puts CIRCLE_MEMBER above VERIFIED_COUNTERPART", async () => {
    const viewer = person({ full_name: "نورة" });
    const target = person({ full_name: "سالم" });
    const w = await backend.world(viewer, target);
    await w.seedEngagement({ a: viewer.identity_id, b: target.identity_id, completed: 3, active: 0 });
    const created = await command(w.store, viewer.identity_id, "circle.create", { name: "الجيران" });
    if (!created.ok || !created.circle_id) throw new Error("circle not created");
    await command(w.store, viewer.identity_id, "circle.invite", {
      circle_id: created.circle_id,
      wasla_code: target.wasla_code,
    });
    await command(w.store, target.identity_id, "circle.respond", {
      circle_id: created.circle_id,
      action: "accept",
    });
    const row = (await readRow(w.store, viewer.identity_id, target.wasla_code)) as unknown as { level: string };
    expect(row.level).toBe("CIRCLE_MEMBER");
  });

  it("puts ACTIVE_ENGAGEMENT above CIRCLE_MEMBER", async () => {
    const viewer = person({ full_name: "نورة" });
    const target = person({ full_name: "سالم" });
    const w = await backend.world(viewer, target);
    await w.seedEngagement({ a: viewer.identity_id, b: target.identity_id, completed: 1, active: 1 });
    const created = await command(w.store, viewer.identity_id, "circle.create", { name: "الجيران" });
    if (!created.ok || !created.circle_id) throw new Error("circle not created");
    await command(w.store, viewer.identity_id, "circle.invite", {
      circle_id: created.circle_id,
      wasla_code: target.wasla_code,
    });
    await command(w.store, target.identity_id, "circle.respond", {
      circle_id: created.circle_id,
      action: "accept",
    });
    const row = (await readRow(w.store, viewer.identity_id, target.wasla_code)) as unknown as { level: string };
    expect(row.level).toBe("ACTIVE_ENGAGEMENT");
  });

  it("lets RESTRICTED hide the layer the person chose to restrict", async () => {
    const viewer = person({ full_name: "نورة" });
    const target = person({ full_name: "سالم" });
    const w = await backend.world(viewer, target);
    await w.seedEngagement({ a: viewer.identity_id, b: target.identity_id, completed: 5, active: 2 });
    await command(w.store, viewer.identity_id, "relationship.set", {
      wasla_code: target.wasla_code,
      state: "restricted",
    });
    const row = await readRow(w.store, viewer.identity_id, target.wasla_code);
    expect((row as unknown as { level: string }).level).toBe("RESTRICTED");
  });

  it("closes an unknown level to NONE instead of trusting it", () => {
    expect(levelOf("SUPER_TRUSTED")).toBe("NONE");
    expect(levelOf(undefined)).toBe("NONE");
    expect(relationshipPolicy("NONE")).toEqual({ writable: true, visibility: "card" });
  });

  it("shows no card at all to someone who was blocked", async () => {
    const viewer = person({ full_name: "نورة" });
    const target = person({ full_name: "سالم" });
    const w = await backend.world(viewer, target);
    await command(w.store, target.identity_id, "relationship.set", {
      wasla_code: viewer.wasla_code,
      state: "blocked",
    });
    const row = await readRow(w.store, viewer.identity_id, target.wasla_code);
    expect(presentPerson(row)).toEqual({ found: false });
  });
});
