/**
 * الغرض: أداةُ العمليّات `verification-maintenance` على PostgreSQL حقيقيّ — تنهي الموافقةَ المنتهية
 *   وتطبعُ العدَّ وحدَه، ثمَّ لا تفعلُ شيئاً في التشغيلِ الثاني (تكرارٌ آمن).
 * الحالة: منفَّذ.
 */
import { describe, expect, it, vi } from "vitest";
import { verificationMaintenanceMain } from "../../src/ops/verification-maintenance.js";
import { postgres } from "../conformance/verification-backends.js";
import { DATABASE_URL } from "./harness.js";
import { DAY_MS } from "../../src/verification/model.js";

describe("verification-maintenance usage", () => {
  it("refuses without DATABASE_URL", async () => {
    const errors = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(await verificationMaintenanceMain({})).toBe(2);
    } finally {
      errors.mockRestore();
    }
  });
});

describe.skipIf(!DATABASE_URL)("verification-maintenance [postgres]", () => {
  const backend = postgres();
  it("expires a lapsed approval as the system and is idempotent", async () => {
    const w = await backend.world();
    const subject = await w.account();
    const approved = await w.service.approveContactBySystem(subject.account_id, "email_otp");
    expect(approved.ok).toBe(true);
    const schema = w.schema!;
    const later = () => new Date(w.clock.at.getTime() + 400 * DAY_MS);
    const out: string[] = [];
    const writes = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      out.push(String(chunk));
      return true;
    });
    try {
      const extra = { options: `-c search_path=${schema},public` };
      expect(await verificationMaintenanceMain({ DATABASE_URL }, extra, later)).toBe(0);
      expect(await verificationMaintenanceMain({ DATABASE_URL }, extra, later)).toBe(0);
    } finally {
      writes.mockRestore();
    }
    expect(JSON.parse(out[0]!)).toMatchObject({ expired: 1 });
    expect(JSON.parse(out[1]!)).toEqual({ expired: 0, information_expired: 0, evidence_purged: 0 });
    const log = await w.store.decisionLog(approved.ok ? approved.value.case_id : "");
    expect(log.ok && log.value.at(-1)).toMatchObject({ action: "expire", actor_kind: "system", reason_code: "approval_expired" });
  });
});
