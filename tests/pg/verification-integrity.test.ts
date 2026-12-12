/**
 * الغرض: ما لا يُثبَتُ إلّا على PostgreSQL حقيقيّ (TR-9): أنَّ القاعدةَ نفسَها ترفضُ العبثَ بسجلِّ
 *   القراراتِ وسجلِّ الوصولِ وبالقضايا (مشغّلات)، وأنَّ جدولَ الانتقالاتِ في القاعدةِ يطابقُ جدولَ
 *   TypeScript حرفاً بحرف، وأنَّ السباقاتِ الحقيقيّةَ بينَ اتّصالاتٍ مستقلّةٍ تنتهي بفائزٍ واحدٍ وسلسلةٍ سليمة.
 * الحالة: منفَّذ. يُتخطّى بلا `DATABASE_URL`؛ وظيفةُ CI «Verify against PostgreSQL» تجعلُ الغيابَ فشلاً.
 */
import { describe, expect, it } from "vitest";
import { DATABASE_URL } from "./harness.js";
import { postgres, type VerificationWorld } from "../conformance/verification-backends.js";
import { CASE_STATUSES, TRANSITIONS, verifyChain } from "../../src/verification/model.js";
import type { Principal } from "../../src/verification/service.js";

const EVIDENCE = { document_type: "national_id", issuing_country: "SA", document_last4: "0001" };

function value<T>(r: { ok: true; value: T } | { ok: false; error: unknown }): T {
  if (!r.ok) throw new Error(`expected ok, got ${JSON.stringify(r.error)}`);
  return r.value;
}

async function inReview(w: VerificationWorld): Promise<{ subject: Principal; reviewer: Principal; id: string; version: number }> {
  const subject = await w.account();
  const reviewer = await w.account("reviewer");
  const opened = value(await w.service.open(subject, { kind: "identity", evidence: EVIDENCE }));
  value(await w.service.submit(subject, opened.case_id, { document_number: "ID000001" }));
  value(await w.service.collectProviderResult("system", opened.case_id));
  const assigned = value(await w.service.assign(reviewer, opened.case_id, {}));
  return { subject, reviewer, id: opened.case_id, version: assigned.version };
}

async function refused(w: VerificationWorld, sql: string, params: unknown[] = []): Promise<string> {
  try {
    await w.pool!.query(sql, params);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error(`statement was accepted: ${sql}`);
}

describe.skipIf(!DATABASE_URL)("verification integrity [postgres]", () => {
  const backend = postgres();

  it("has the same closed transition table in the database as in TypeScript", async () => {
    const w = await backend.world();
    for (const from of CASE_STATUSES) {
      for (const to of CASE_STATUSES) {
        const { rows } = await w.pool!.query<{ allowed: boolean }>("select trust_verification_transition_allowed($1, $2) as allowed", [
          from,
          to,
        ]);
        expect([`${from}>${to}`, rows[0]!.allowed]).toEqual([`${from}>${to}`, `${from}>${to}` in TRANSITIONS]);
      }
    }
  });

  it("refuses update, delete and truncate on the decision log and the access log", async () => {
    const w = await backend.world();
    const { id, reviewer } = await inReview(w);
    value(await w.service.readForStaff(reviewer, id, "review"));
    expect(await refused(w, "update trust_verification_decision set reason_code = 'other' where case_id = $1", [id])).toMatch(/append-only/);
    expect(await refused(w, "delete from trust_verification_decision where case_id = $1", [id])).toMatch(/append-only/);
    expect(await refused(w, "truncate trust_verification_decision")).toMatch(/append-only/);
    expect(await refused(w, "update trust_verification_access set purpose = 'erasure' where case_id = $1", [id])).toMatch(/append-only/);
    expect(await refused(w, "delete from trust_verification_access where case_id = $1", [id])).toMatch(/append-only/);
    expect(await refused(w, "truncate trust_verification_access")).toMatch(/append-only/);
    expect(await refused(w, "delete from trust_verification_case where case_id = $1", [id])).toMatch(/never deleted/);
  });

  it("refuses illegal case writes that bypass the service", async () => {
    const w = await backend.world();
    const { id, version, reviewer, subject } = await inReview(w);
    // انتقالٌ غيرُ موجودٍ في الجدول.
    expect(
      await refused(w, "update trust_verification_case set status = 'open', version = version + 1 where case_id = $1", [id]),
    ).toMatch(/transition in_review -> open is not allowed/);
    // قفزُ الإصدار.
    expect(
      await refused(
        w,
        `update trust_verification_case set status = 'rejected', version = version + 2, decided_by = $2, decided_at = now(),
           decision_reason = 'other' where case_id = $1`,
        [id, reviewer.account_id],
      ),
    ).toMatch(/version must increase by exactly one/);
    // قرارٌ بلا صاحب.
    expect(
      await refused(w, "update trust_verification_case set status = 'rejected', version = version + 1, decided_at = now(), decision_reason = 'other' where case_id = $1", [id]),
    ).toMatch(/trust_verification_decision_shape/);
    // مراجعةُ النفس.
    expect(
      await refused(
        w,
        `update trust_verification_case set status = 'approved', version = version + 1, decided_by = $2, decided_at = now(),
           decision_reason = 'evidence_sufficient', approval_expires_at = now() + interval '1 day' where case_id = $1`,
        [id, subject.account_id],
      ),
    ).toMatch(/trust_verification_self_review/);
    // تغييرٌ بلا انتقال.
    expect(
      await refused(w, "update trust_verification_case set version = version + 1, provider_result = 'failed' where case_id = $1", [id]),
    ).toMatch(/only evidence erasure|written once/);
    // تغييرُ الهويّة.
    expect(await refused(w, "update trust_verification_case set kind = 'account', version = version + 1 where case_id = $1", [id])).toMatch(
      /immutable/,
    );
    // استبدالُ الدليل.
    expect(
      await refused(
        w,
        `update trust_verification_case set version = version + 1, evidence = '{"document_type":"passport","issuing_country":"SA","document_last4":"9999"}'::jsonb where case_id = $1`,
        [id],
      ),
    ).toMatch(/never rewritten/);

    value(await w.service.decide(reviewer, id, { decision: "approved", reason_code: "provider_clear_confirmed", expected_version: version }));
    // القرارُ يُكتَبُ مرّة.
    expect(
      await refused(w, "update trust_verification_case set status = 'revoked', version = version + 1, decided_by = null, revoked_by = $2, revoked_at = now(), revoked_reason = 'other' where case_id = $1", [
        id,
        reviewer.account_id,
      ]),
    ).toMatch(/decision is written once|decision_shape/);
    // الدليلُ الممحوُّ لا يعود.
    const admin = await w.account("admin");
    value(await w.service.erase(admin, subject.account_id, { reason_code: "subject_request" }));
    expect(
      await refused(
        w,
        `update trust_verification_case set version = version + 1, evidence = '{"document_type":"passport","issuing_country":"SA","document_last4":"0001"}'::jsonb where case_id = $1`,
        [id],
      ),
    ).toMatch(/cannot come back/);
  });

  it("detects a decision-log entry altered behind the trigger's back", async () => {
    const w = await backend.world();
    const { id, reviewer, version } = await inReview(w);
    value(await w.service.decide(reviewer, id, { decision: "rejected", reason_code: "document_unreadable", expected_version: version }));
    const admin = await w.account("admin");
    expect(value(await w.service.verifyDecisionChain(admin)).ok).toBe(true);
    const { rows } = await w.pool!.query<{ seq: string }>(
      "select seq::text as seq from trust_verification_decision where case_id = $1 and action = 'reject'",
      [id],
    );
    const seq = Number(rows[0]!.seq);
    const client = await w.pool!.connect();
    try {
      // عبثُ مالكِ القاعدة: تعطيلُ المشغّلِ وتعديلُ السببِ ثمَّ إعادتُه. السلسلةُ تكشفُه.
      await client.query("begin");
      await client.query("alter table trust_verification_decision disable trigger trust_verification_decision_append_only");
      await client.query("update trust_verification_decision set reason_code = 'other' where seq = $1", [seq]);
      await client.query("alter table trust_verification_decision enable trigger trust_verification_decision_append_only");
      await client.query("commit");
    } finally {
      client.release();
    }
    expect(value(await w.service.verifyDecisionChain(admin))).toMatchObject({ ok: false, broken_at: seq });
    expect(value(await w.service.report(admin)).chain).toMatchObject({ ok: false, broken_at: seq });
  });
});

describe.skipIf(!DATABASE_URL)("verification concurrency [postgres]", () => {
  const backend = postgres();

  it("lets exactly one of many concurrent opens of the same kind succeed", async () => {
    const w = await backend.world();
    const subject = await w.account();
    const services = Array.from({ length: 6 }, () => w.sibling());
    const results = await Promise.all(services.map((s) => s.open(subject, { kind: "account" })));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok).map((r) => (r.ok ? null : r.error))).toEqual(Array(5).fill("LIVE_CASE_EXISTS"));
    expect(value(await w.store.casesOfSubject(subject.account_id))).toHaveLength(1);
  });

  it("lets exactly one of two concurrent decisions win; the loser writes nothing", async () => {
    const w = await backend.world();
    const { id, reviewer } = await inReview(w);
    const [a, b] = await Promise.all([
      w.sibling().decide(reviewer, id, { decision: "approved", reason_code: "provider_clear_confirmed" }),
      w.sibling().decide(reviewer, id, { decision: "rejected", reason_code: "details_mismatch" }),
    ]);
    expect([a, b].filter((r) => r.ok)).toHaveLength(1);
    const loser = [a, b].find((r) => !r.ok);
    // خسرَ السباقَ في الكتابة (STALE) أو قرأَ بعدَ الفائز (INVALID_TRANSITION) — لا ثالث.
    expect(loser && !loser.ok ? loser.error : null).toMatch(/^(STALE|INVALID_TRANSITION)$/);
    const log = value(await w.store.decisionLog(id));
    expect(log.filter((e) => e.action === "approve" || e.action === "reject")).toHaveLength(1);
  });

  it("lets exactly one of two reviewers claim a case", async () => {
    const w = await backend.world();
    const subject = await w.account();
    const r1 = await w.account("reviewer");
    const r2 = await w.account("reviewer");
    const opened = value(await w.service.open(subject, { kind: "account" }));
    value(await w.service.submit(subject, opened.case_id, {}));
    const results = await Promise.all([w.sibling().assign(r1, opened.case_id, {}), w.sibling().assign(r2, opened.case_id, {})]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    const loser = results.find((r) => !r.ok);
    expect(loser && !loser.ok ? loser.error : null).toMatch(/^(STALE|FORBIDDEN)$/);
  });

  it("keeps the hash chain contiguous and intact under concurrent writes across cases", async () => {
    const w = await backend.world();
    const subjects = await Promise.all(Array.from({ length: 8 }, () => w.account()));
    await Promise.all(subjects.map((s) => w.sibling().open(s, { kind: "account" })));
    const cases = await Promise.all(subjects.map(async (s) => value(await w.store.casesOfSubject(s.account_id))[0]!));
    await Promise.all(cases.map((c, i) => w.sibling().submit(subjects[i]!, c.case_id, {})));
    const verdict = verifyChain(value(await w.store.decisionLog(null)));
    expect(verdict.ok).toBe(true);
    const { rows } = await w.pool!.query<{ n: string; distinct_prev: string }>(
      "select count(*)::text as n, count(distinct prev_hash)::text as distinct_prev from trust_verification_decision",
    );
    expect(rows[0]!.n).toBe(rows[0]!.distinct_prev);
  });
});
