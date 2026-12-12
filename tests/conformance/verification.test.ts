/**
 * الغرض: سلوكُ نظامِ التحقّقِ (TR-9) على المخزنين: آلةُ الحالات، مستوياتُ الثقة، الصلاحيّات،
 *   سجلّا القراراتِ والوصول، الاستبقاءُ والمحو. الاختلافُ بينَ الذاكرةِ وPostgreSQL عيب.
 * الحالة: منفَّذ.
 */
import { describe, expect, it } from "vitest";
import { verificationConformance, type VerificationWorld } from "./verification-backends.js";
import { createVerificationService, DEFAULT_VERIFICATION_POLICY, type Principal } from "../../src/verification/service.js";
import { createMemoryVerificationStore } from "../../src/verification/store.js";
import { DAY_MS, TRANSITIONS, CASE_STATUSES, verifyChain } from "../../src/verification/model.js";

const EVIDENCE = { document_type: "national_id", issuing_country: "SA", document_last4: "1234" };

function value<T>(r: { ok: true; value: T } | { ok: false; error: unknown }): T {
  if (!r.ok) throw new Error(`expected ok, got ${JSON.stringify(r.error)}`);
  return r.value;
}

async function identityToReview(w: VerificationWorld, subject: Principal, number = "AB991234"): Promise<string> {
  const opened = value(await w.service.open(subject, { kind: "identity", evidence: { ...EVIDENCE, document_last4: number.slice(-4) } }));
  value(await w.service.submit(subject, opened.case_id, { document_number: number }));
  value(await w.service.collectProviderResult("system", opened.case_id));
  return opened.case_id;
}

async function approveIdentity(w: VerificationWorld, subject: Principal, reviewer: Principal): Promise<string> {
  const id = await identityToReview(w, subject);
  value(await w.service.assign(reviewer, id, {}));
  value(await w.service.decide(reviewer, id, { decision: "approved", reason_code: "provider_clear_confirmed" }));
  return id;
}

verificationConformance("verification cases", (backend) => {
  it("walks an identity case through provider check, review and approval, and raises the trust level", async () => {
    const w = await backend.world();
    const subject = await w.account();
    const reviewer = await w.account("reviewer");

    expect(value(await w.service.level(subject.account_id))).toMatchObject({ level: "none", grants_permissions: false });
    const opened = value(await w.service.open(subject, { kind: "identity", evidence: EVIDENCE }));
    expect(opened).toMatchObject({ status: "open", version: 1, evidence: EVIDENCE });
    expect(JSON.stringify(opened)).not.toContain("provider_ref");

    const submitted = value(await w.service.submit(subject, opened.case_id, { document_number: "AB991234" }));
    expect(submitted.status).toBe("awaiting_provider");
    // الرقمُ الكاملُ يذهبُ للمزوّدِ ولا يُحفَظ.
    const stored = value(await w.store.getCase(opened.case_id));
    expect(JSON.stringify(stored)).not.toContain("AB991234");

    const collected = value(await w.service.collectProviderResult("system", opened.case_id));
    expect(collected).toMatchObject({ status: "pending_review", provider_result: "clear", has_evidence: true });
    expect("evidence" in (collected as object)).toBe(false);

    value(await w.service.assign(reviewer, opened.case_id, {}));
    const decided = value(
      await w.service.decide(reviewer, opened.case_id, { decision: "approved", reason_code: "provider_clear_confirmed", expected_version: 4 }),
    );
    expect(decided).toMatchObject({ status: "approved", decided_by: reviewer.account_id, version: 5 });
    expect(decided.approval_expires_at).toBe(new Date(w.clock.at.getTime() + 365 * DAY_MS).toISOString());

    const level = value(await w.service.level(subject.account_id));
    expect(level).toMatchObject({ level: "identity_verified", grants_permissions: false });
    expect(level.basis).toEqual([{ kind: "identity", case_id: opened.case_id, approval_expires_at: decided.approval_expires_at }]);
    expect(w.changes.at(-1)).toMatchObject({ account_id: subject.account_id, previous: "none", level: "identity_verified" });

    const log = value(await w.store.decisionLog(opened.case_id));
    expect(log.map((e) => e.action)).toEqual(["open", "submit", "provider_result", "assign", "approve"]);
    expect(log.map((e) => e.actor_kind)).toEqual(["account", "account", "provider", "account", "account"]);
    expect(verifyChain(value(await w.store.decisionLog(null)))).toMatchObject({ ok: true });
  });

  it("requires an approved identity before a provider case, and reaches provider_verified", async () => {
    const w = await backend.world();
    const subject = await w.account();
    const reviewer = await w.account("reviewer");
    const business = { document_type: "business_registration", issuing_country: "SA", document_last4: "5550" };
    expect(await w.service.open(subject, { kind: "provider", evidence: business })).toEqual({ ok: false, error: "PREREQUISITE_MISSING" });
    await approveIdentity(w, subject, reviewer);
    const opened = value(await w.service.open(subject, { kind: "provider", evidence: business }));
    value(await w.service.submit(subject, opened.case_id, { document_number: "CR1005550" }));
    value(await w.service.collectProviderResult(reviewer, opened.case_id));
    value(await w.service.assign(reviewer, opened.case_id, {}));
    value(await w.service.decide(reviewer, opened.case_id, { decision: "approved", reason_code: "provider_clear_confirmed" }));
    expect(value(await w.service.level(subject.account_id)).level).toBe("provider_verified");
  });

  it("refuses malformed input and evidence that does not belong to the kind", async () => {
    const w = await backend.world();
    const subject = await w.account();
    const bad: unknown[] = [
      null,
      [],
      { kind: "passport" },
      { kind: "identity" },
      { kind: "identity", evidence: { ...EVIDENCE, document_number: "AB991234" } },
      { kind: "identity", evidence: { ...EVIDENCE, issuing_country: "sa" } },
      { kind: "identity", evidence: { ...EVIDENCE, document_type: "business_registration" } },
      { kind: "account", evidence: EVIDENCE },
      { kind: "identity", evidence: EVIDENCE, role: "admin" },
    ];
    for (const body of bad) expect(await w.service.open(subject, body)).toEqual({ ok: false, error: "INVALID_REQUEST" });
    const opened = value(await w.service.open(subject, { kind: "identity", evidence: EVIDENCE }));
    expect(await w.service.submit(subject, opened.case_id, { document_number: "AB990000" })).toEqual({ ok: false, error: "EVIDENCE_MISMATCH" });
    expect(await w.service.submit(subject, opened.case_id, { document_number: "12" })).toEqual({ ok: false, error: "INVALID_REQUEST" });
    expect(await w.service.submit(subject, opened.case_id, {})).toEqual({ ok: false, error: "INVALID_REQUEST" });
  });

  it("allows only one live case per kind, and a new case after a terminal one", async () => {
    const w = await backend.world();
    const subject = await w.account();
    const first = value(await w.service.open(subject, { kind: "account" }));
    expect(await w.service.open(subject, { kind: "account" })).toEqual({ ok: false, error: "LIVE_CASE_EXISTS" });
    value(await w.service.withdraw(subject, first.case_id));
    expect(await w.service.withdraw(subject, first.case_id)).toEqual({ ok: false, error: "INVALID_TRANSITION" });
    const second = value(await w.service.open(subject, { kind: "account" }));
    expect(second.case_id).not.toBe(first.case_id);
    const mine = value(await w.service.mine(subject));
    expect(mine.cases.map((c) => c.status).sort()).toEqual(["open", "withdrawn"]);
  });

  it("keeps the provider outage, pending and failed outcomes honest", async () => {
    const w = await backend.world();
    const subject = await w.account();
    const reviewer = await w.account("reviewer");
    const opened = value(await w.service.open(subject, { kind: "identity", evidence: { ...EVIDENCE, document_last4: "123X" } }));
    w.provider.down = true;
    expect(await w.service.submit(subject, opened.case_id, { document_number: "AB99123X" })).toEqual({ ok: false, error: "PROVIDER_UNAVAILABLE" });
    expect(value(await w.store.getCase(opened.case_id))?.status).toBe("open");
    w.provider.down = false;
    value(await w.service.submit(subject, opened.case_id, { document_number: "AB99123X" }));
    expect(value(await w.service.collectProviderResult("system", opened.case_id))).toBe("pending");
    expect(await w.service.decide(reviewer, opened.case_id, { decision: "approved", reason_code: "evidence_sufficient" })).toEqual({
      ok: false,
      error: "NOT_ASSIGNED",
    });

    const other = await w.account();
    const failed = await identityToReview(w, other, "ZZ001239");
    value(await w.service.assign(reviewer, failed, {}));
    expect(await w.service.decide(reviewer, failed, { decision: "approved", reason_code: "evidence_sufficient" })).toEqual({
      ok: false,
      error: "PROVIDER_FAILED",
    });
    value(await w.service.decide(reviewer, failed, { decision: "rejected", reason_code: "provider_failed" }));
    expect(value(await w.service.level(other.account_id)).level).toBe("none");

    const third = await w.account();
    const consider = await identityToReview(w, third, "QQ001238");
    value(await w.service.assign(reviewer, consider, {}));
    expect(await w.service.decide(reviewer, consider, { decision: "approved", reason_code: "provider_clear_confirmed" })).toEqual({
      ok: false,
      error: "INVALID_REQUEST",
    });
    value(await w.service.decide(reviewer, consider, { decision: "approved", reason_code: "evidence_sufficient" }));
  });

  it("requests information with a deadline, accepts the response, and expires an unanswered request", async () => {
    const w = await backend.world();
    const subject = await w.account();
    const reviewer = await w.account("reviewer");
    const id = await identityToReview(w, subject);
    value(await w.service.assign(reviewer, id, {}));
    expect(await w.service.requestInformation(reviewer, id, { reason_code: "because" })).toEqual({ ok: false, error: "INVALID_REQUEST" });
    const asked = value(await w.service.requestInformation(reviewer, id, { reason_code: "clearer_document" }));
    expect(asked.information_due_at).toBe(new Date(w.clock.at.getTime() + 14 * DAY_MS).toISOString());
    expect(value(await w.service.readOwn(subject, id))).toMatchObject({ status: "awaiting_information", information_reason: "clearer_document" });
    expect(await w.service.respond(subject, id, {})).toEqual({ ok: false, error: "INVALID_REQUEST" });
    value(await w.service.respond(subject, id, { confirmation: true }));
    value(await w.service.requestInformation(reviewer, id, { reason_code: "confirm_details" }));

    w.clock.at = new Date(w.clock.at.getTime() + 15 * DAY_MS);
    const run = value(await w.service.maintenance("system"));
    expect(run.information_expired).toBeGreaterThanOrEqual(1);
    expect(value(await w.service.readOwn(subject, id)).status).toBe("expired");
  });

  it("expires approvals after their validity, lowering the level, and purges evidence after retention", async () => {
    const w = await backend.world();
    const subject = await w.account();
    const reviewer = await w.account("reviewer");
    const id = await approveIdentity(w, subject, reviewer);
    w.clock.at = new Date(w.clock.at.getTime() + 366 * DAY_MS);
    expect(value(await w.service.level(subject.account_id)).level).toBe("none");
    const run = value(await w.service.maintenance("system"));
    expect(run.expired).toBeGreaterThanOrEqual(1);
    const expired = value(await w.store.getCase(id))!;
    expect(expired.status).toBe("expired");
    expect(expired.evidence).toEqual(EVIDENCE);
    expect(w.changes.at(-1)).toMatchObject({ previous: "identity_verified", level: "none", cause: { action: "expire" } });

    w.clock.at = new Date(w.clock.at.getTime() + 91 * DAY_MS);
    const purge = value(await w.service.maintenance("system"));
    expect(purge.evidence_purged).toBeGreaterThanOrEqual(1);
    const purged = value(await w.store.getCase(id))!;
    expect(purged.evidence).toBeNull();
    expect(purged.evidence_purged_at).toBe(w.clock.at.toISOString());
    expect(value(await w.store.decisionLog(id)).at(-1)).toMatchObject({ action: "evidence_purged", reason_code: "retention" });
  });

  it("revokes an approval (admin only) and the level drops at once", async () => {
    const w = await backend.world();
    const subject = await w.account();
    const reviewer = await w.account("reviewer");
    const admin = await w.account("admin");
    const id = await approveIdentity(w, subject, reviewer);
    expect(await w.service.revoke(reviewer, id, { reason_code: "fraud_confirmed" })).toEqual({ ok: false, error: "FORBIDDEN" });
    expect(await w.service.revoke(admin, id, { reason_code: "nope" })).toEqual({ ok: false, error: "INVALID_REQUEST" });
    value(await w.service.revoke(admin, id, { reason_code: "document_invalidated" }));
    expect(value(await w.service.level(subject.account_id)).level).toBe("none");
    expect(await w.service.revoke(admin, id, { reason_code: "fraud_confirmed" })).toEqual({ ok: false, error: "INVALID_TRANSITION" });
  });

  it("erases a subject: live cases withdrawn, approvals revoked, evidence redacted, every step logged", async () => {
    const w = await backend.world();
    const subject = await w.account();
    const reviewer = await w.account("reviewer");
    const admin = await w.account("admin");
    const identity = await approveIdentity(w, subject, reviewer);
    const account = value(await w.service.open(subject, { kind: "account" }));
    expect(await w.service.erase(reviewer, subject.account_id, { reason_code: "subject_request" })).toEqual({ ok: false, error: "FORBIDDEN" });
    expect(await w.service.erase(admin, admin.account_id, { reason_code: "subject_request" })).toEqual({ ok: false, error: "FORBIDDEN" });
    expect(value(await w.service.erase(admin, subject.account_id, { reason_code: "subject_request" }))).toEqual({ cases: 2 });
    const a = value(await w.store.getCase(identity))!;
    const b = value(await w.store.getCase(account.case_id))!;
    expect(a).toMatchObject({ status: "revoked", evidence: null, revoked_reason: "subject_request" });
    expect(a.erased_at).not.toBeNull();
    expect(b).toMatchObject({ status: "withdrawn", evidence: null });
    expect(value(await w.service.level(subject.account_id)).level).toBe("none");
    const access = value(await w.service.accessLog(admin, { subject: subject.account_id }));
    expect(access.some((e) => e.purpose === "erasure" && e.case_id === identity)).toBe(true);
    // المحوُ لا يمحو سجلَّ القرار: يبقى بلا دليل.
    const log = value(await w.store.decisionLog(identity));
    expect(log.map((e) => e.action).slice(-2)).toEqual(["revoke", "erased"]);
    expect(JSON.stringify(log)).not.toContain("document_last4");
  });

  it("approves a contact (account) case by a verified channel as the system, never as a person", async () => {
    const w = await backend.world();
    const subject = await w.account();
    const approved = value(await w.service.approveContactBySystem(subject.account_id, "email_otp"));
    expect(approved).toMatchObject({ kind: "account", status: "approved", decision_reason: "channel_verified" });
    expect(value(await w.service.level(subject.account_id)).level).toBe("contact_verified");
    const log = value(await w.store.decisionLog(approved.case_id));
    expect(log.slice(1).every((e) => e.actor_kind === "system" && e.actor_account_id === null)).toBe(true);
    // إعادةُ التوثيقِ لا تفتحُ قضيّةً ثانية.
    expect(value(await w.service.approveContactBySystem(subject.account_id, "email_otp")).case_id).toBe(approved.case_id);
  });

  it("keeps the TypeScript transition table closed: every listed edge is reachable only by its actions", () => {
    for (const key of Object.keys(TRANSITIONS)) {
      const [from, to] = key.split(">");
      expect(CASE_STATUSES).toContain(from);
      expect(CASE_STATUSES).toContain(to);
    }
    expect(Object.keys(TRANSITIONS).some((k) => k.startsWith("approved>approved"))).toBe(false);
    expect(Object.keys(TRANSITIONS).some((k) => k.startsWith("rejected>"))).toBe(false);
  });
});

describe("verification policy", () => {
  it("accepts configured periods and refuses nonsense", async () => {
    const base = { store: createMemoryVerificationStore(), provider: null, accountRole: async () => null };
    expect(() => createVerificationService({ ...base, policy: { evidenceRetentionDays: 0 } })).toThrow(RangeError);
    expect(() => createVerificationService({ ...base, policy: { informationDeadlineDays: 1.5 } })).toThrow(RangeError);
    const clock = { at: new Date("2026-12-04T09:00:00.000Z") };
    const service = createVerificationService({ ...base, now: () => clock.at, policy: { approvalValidityDays: { account: 30, identity: 365, provider: 365 } } });
    const approved = await service.approveContactBySystem("00000000-0000-4000-8000-0000000000f1", "email_otp");
    expect(approved.ok && approved.value.approval_expires_at).toBe("2027-01-03T09:00:00.000Z");
    expect(DEFAULT_VERIFICATION_POLICY.evidenceRetentionDays).toBe(90);
  });
});
