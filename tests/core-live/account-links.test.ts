/**
 * الغرض: ربطُ حسابِ Trust بهويّةِ Core (TR-10) أمامَ Core **حقيقيّ** (`scripts/ci/core-live/up.sh`) باعتمادِ خدمةٍ
 *   اسمُه `wasla-trust`: (١) ربطٌ عبرَ قناةٍ وثّقَها Trust برمز؛ (٢) تعارضٌ يفتحُ فيه Core قضيّةَ مراجعة، ويقرؤها Trust
 *   للعرضِ فقط؛ (٣) قرارُ مراجِعٍ في Core (شخصٌ بدورِ `support_agent` منحَه إيّاه المشغّلُ عبرَ `POST /v1/memberships`)
 *   يظهرُ في Trust كما هو، ولا يغيّرُ الربطَ ولا يمنحُ صلاحية. Trust لا يملكُ طابوراً موازياً (قرارُ المالك).
 * الحالة: منفَّذ. بلا `CORE_LIVE_URL` يُتخطّى، و`TRUST_REQUIRE_CORE_LIVE=1` يجعلُ التخطّي فشلاً (real-core.test.ts).
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createVerificationService } from "../../src/verification/service.js";
import { createMemoryVerificationStore } from "../../src/verification/store.js";
import { createContactService, createFakeOtpSender, createMemoryContactStore } from "../../src/verification/contact.js";
import { createCoreAccountLinksClient, createCoreLinkService, createMemoryCoreLinkStore } from "../../src/verification/core-links.js";

const CORE = process.env.CORE_LIVE_URL;
const OPERATOR = process.env.CORE_LIVE_OPERATOR_TOKEN;
const SERVICE = process.env.CORE_LIVE_SERVICE_TOKEN;
const ORG = process.env.CORE_LIVE_ORGANIZATION_ID;
const REQUIRED = process.env.TRUST_REQUIRE_CORE_LIVE === "1";

it("CORE_LIVE_ORGANIZATION_ID is set when the job requires real Core", () => {
  if (REQUIRED) expect(ORG, "TRUST_REQUIRE_CORE_LIVE=1 without CORE_LIVE_ORGANIZATION_ID").toBeTruthy();
});

async function core(path: string, init: { method?: string; token?: string; body?: unknown } = {}) {
  const response = await fetch(new URL(path, CORE), {
    method: init.method ?? "GET",
    headers: {
      "content-type": "application/json",
      "x-correlation-id": `trust-core-live-${randomUUID()}`,
      ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
}

/** مراجِعٌ في Core: شخصٌ، ثمَّ عضويّةٌ بدورِ `support_agent` يمنحُها المشغّل، ثمَّ جلسة. */
async function reviewer(): Promise<{ principalId: string; token: string }> {
  const reg = await core("/v1/identities", { method: "POST", body: { channel_type: "telegram", external_id: `trust-reviewer-${randomUUID()}`, display_name: "Reviewer" } });
  expect(reg.status).toBe(201);
  const principalId = String(reg.body.principal_id);
  const member = await core("/v1/memberships", { method: "POST", token: OPERATOR, body: { principal_id: principalId, organization_id: ORG, roles: ["support_agent"] } });
  expect(member.status, JSON.stringify(member.body)).toBe(201);
  const session = await core("/v1/sessions", { method: "POST", token: OPERATOR, body: { principal_id: principalId, channel_type: "telegram" } });
  expect(session.status).toBe(201);
  return { principalId, token: String(session.body.access_token) };
}

function trustWorld() {
  const email = createFakeOtpSender("email");
  const contactStore = createMemoryContactStore();
  const verification = createVerificationService({ store: createMemoryVerificationStore(), provider: null, accountRole: async () => ({ role: "member", active: true }) });
  const contact = createContactService({ store: contactStore, verification, senders: { email, sms: null }, secret: "core-live-otp-secret-0123456789abcdef0123" });
  const requests: string[] = [];
  const recording: typeof fetch = async (input, init) => {
    requests.push(`${init?.method ?? "GET"} ${new URL(String(input instanceof Request ? input.url : input)).pathname}`);
    return fetch(input, init);
  };
  const links = createCoreLinkService({
    contact: contactStore,
    links: createMemoryCoreLinkStore(),
    core: createCoreAccountLinksClient({ baseUrl: CORE!, serviceToken: SERVICE!, fetch: recording }),
  });
  async function verifiedAccount(address: string): Promise<string> {
    const accountId = randomUUID();
    const issued = await contact.issue(accountId, { channel: "email", destination: address });
    if (!issued.ok) throw new Error(JSON.stringify(issued.error));
    const confirmed = await contact.confirm(accountId, { otp_id: issued.value.otp_id, code: email.sent.at(-1)!.code });
    if (!confirmed.ok) throw new Error(JSON.stringify(confirmed.error));
    return accountId;
  }
  return { links, verifiedAccount, requests };
}

function value<T>(r: { ok: true; value: T } | { ok: false; error: unknown }): T {
  if (!r.ok) throw new Error(`expected ok, got ${JSON.stringify(r.error)}`);
  return r.value;
}

describe.skipIf(!CORE)("Trust ↔ real CORE: account links and Core-owned review cases", () => {
  it("links a Trust account through a channel Trust verified by OTP; a repeat is idempotent", async () => {
    const t = trustWorld();
    const address = `trust-live-${randomUUID().slice(0, 8)}@example.com`;
    const a = await t.verifiedAccount(address);
    const first = value(await t.links.link(a, { channel: "email" }));
    expect(first).toMatchObject({ status: "linked", channel: "email", review_case: null, read_only: true, grants_permissions: false });
    expect(first.account_link_id).toMatch(/^[0-9a-f-]{36}$/);
    const again = value(await t.links.link(a, { channel: "email" }));
    expect(again.account_link_id).toBe(first.account_link_id);
    expect(JSON.stringify(first)).not.toContain("identity_id");
  });

  it("a conflict opens a Core review case that Trust shows read-only; the reviewer's decision in Core is what Trust shows", async () => {
    const t = trustWorld();
    const address = `trust-live-${randomUUID().slice(0, 8)}@example.com`;
    const a = await t.verifiedAccount(address);
    value(await t.links.link(a, { channel: "email" }));
    // حسابٌ ثانٍ في Trust بالقناةِ نفسِها: Core يرفضُ الدمجَ ويفتحُ قضيّة.
    const b = await t.verifiedAccount(address);
    const opened = value(await t.links.link(b, { channel: "email" }));
    expect(opened).toMatchObject({ status: "conflict", review_case_fresh: true, review_owner: "wasla-core", read_only: true, grants_permissions: false });
    const caseId = opened.review_case!.review_case_id;
    expect(opened.review_case).toMatchObject({ status: "open", decision: null, assigned: false });
    expect(["account_linked_elsewhere", "identity_linked_elsewhere"]).toContain(opened.review_case!.conflict_kind);

    // Core نفسُه يقولُ الشيءَ ذاتَه لمالكِ القضيّة.
    const direct = await core(`/v1/account-link-review-cases/${caseId}`, { token: SERVICE });
    expect(direct.status).toBe(200);
    expect(direct.body).toMatchObject({ review_case_id: caseId, system: "wasla-trust", account_id: b, status: "open" });

    // اعتمادُ خدمةِ Trust لا يصلُ إلى طابورِ المراجِعين ولا يقرّر.
    expect((await core("/v1/account-link-review-cases", { token: SERVICE })).status).toBe(403);
    expect((await core(`/v1/account-link-review-cases/${caseId}/decision`, { method: "POST", token: SERVICE, body: { decision: "dismissed", reason: "x" } })).status).toBe(403);

    // المراجِعُ في Core يتولّى ويقرّر.
    const r = await reviewer();
    const assigned = await core(`/v1/account-link-review-cases/${caseId}/assign`, { method: "POST", token: r.token, body: { reviewer_principal_id: r.principalId } });
    expect(assigned.status, JSON.stringify(assigned.body)).toBe(200);
    expect(value(await t.links.status(b)).review_case).toMatchObject({ status: "in_review", assigned: true, decision: null });
    const decided = await core(`/v1/account-link-review-cases/${caseId}/decision`, { method: "POST", token: r.token, body: { decision: "upheld", reason: "different people, channel reused" } });
    expect(decided.status, JSON.stringify(decided.body)).toBe(200);

    const shown = value(await t.links.status(b));
    expect(shown).toMatchObject({ status: "conflict", review_case_fresh: true, grants_permissions: false, read_only: true });
    expect(shown.review_case).toMatchObject({ review_case_id: caseId, status: "resolved_upheld", decision: "upheld", decision_reason: "different people, channel reused" });
    expect(shown.review_case!.resolved_at).toBeTruthy();

    // ما طلبَه Trust من Core: الربطُ وقراءةُ القضيّةِ فقط.
    for (const call of t.requests) expect(call).toMatch(/^(POST \/v1\/account-links|GET \/v1\/account-link-review-cases\/[0-9a-f-]{36})$/);
  });
});
