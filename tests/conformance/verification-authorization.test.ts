/**
 * الغرض: صلاحيّاتُ التحقّق (TR-9) على المخزنين: مَن يرى، مَن يُسنِد، مَن يقرّر، ومَن يقرأُ الدليل —
 *   وأنَّ كلَّ قراءةٍ للدليلِ مسجَّلةٌ قبلَ إعادتِه. كلُّ رفضٍ هنا يجبُ ألّا يكتبَ شيئاً.
 * الحالة: منفَّذ.
 */
import { randomUUID, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { verificationConformance, type VerificationWorld } from "./verification-backends.js";
import type { Principal } from "../../src/verification/service.js";

const EVIDENCE = { document_type: "passport", issuing_country: "JO", document_last4: "4321" };

function value<T>(r: { ok: true; value: T } | { ok: false; error: unknown }): T {
  if (!r.ok) throw new Error(`expected ok, got ${JSON.stringify(r.error)}`);
  return r.value;
}

async function caseInReview(w: VerificationWorld): Promise<{ subject: Principal; reviewer: Principal; id: string }> {
  const subject = await w.account();
  const reviewer = await w.account("reviewer");
  const opened = value(await w.service.open(subject, { kind: "identity", evidence: EVIDENCE }));
  value(await w.service.submit(subject, opened.case_id, { document_number: "P0004321" }));
  value(await w.service.collectProviderResult("system", opened.case_id));
  return { subject, reviewer, id: opened.case_id };
}

async function logLength(w: VerificationWorld, id: string): Promise<number> {
  return value(await w.store.decisionLog(id)).length;
}

/**
 * المعرّفاتُ العشوائيّةُ في الطابور، تُطبَّعُ قبلَ تأكيداتِ «لا يتسرّب» حتّى لا تُطابِقَ أرقامُها
 * قيمةَ الدليل: UUID (القضيّةُ والحسابات)، و`provider_ref` (`tkyc_` + 24 خانةً من sha256
 * مرجعِ القضيّة، `src/verification/kyc.ts:59`). لا شيءَ غيرُهما يتغيّرُ بينَ تشغيلٍ وآخر.
 */
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const PROVIDER_REF = /tkyc_[0-9a-f]{24}/g;

function forLeakCheck(json: string): string {
  return json.replace(UUID, "<uuid>").replace(PROVIDER_REF, "<provider_ref>");
}

verificationConformance("verification authorization", (backend) => {
  it("hides another member's case as not found, for every subject action", async () => {
    const w = await backend.world();
    const { id } = await caseInReview(w);
    const stranger = await w.account();
    const before = await logLength(w, id);
    expect(await w.service.readOwn(stranger, id)).toEqual({ ok: false, error: "NOT_FOUND" });
    expect(await w.service.withdraw(stranger, id)).toEqual({ ok: false, error: "NOT_FOUND" });
    expect(await w.service.submit(stranger, id, {})).toEqual({ ok: false, error: "NOT_FOUND" });
    expect(await w.service.respond(stranger, id, { confirmation: true })).toEqual({ ok: false, error: "NOT_FOUND" });
    expect(await w.service.readOwn(stranger, "not-a-uuid")).toEqual({ ok: false, error: "NOT_FOUND" });
    expect(await logLength(w, id)).toBe(before);
  });

  it("keeps members out of every staff operation", async () => {
    const w = await backend.world();
    const { id } = await caseInReview(w);
    const member = await w.account();
    expect(await w.service.queue(member, {})).toEqual({ ok: false, error: "FORBIDDEN" });
    expect(await w.service.readForStaff(member, id, "review")).toEqual({ ok: false, error: "FORBIDDEN" });
    expect(await w.service.assign(member, id, {})).toEqual({ ok: false, error: "FORBIDDEN" });
    expect(await w.service.decide(member, id, { decision: "approved", reason_code: "evidence_sufficient" })).toEqual({
      ok: false,
      error: "FORBIDDEN",
    });
    expect(await w.service.collectProviderResult(member, id)).toEqual({ ok: false, error: "FORBIDDEN" });
    expect(await w.service.report(member)).toEqual({ ok: false, error: "FORBIDDEN" });
    expect(await w.service.decisionLog(member, null)).toEqual({ ok: false, error: "FORBIDDEN" });
    expect(await w.service.accessLog(member, {})).toEqual({ ok: false, error: "FORBIDDEN" });
    expect(await w.service.maintenance(member)).toEqual({ ok: false, error: "FORBIDDEN" });
  });

  it("forbids reviewing your own case, even for an admin, and hides it from your queue", async () => {
    const w = await backend.world();
    const admin = await w.account("admin");
    const opened = value(await w.service.open(admin, { kind: "identity", evidence: EVIDENCE }));
    value(await w.service.submit(admin, opened.case_id, { document_number: "P0004321" }));
    value(await w.service.collectProviderResult("system", opened.case_id));
    expect(value(await w.service.queue(admin, { status: "pending_review" })).some((c) => c.case_id === opened.case_id)).toBe(false);
    expect(await w.service.assign(admin, opened.case_id, {})).toEqual({ ok: false, error: "FORBIDDEN" });
    expect(await w.service.readForStaff(admin, opened.case_id, "admin_audit")).toEqual({ ok: false, error: "FORBIDDEN" });
    const other = await w.account("admin");
    expect(await w.service.assign(other, opened.case_id, { assignee_account_id: admin.account_id })).toEqual({
      ok: false,
      error: "FORBIDDEN",
    });
  });

  it("lets only the assigned reviewer decide; reviewers cannot reassign; admins can, to staff only", async () => {
    const w = await backend.world();
    const { id, reviewer, subject } = await caseInReview(w);
    const second = await w.account("reviewer");
    const admin = await w.account("admin");
    const member = await w.account();
    expect(await w.service.assign(reviewer, id, { assignee_account_id: second.account_id })).toEqual({ ok: false, error: "FORBIDDEN" });
    value(await w.service.assign(reviewer, id, {}));
    expect(await w.service.assign(second, id, {})).toEqual({ ok: false, error: "FORBIDDEN" });
    expect(await w.service.decide(second, id, { decision: "rejected", reason_code: "document_unreadable" })).toEqual({
      ok: false,
      error: "NOT_ASSIGNED",
    });
    expect(await w.service.readForStaff(second, id, "review")).toEqual({ ok: false, error: "NOT_ASSIGNED" });
    expect(await w.service.assign(admin, id, { assignee_account_id: member.account_id })).toEqual({ ok: false, error: "INVALID_REQUEST" });
    expect(await w.service.assign(admin, id, { assignee_account_id: subject.account_id })).toEqual({ ok: false, error: "FORBIDDEN" });
    expect(await w.service.assign(admin, id, { assignee_account_id: reviewer.account_id })).toEqual({ ok: false, error: "INVALID_TRANSITION" });
    value(await w.service.assign(admin, id, { assignee_account_id: second.account_id }));
    expect(await w.service.decide(reviewer, id, { decision: "rejected", reason_code: "document_unreadable" })).toEqual({
      ok: false,
      error: "NOT_ASSIGNED",
    });
    value(await w.service.decide(second, id, { decision: "rejected", reason_code: "document_unreadable" }));
  });

  it("refuses a decision on a stale version without writing", async () => {
    const w = await backend.world();
    const { id, reviewer } = await caseInReview(w);
    const assigned = value(await w.service.assign(reviewer, id, {}));
    const before = await logLength(w, id);
    expect(
      await w.service.decide(reviewer, id, { decision: "approved", reason_code: "evidence_sufficient", expected_version: assigned.version - 1 }),
    ).toEqual({ ok: false, error: "STALE" });
    expect(await logLength(w, id)).toBe(before);
  });

  it("logs every evidence read with its purpose before returning it", async () => {
    const w = await backend.world();
    const { id, reviewer, subject } = await caseInReview(w);
    const admin = await w.account("admin");
    expect(await w.service.readForStaff(reviewer, id, undefined)).toEqual({ ok: false, error: "INVALID_REQUEST" });
    expect(await w.service.readForStaff(reviewer, id, "admin_audit")).toEqual({ ok: false, error: "FORBIDDEN" });
    value(await w.service.assign(reviewer, id, {}));
    const read = value(await w.service.readForStaff(reviewer, id, "review"));
    expect(read.evidence).toEqual(EVIDENCE);
    value(await w.service.readForStaff(admin, id, "admin_audit"));
    value(await w.service.readOwn(subject, id));
    const log = value(await w.service.accessLog(admin, { case_id: id }));
    expect(log.map((e) => [e.actor_account_id, e.purpose])).toEqual([
      [reviewer.account_id, "review"],
      [admin.account_id, "admin_audit"],
      [subject.account_id, "subject_self"],
    ]);
    // الطابورُ لا يحملُ الدليل. تُستبدَلُ المعرّفاتُ العشوائيّةُ أوّلاً ثمَّ يبقى التأكيدُ
    // الأصليُّ كاملاً: لا تظهرُ «4321» في أيِّ مكانٍ، مقتبسةً أو مقنّعةً («****4321»)
    // أو مدمجة. فشلَ التأكيدُ على main `128647ba` (الشوط 49749170901) لأنَّ UUID
    // عشوائيّاً احتوى «4321»؛ العلاجُ تطبيعُ المعرّفات، لا تخفيفُ الكاشف.
    const queue = forLeakCheck(JSON.stringify(value(await w.service.queue(admin, {}))));
    expect(queue).not.toContain("4321");
    expect(queue).not.toContain("document_last4");
    expect(queue).not.toContain(EVIDENCE.document_type);
  });

  // In-suite mutation: the same pipeline over the real queue output of this backend, with a
  // masked/embedded copy of the evidence injected into a real row, must trip the check.
  // If forLeakCheck ever erased the value itself (or the assertion were narrowed back to a
  // quoted "4321"), these cases would pass silently; here they must be seen.
  it("the queue leak check trips on a real queue row carrying the evidence in any form", async () => {
    const w = await backend.world();
    const { id, reviewer } = await caseInReview(w);
    value(await w.service.assign(reviewer, id, {}));
    const admin = await w.account("admin");
    const rows = value(await w.service.queue(admin, {}));
    expect(rows.length).toBeGreaterThan(0);
    const last4 = EVIDENCE.document_last4;
    for (const leak of [`****${last4}`, `doc ${last4} JO`, last4, `x${last4}`]) {
      const mutated = rows.map((r, i) => (i === 0 ? { ...r, note: leak } : r));
      const seen = forLeakCheck(JSON.stringify(mutated));
      expect(seen, `leak form ${JSON.stringify(leak)} must stay visible`).toContain(last4);
    }
    // And the clean, normalized output of the same rows does not.
    expect(forLeakCheck(JSON.stringify(rows))).not.toContain(last4);
  });

  it("validates queue filters and caps the page", async () => {
    const w = await backend.world();
    const reviewer = await w.account("reviewer");
    expect(await w.service.queue(reviewer, { status: "nope" })).toEqual({ ok: false, error: "INVALID_REQUEST" });
    expect(await w.service.queue(reviewer, { kind: "nope" })).toEqual({ ok: false, error: "INVALID_REQUEST" });
    expect(await w.service.queue(reviewer, { limit: "0" })).toEqual({ ok: false, error: "INVALID_REQUEST" });
    expect(await w.service.queue(reviewer, { limit: "201" })).toEqual({ ok: false, error: "INVALID_REQUEST" });
    expect(await w.service.queue(reviewer, { limit: "-1" })).toEqual({ ok: false, error: "INVALID_REQUEST" });
    expect(value(await w.service.queue(reviewer, { limit: "200", kind: "account", status: "open" }))).toEqual(expect.any(Array));
  });

  it("reports counts, backlog and chain state to admins, with grants_permissions false", async () => {
    const w = await backend.world();
    await caseInReview(w);
    const admin = await w.account("admin");
    const report = value(await w.service.report(admin));
    expect(report.grants_permissions).toBe(false);
    expect(report.chain.ok).toBe(true);
    expect(report.backlog.waiting).toBeGreaterThanOrEqual(1);
    expect(report.counts.some((r) => r.kind === "identity" && r.status === "pending_review")).toBe(true);
    expect(value(await w.service.verifyDecisionChain(admin)).ok).toBe(true);
  });
});

// الكاشفُ نفسُه، بقيمٍ ثابتة: التطبيعُ يُزيلُ المعرّفاتِ العشوائيّةَ فقط ولا يُخفي الدليلَ بأيِّ صيغة.
describe("the queue leak check", () => {
  const leaks = [
    ["full", '{"document_last4":"4321"}'],
    ["quoted value", '{"note":"4321"}'],
    ["masked", '{"note":"****4321"}'],
    ["embedded", '{"note":"doc 4321 JO"}'],
    ["next to an id", `{"case_id":"${randomUUID()}","note":"x4321"}`],
  ] as const;
  for (const [name, json] of leaks) {
    it(`still sees a ${name} leak after normalizing ids`, () => {
      expect(forLeakCheck(json)).toContain("4321");
    });
  }

  it("finds nothing in a clean queue row", () => {
    const clean = `{"case_id":"${randomUUID()}","provider_ref":"tkyc_${randomBytes(12).toString("hex")}","has_evidence":true}`;
    expect(forLeakCheck(clean)).not.toContain("4321");
  });

  it("is stable: 100000 random ids never trip it once normalized", () => {
    let raw = 0;
    let tripped = 0;
    for (let i = 0; i < 100_000; i += 1) {
      const row = `{"case_id":"${randomUUID()}","provider_ref":"tkyc_${randomBytes(12).toString("hex")}"}`;
      if (row.includes("4321")) raw += 1;
      if (forLeakCheck(row).includes("4321")) tripped += 1;
    }
    expect(tripped).toBe(0);
    // The premise: without normalizing, random ids contain «4321» about 80 times in
    // 100000 rows (52 positions × 1/65536 each), so zero would mean the ids changed shape.
    expect(raw).toBeGreaterThan(0);
  });
});
