/**
 * الغرض: ناقلُ الصادرِ أمامَ Core الحقيقيّ (`POST /v1/events`). يتبعُ التثبيت (`contracts/core-pin.json`
 *   `capabilities.trust_event_ingress`):
 *   - `false`: Core المثبَّتُ يرفضُ مغلّفَ Trust الصالحَ (`400`/`403`) — فإبقاءُ الناقلِ مغلقاً صحيح، ولا يُدّعى تسليم.
 *   - `true`: الناقلُ يسلّمُ حدثَين لحسابٍ واحدٍ بالترتيب، وإعادةُ الإرسالِ تعودُ `first_delivery:false`؛ وCore نفسُه يرفضُ
 *     `grants_permissions:true` (`400`) ونوعاً خارجَ `trust.*` باعتمادِ Trust (`403`) — فالحدودُ مفروضةٌ في الطرفين.
 * الحالة: منفَّذ. بلا `CORE_LIVE_URL` يُتخطّى، و`TRUST_REQUIRE_CORE_LIVE=1` يجعلُ التخطّي فشلاً (real-core.test.ts).
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { verificationChangedEvent } from "../../src/events/trust-verification.js";
import { CORE_PIN_TRUST_EVENT_INGRESS, createCoreEventsClient, createMemoryOutboxRelayStore, createOutboxRelay } from "../../src/events/outbox-relay.js";

const CORE = process.env.CORE_LIVE_URL;
const SERVICE = process.env.CORE_LIVE_SERVICE_TOKEN;

const change = (account: string, previous: "none" | "contact_verified", level: "contact_verified" | "identity_verified") =>
  verificationChangedEvent({ account_id: account, previous, level, cause: { case_id: randomUUID(), kind: "identity", action: "approve" }, at: new Date().toISOString() });

describe.skipIf(!CORE)("trust.* events against the real Core", () => {
  it.runIf(!CORE_PIN_TRUST_EVENT_INGRESS)("the pinned Core refuses a valid Trust envelope, so the relay stays closed", async () => {
    const envelope = change(randomUUID(), "none", "contact_verified").envelope as Record<string, unknown>;
    const response = await fetch(new URL("/v1/events", CORE), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${SERVICE}`, "x-correlation-id": String(envelope.correlation_id) },
      body: JSON.stringify(envelope),
    });
    await response.text();
    expect([400, 403]).toContain(response.status);
  });

  it.runIf(CORE_PIN_TRUST_EVENT_INGRESS)("the relay delivers one account's events in order, idempotently", async () => {
    const store = createMemoryOutboxRelayStore();
    const account = randomUUID();
    const first = change(account, "none", "contact_verified");
    const second = change(account, "contact_verified", "identity_verified");
    for (const e of [first, second]) store.append({ event_id: e.event_id, event_type: e.event_type, entity_id: e.entity_id, envelope: e.envelope });
    const core = createCoreEventsClient({ baseUrl: CORE!, serviceToken: SERVICE! });
    const run = await createOutboxRelay({ store, core }).runOnce();
    expect(run).toEqual({ ok: true, value: { status: "ran", delivered: 2, already_held: 0, retried: 0, refused: 0, rejected: 0, dead: 0, halted: false } });
    expect(store.rows.every((r) => r.published_at !== null)).toBe(true);
    expect(await core.submit(first.envelope as Record<string, unknown>)).toEqual({ kind: "delivered", status: 202, first_delivery: false });
  });

  it.runIf(CORE_PIN_TRUST_EVENT_INGRESS)("Core itself refuses grants_permissions:true (400) and a non-trust.* type on Trust's credential (403)", async () => {
    const post = async (envelope: Record<string, unknown>) => {
      const r = await fetch(new URL("/v1/events", CORE), {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${SERVICE}`, "x-correlation-id": String(envelope.correlation_id) },
        body: JSON.stringify(envelope),
      });
      await r.text();
      return r.status;
    };
    const base = change(randomUUID(), "none", "contact_verified").envelope as Record<string, unknown>;
    expect(await post({ ...base, payload: { ...(base.payload as Record<string, unknown>), grants_permissions: true } })).toBe(400);
    expect(await post({ ...base, event_id: randomUUID(), event_type: "core.identity.verified" })).toBe(403);
  });
});
