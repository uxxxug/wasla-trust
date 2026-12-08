/**
 * الغرض: اختبارٌ سالبٌ لحدودِ الملكيّة — لا يتصرّفُ غيرُ مالكِ الدائرةِ فيها، ولا يقرؤها غريب.
 * الحالة: منفَّذ. كانت القواعدُ مكتوبةً في المخزنين (`circle.owner !== viewerId` ← `CIRCLE_NOT_FOUND`)
 *   ولم يكن أيُّ اختبارٍ يُثبِتُ أنّ غيرَ المالكِ يُرفَض؛ فحذفُ الشرطِ كان سيمرُّ أخضر.
 *   الرفضُ يُجيبُ `CIRCLE_NOT_FOUND` لا `FORBIDDEN`: غيرُ المالكِ لا يعرفُ أنّ الدائرةَ موجودة.
 */
import { expect, it } from "vitest";
import { conformance } from "./backends.js";
import { command, person } from "../helpers.js";

conformance("Circle ownership is enforced, not assumed", (backend) => {
  async function setup() {
    const owner = person({ full_name: "نورة" });
    const member = person({ full_name: "سالم" });
    const stranger = person({ full_name: "عمر" });
    const target = person({ full_name: "هدى" });
    const w = await backend.world(owner, member, stranger, target);
    const created = await command(w.store, owner.identity_id, "circle.create", { name: "الأسرة" });
    if (!created.ok || !created.circle_id) throw new Error("circle not created");
    const circle_id = created.circle_id;
    expect(
      await command(w.store, owner.identity_id, "circle.invite", { circle_id, wasla_code: member.wasla_code }),
    ).toEqual({ ok: true });
    expect(
      await command(w.store, member.identity_id, "circle.respond", { circle_id, action: "accept" }),
    ).toEqual({ ok: true });
    return { w, owner, member, stranger, target, circle_id };
  }

  it("refuses invite, remove and delete by a stranger and by a non-owner member alike", async () => {
    const { w, owner, member, stranger, target, circle_id } = await setup();
    // كلُّ فاعلٍ يحاولُ إزالةَ شخصٍ غيرِه (إزالةُ النفسِ لها رفضٌ مستقلّ `SELF`).
    for (const [actor, victim] of [
      [stranger, member],
      [member, owner],
    ] as const) {
      expect(
        await command(w.store, actor.identity_id, "circle.invite", { circle_id, wasla_code: target.wasla_code }),
      ).toEqual({ ok: false, reason: "CIRCLE_NOT_FOUND" });
      expect(
        await command(w.store, actor.identity_id, "circle.remove_member", { circle_id, wasla_code: victim.wasla_code }),
      ).toEqual({ ok: false, reason: "CIRCLE_NOT_FOUND" });
      expect(await command(w.store, actor.identity_id, "circle.delete", { circle_id })).toEqual({
        ok: false,
        reason: "CIRCLE_NOT_FOUND",
      });
    }
    // لا أثرَ لأيِّ محاولة: العضوُ باقٍ وحدَه، ولا مدعوَّ جديد.
    const members = (await w.membersOf(circle_id)) as Array<{ member_identity_id?: string; status?: string }>;
    expect(members).toHaveLength(1);
  });

  it("does not let a stranger accept an invitation addressed to someone else", async () => {
    const { w, owner, stranger, target, circle_id } = await setup();
    expect(
      await command(w.store, owner.identity_id, "circle.invite", { circle_id, wasla_code: target.wasla_code }),
    ).toEqual({ ok: true });
    expect(
      await command(w.store, stranger.identity_id, "circle.respond", { circle_id, action: "accept" }),
    ).toEqual({ ok: false, reason: "CIRCLE_NOT_FOUND" });
  });

  it("hides the circle from a stranger and answers the same as for a circle that does not exist", async () => {
    const { w, stranger, circle_id } = await setup();
    const seen = await w.store.circle(stranger.identity_id, circle_id);
    const none = await w.store.circle(stranger.identity_id, "00000000-0000-4000-9000-0000000000ff");
    expect(seen.ok && none.ok).toBe(true);
    if (!seen.ok || !none.ok) return;
    expect((seen.value as { found?: unknown }).found).not.toBe(true);
    expect(seen.value).toEqual(none.value);
  });
});
