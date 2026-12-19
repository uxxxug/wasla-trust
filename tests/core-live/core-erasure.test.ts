/**
 * الغرض: محوُ أساسِ الربطِ في Core (`POST /v1/account-links/erase`، Core #153، ADR 0035) أمامَ Core **حقيقيّ**
 *   (`scripts/ci/core-live/up.sh`) بعميلِ Trust نفسِه (`createCoreErasureClient`) وباعتمادِ خدمةِ `wasla-trust`:
 *   (١) حسابٌ ربطَه Trust ثمَّ محاه: الربطُ ينتهي، والمحوُ كاملٌ لأنَّ لا منتجَ آخرَ يمسكُ الهويّة، ومُحلِّلُ Trust يقبلُ
 *   الجوابَ الحقيقيّ؛ والتكرارُ آمنٌ بعدّاتٍ صفريّة. (٢) حسابٌ لم يرَه Core: 200 بعدّاتٍ صفريّةٍ ومحوٍ كامل.
 *   (٣) اعتمادُ المشغّلِ (شخصٌ لا منتج) يُرفَض، فلا يمحو إلّا المنتجُ صاحبُ الحساب.
 * الحالة: منفَّذ. بلا `CORE_LIVE_URL` يُتخطّى، و`TRUST_REQUIRE_CORE_LIVE=1` يجعلُ التخطّي فشلاً (real-core.test.ts).
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createVerificationService } from "../../src/verification/service.js";
import { createMemoryVerificationStore } from "../../src/verification/store.js";
import { createContactService, createFakeOtpSender, createMemoryContactStore } from "../../src/verification/contact.js";
import { createCoreAccountLinksClient, createCoreLinkService, createMemoryCoreLinkStore } from "../../src/verification/core-links.js";
import { createCoreErasureClient } from "../../src/verification/core-erasure.js";

const CORE = process.env.CORE_LIVE_URL;
const OPERATOR = process.env.CORE_LIVE_OPERATOR_TOKEN;
const SERVICE = process.env.CORE_LIVE_SERVICE_TOKEN;

function trustWorld() {
  const email = createFakeOtpSender("email");
  const contactStore = createMemoryContactStore();
  const verification = createVerificationService({ store: createMemoryVerificationStore(), provider: null, accountRole: async () => ({ role: "member", active: true }) });
  const contact = createContactService({ store: contactStore, verification, senders: { email, sms: null }, secret: "core-live-otp-secret-0123456789abcdef0123" });
  const links = createCoreLinkService({
    contact: contactStore,
    links: createMemoryCoreLinkStore(),
    core: createCoreAccountLinksClient({ baseUrl: CORE!, serviceToken: SERVICE! }),
  });
  async function linkedAccount(): Promise<string> {
    const accountId = randomUUID();
    const issued = await contact.issue(accountId, { channel: "email", destination: `trust-erase-${randomUUID().slice(0, 8)}@example.com` });
    if (!issued.ok) throw new Error(JSON.stringify(issued.error));
    const confirmed = await contact.confirm(accountId, { otp_id: issued.value.otp_id, code: email.sent.at(-1)!.code });
    if (!confirmed.ok) throw new Error(JSON.stringify(confirmed.error));
    const linked = await links.link(accountId, { channel: "email" });
    if (!linked.ok) throw new Error(JSON.stringify(linked.error));
    expect(linked.value.status).toBe("linked");
    return accountId;
  }
  return { linkedAccount };
}

describe.skipIf(!CORE)("Trust ↔ real CORE: erasing the link basis CORE keeps (Core #153)", () => {
  it("a linked Trust account: the link ends, the erasure is complete, and a repeat answers zero counts", async () => {
    const t = trustWorld();
    const accountId = await t.linkedAccount();
    const client = createCoreErasureClient({ baseUrl: CORE!, serviceToken: SERVICE! });

    const first = await client.erase(accountId);
    expect(first.ok, JSON.stringify(first)).toBe(true);
    if (!first.ok) return;
    expect(first.value).toMatchObject({ account_id: accountId, link_ended: true, erasure_complete: true, retained: [] });
    expect(first.value.erased_account_links).toBeGreaterThanOrEqual(1);
    expect(first.value.erased_identity_links).toBeGreaterThanOrEqual(1);

    const again = await client.erase(accountId);
    expect(again.ok, JSON.stringify(again)).toBe(true);
    if (!again.ok) return;
    expect(again.value).toMatchObject({ account_id: accountId, link_ended: false, erased_account_links: 0, erased_review_cases: 0, erased_identity_links: 0, erasure_complete: true, retained: [] });
  });

  it("an account CORE never saw: 200 with zero counts and a complete erasure", async () => {
    const accountId = randomUUID();
    const r = await createCoreErasureClient({ baseUrl: CORE!, serviceToken: SERVICE! }).erase(accountId);
    expect(r.ok, JSON.stringify(r)).toBe(true);
    if (!r.ok) return;
    expect(r.value).toMatchObject({ account_id: accountId, link_ended: false, erased_account_links: 0, erased_review_cases: 0, erased_identity_links: 0, erasure_complete: true, retained: [] });
  });

  it("the operator's credential is not a product: Core refuses and Trust reports CORE_REFUSED", async () => {
    const r = await createCoreErasureClient({ baseUrl: CORE!, serviceToken: OPERATOR! }).erase(randomUUID());
    expect(r).toEqual({ ok: false, error: { code: "CORE_REFUSED" } });
  });
});
