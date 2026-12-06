/**
 * الحصصُ تحتَ التزامن (TR-3): أوامرُ متزامنةٌ من الفاعلِ نفسِه لا تتجاوزُ حدودَ المالك.
 * على PostgreSQL يحرسُها `pg_advisory_xact_lock` على الفاعل؛ وبلا القفلِ يتجاوزُ سباقُ
 * «العدُّ ثمّ الإدراج» الحدَّ.
 */
import { expect, it } from "vitest";
import { conformance } from "./backends.js";
import { command, person } from "../helpers.js";
import { NETWORK_LIMITS } from "../../src/trust/contracts.js";

conformance("quotas under concurrency", (backend) => {
  it("creates at most the circle limit when 30 creates race", async () => {
    const owner = person();
    const w = await backend.world(owner);
    const results = await Promise.all(
      Array.from({ length: 30 }, (_, i) => command(w.store, owner.identity_id, "circle.create", { name: `c${i}` })),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(NETWORK_LIMITS.circlesPerOwner);
    expect(results.filter((r) => !r.ok).every((r) => r.reason === "CIRCLE_LIMIT")).toBe(true);
  });

  it("sends at most the daily invite limit when 25 invites race", async () => {
    const owner = person();
    const guests = Array.from({ length: 25 }, () => person());
    const w = await backend.world(owner, ...guests);
    const circle = await command(w.store, owner.identity_id, "circle.create", { name: "كبيرة" });
    if (!circle.circle_id) throw new Error("no circle");
    const results = await Promise.all(
      guests.map((g) =>
        command(w.store, owner.identity_id, "circle.invite", { circle_id: circle.circle_id, wasla_code: g.wasla_code }),
      ),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(NETWORK_LIMITS.invitesPerDay);
    expect(results.filter((r) => !r.ok).every((r) => r.reason === "DAILY_INVITE_LIMIT")).toBe(true);
  });
});
