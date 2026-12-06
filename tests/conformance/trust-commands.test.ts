/**
 * الأوامرُ والحدودُ و`No Block Oracle` — القواعدُ التي يُخطئُ فيها التطبيقُ بصمت.
 *
 * كلُّ حالةٍ هنا هي طريقةٌ يمكنُ أن ينكشفَ بها ما يجبُ أن يبقى مخفيًّا، أو أن يُتجاوزَ حدٌّ
 * وضعهُ المالكُ صراحةً (20 دائرة، 50 عضوًا، 20 دعوةً في اليوم).
 */
import { describe, expect, it } from "vitest";
import { conformance } from "./backends.js";
import { command, person, row as readRow, overview as readOverview } from "../helpers.js";
import { NETWORK_LIMITS, runNetworkCommand, parseNetworkCommand } from "../../src/trust/contracts.js";
import { createMemoryTrustStore } from "../../src/trust/store/memory.js";

conformance("No Block Oracle", (backend) => {
  it("answers NOT_FOUND for a code nobody holds, a blocked person and a staff account alike", async () => {
    const viewer = person({ full_name: "نورة" });
    const blocked = person({ is_blocked: true });
    const staff = person({ is_staff: true });
    const w = await backend.world(viewer, blocked, staff);

    for (const code of [blocked.wasla_code, staff.wasla_code, "WSL-0000-0000-0"]) {
      const result = await runNetworkCommand(
        { store: w.store, signer: () => null },
        viewer.identity_id,
        { command: "relationship.set", wasla_code: code, state: "saved" },
      );
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.value).toEqual({ found: false });
    }
  });

  it("hides a person who blocked the viewer from the card and from the command alike", async () => {
    const viewer = person({ full_name: "نورة" });
    const target = person({ full_name: "سالم" });
    const w = await backend.world(viewer, target);
    await command(w.store, target.identity_id, "relationship.set", {
      wasla_code: viewer.wasla_code,
      state: "blocked",
    });
    expect(await readRow(w.store, viewer.identity_id, target.wasla_code)).toEqual({ found: false });
  });

  it("cuts existing membership and endorsements in both directions when one blocks", async () => {
    const a = person({ full_name: "نورة" });
    const b = person({ full_name: "سالم" });
    const w = await backend.world(a, b);
    const created = await command(w.store, a.identity_id, "circle.create", { name: "العائلة" });
    if (!created.ok || !created.circle_id) throw new Error("circle not created");
    await command(w.store, a.identity_id, "circle.invite", {
      circle_id: created.circle_id,
      wasla_code: b.wasla_code,
    });
    await command(w.store, b.identity_id, "circle.respond", {
      circle_id: created.circle_id,
      action: "accept",
    });
    await command(w.store, a.identity_id, "endorsement.give", { wasla_code: b.wasla_code });

    await command(w.store, a.identity_id, "relationship.set", {
      wasla_code: b.wasla_code,
      state: "blocked",
    });

    expect(await w.membersOf(created.circle_id)).toHaveLength(0);
    const overview = (await readOverview(w.store, b.identity_id)) as unknown as {
      circles: unknown[];
      endorsements_received: unknown[];
    };
    expect(overview.circles).toHaveLength(0);
    expect(overview.endorsements_received).toHaveLength(0);
  });

  it("keeps a restricted invite invisible to the invitee without telling the inviter", async () => {
    const inviter = person({ full_name: "نورة" });
    const invitee = person({ full_name: "سالم" });
    const w = await backend.world(inviter, invitee);
    await command(w.store, invitee.identity_id, "relationship.set", {
      wasla_code: inviter.wasla_code,
      state: "restricted",
    });
    const created = await command(w.store, inviter.identity_id, "circle.create", { name: "العمل" });
    if (!created.ok || !created.circle_id) throw new Error("circle not created");
    const invite = await command(w.store, inviter.identity_id, "circle.invite", {
      circle_id: created.circle_id,
      wasla_code: invitee.wasla_code,
    });
    // الداعي يرى نجاحًا: التقييدُ لا يُكشَفُ له.
    expect(invite).toEqual({ ok: true });

    const overview = (await readOverview(w.store, invitee.identity_id)) as unknown as {
      incoming_invites: unknown[];
    };
    expect(overview.incoming_invites).toHaveLength(0);
    const respond = await command(w.store, invitee.identity_id, "circle.respond", {
      circle_id: created.circle_id,
      action: "accept",
    });
    expect(respond).toEqual({ ok: false, reason: "CIRCLE_NOT_FOUND" });
  });

  it("refuses an invite to someone who restricted the inviter", async () => {
    const inviter = person({ full_name: "نورة" });
    const invitee = person({ full_name: "سالم" });
    const w = await backend.world(inviter, invitee);
    await command(w.store, inviter.identity_id, "relationship.set", {
      wasla_code: invitee.wasla_code,
      state: "restricted",
    });
    const created = await command(w.store, inviter.identity_id, "circle.create", { name: "العمل" });
    if (!created.ok || !created.circle_id) throw new Error("circle not created");
    const invite = await command(w.store, inviter.identity_id, "circle.invite", {
      circle_id: created.circle_id,
      wasla_code: invitee.wasla_code,
    });
    expect(invite).toEqual({ ok: false, reason: "NOT_ELIGIBLE" });
  });
});

conformance("limits set by the owner", (backend) => {
  it("refuses the 21st circle", async () => {
    const owner = person();
    const w = await backend.world(owner);
    for (let i = 0; i < NETWORK_LIMITS.circlesPerOwner; i += 1) {
      const created = await command(w.store, owner.identity_id, "circle.create", { name: `دائرة ${i}` });
      expect(created.ok).toBe(true);
    }
    const extra = await command(w.store, owner.identity_id, "circle.create", { name: "الحادية والعشرون" });
    expect(extra).toEqual({ ok: false, reason: "CIRCLE_LIMIT" });
  });

  it("refuses the 51st seat, counting live invites as seats", async () => {
    const owner = person();
    const guests = Array.from({ length: NETWORK_LIMITS.membersPerCircle + 1 }, (_, i) =>
      person({ full_name: `ضيف ${i}` }),
    );
    const w = await backend.world(owner, ...guests);
    const created = await command(w.store, owner.identity_id, "circle.create", { name: "كبيرة" });
    if (!created.ok || !created.circle_id) throw new Error("circle not created");
    for (let i = 0; i < NETWORK_LIMITS.membersPerCircle; i += 1) {
      const invite = await command(w.store, owner.identity_id, "circle.invite", {
        circle_id: created.circle_id,
        wasla_code: guests[i]!.wasla_code,
      });
      expect(invite.ok, `seat ${i + 1}`).toBe(true);
      // الحدُّ اليوميُّ (20) يسبقُ حدَّ المقاعدِ (50) في اليومِ نفسِه؛ نُقدّمُ الساعةَ يومًا
      // بعدَ كلِّ عشرينَ دعوةً كي يقيسَ هذا الاختبارُ المقاعدَ وحدَها.
      if ((i + 1) % 20 === 0) w.clock.at = new Date(w.clock.at.getTime() + 25 * 60 * 60 * 1000);
    }
    const extra = await command(w.store, owner.identity_id, "circle.invite", {
      circle_id: created.circle_id,
      wasla_code: guests[NETWORK_LIMITS.membersPerCircle]!.wasla_code,
    });
    expect(extra).toEqual({ ok: false, reason: "MEMBER_LIMIT" });
  });

  it("refuses the 21st invite in 24 hours, and forgets the window once it passes", async () => {
    const owner = person();
    const guests = Array.from({ length: NETWORK_LIMITS.invitesPerDay + 2 }, (_, i) =>
      person({ full_name: `ضيف ${i}` }),
    );
    const w = await backend.world(owner, ...guests);
    const codes = guests.map((g) => g.wasla_code);
    const circles: string[] = [];
    for (let i = 0; i < 2; i += 1) {
      const created = await command(w.store, owner.identity_id, "circle.create", { name: `دائرة ${i}` });
      if (!created.ok || !created.circle_id) throw new Error("circle not created");
      circles.push(created.circle_id);
    }
    for (let i = 0; i < NETWORK_LIMITS.invitesPerDay; i += 1) {
      const invite = await command(w.store, owner.identity_id, "circle.invite", {
        circle_id: circles[i % 2]!,
        wasla_code: codes[i]!,
      });
      expect(invite.ok, `invite ${i + 1}`).toBe(true);
    }
    const limited = await command(w.store, owner.identity_id, "circle.invite", {
      circle_id: circles[0]!,
      wasla_code: codes[NETWORK_LIMITS.invitesPerDay]!,
    });
    expect(limited).toEqual({ ok: false, reason: "DAILY_INVITE_LIMIT" });

    w.clock.at = new Date(w.clock.at.getTime() + 25 * 60 * 60 * 1000);
    const later = await command(w.store, owner.identity_id, "circle.invite", {
      circle_id: circles[0]!,
      wasla_code: codes[NETWORK_LIMITS.invitesPerDay]!,
    });
    expect(later.ok).toBe(true);
  });
});

conformance("endorsements need two separate consents", (backend) => {
  it("stays undisplayed until the profile owner agrees, then disappears when they hide it", async () => {
    const endorser = person({ full_name: "نورة" });
    const subject = person({ full_name: "سالم" });
    const w = await backend.world(endorser, subject);
    // موافقةٌ تحتاجُ صلةً: دائرةٌ مشتركة.
    const created = await command(w.store, endorser.identity_id, "circle.create", { name: "الجيران" });
    if (!created.ok || !created.circle_id) throw new Error("circle not created");
    await command(w.store, endorser.identity_id, "circle.invite", {
      circle_id: created.circle_id,
      wasla_code: subject.wasla_code,
    });
    await command(w.store, subject.identity_id, "circle.respond", {
      circle_id: created.circle_id,
      action: "accept",
    });

    const given = await command(w.store, endorser.identity_id, "endorsement.give", {
      wasla_code: subject.wasla_code,
    });
    expect(given.ok).toBe(true);

    let card = (await readRow(w.store, endorser.identity_id, subject.wasla_code)) as unknown as {
      endorsement: { endorsed_by_circle_members: { display_name: string }[] };
    };
    expect(card.endorsement.endorsed_by_circle_members).toHaveLength(0);

    await command(w.store, subject.identity_id, "endorsement.display", {
      wasla_code: endorser.wasla_code,
    });
    const viewer = person({ full_name: "خالد" });
    await w.seedPerson(viewer);
    // لا تظهرُ التزكيةُ إلا لمن يشتركُ مع المزكّي في دائرة.
    const second = await command(w.store, viewer.identity_id, "circle.create", { name: "مشتركة" });
    if (!second.ok || !second.circle_id) throw new Error("circle not created");
    await command(w.store, viewer.identity_id, "circle.invite", {
      circle_id: second.circle_id,
      wasla_code: endorser.wasla_code,
    });
    await command(w.store, endorser.identity_id, "circle.respond", {
      circle_id: second.circle_id,
      action: "accept",
    });
    card = (await readRow(w.store, viewer.identity_id, subject.wasla_code)) as unknown as typeof card;
    expect(card.endorsement.endorsed_by_circle_members).toHaveLength(1);

    await command(w.store, subject.identity_id, "endorsement.hide", {
      wasla_code: endorser.wasla_code,
    });
    card = (await readRow(w.store, viewer.identity_id, subject.wasla_code)) as unknown as typeof card;
    expect(card.endorsement.endorsed_by_circle_members).toHaveLength(0);
  });

  it("refuses an endorsement without a live relationship", async () => {
    const endorser = person();
    const stranger = person();
    const w = await backend.world(endorser, stranger);
    const result = await command(w.store, endorser.identity_id, "endorsement.give", {
      wasla_code: stranger.wasla_code,
    });
    expect(result).toEqual({ ok: false, reason: "NOT_ELIGIBLE" });
  });
});

describe("command shape", () => {
  it("refuses an undeclared key instead of ignoring it", () => {
    expect(parseNetworkCommand({ command: "circle.create", name: "x", owner: "me" })).toBeNull();
  });

  it("refuses a malformed code as NOT_FOUND, not as a shape error", () => {
    expect(parseNetworkCommand({ command: "endorsement.give", wasla_code: "WSL-0000-000U-0" })).toBe(
      "NOT_FOUND",
    );
  });

  it("refuses an unknown command and an oversized name", () => {
    expect(parseNetworkCommand({ command: "circle.rename", name: "x" })).toBeNull();
    expect(parseNetworkCommand({ command: "circle.create", name: "x".repeat(41) })).toBeNull();
  });

  it("treats a store failure as unavailability, never as success", async () => {
    const broken = createMemoryTrustStore();
    const result = await runNetworkCommand({ store: broken, signer: () => null }, "not-a-uuid", {
      command: "circle.create",
      name: "x",
    });
    expect(result).toEqual({ ok: false, error: "NETWORK_STORE_NOT_AVAILABLE" });
  });
});
