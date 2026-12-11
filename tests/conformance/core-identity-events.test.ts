/**
 * TR-7: استهلاكُ `core.identity.verified` v1 عبرَ HTTP على المخزنين — النجاح، والتكرار، وتبديلُ حدثٍ
 * مسجَّل، والترتيبُ المعكوس، والتوقيعُ الخاطئ، والعقدُ المكسور، وانقطاعُ المخزن، والشخصُ الذي يصلُ
 * بعدَ حدثِه، والتسليمُ المتزامن. الحدثُ هنا مبنيٌّ بشكلِ Core حرفياً؛ وضدَّ Core الحقيقيِّ:
 * `tests/core-live/identity-events.test.ts`.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { conformance } from "./backends.js";
import { person } from "../helpers.js";
import { createTrustServer } from "../../src/http/app.js";
import { unsafeDevHeaderAuthenticator } from "../../src/http/auth.js";
import { createCoreEventReceiver, CORE_EVENTS_PATH } from "../../src/events/receiver.js";
import { signatureOf, type IdentityVerificationSink } from "../../src/events/core-identity.js";
import { exportMyData, readMyCard } from "../../src/trust/contracts.js";

const SECRET = "s".repeat(40);

function envelope(identityId: string, over: Record<string, unknown> = {}, payload: Record<string, unknown> = {}) {
  return {
    event_id: randomUUID(),
    event_type: "core.identity.verified",
    version: 1,
    producer: "wasla-core",
    occurred_at: "2026-12-04T09:00:00.000Z",
    correlation_id: `corr-${randomUUID()}`,
    causation_id: null,
    entity_type: "identity",
    entity_id: identityId,
    payload: {
      identity_id: identityId,
      principal_id: randomUUID(),
      channel_type: "telegram",
      verified_at: "2026-12-04T09:00:00.000Z",
      ...payload,
    },
    ...over,
  };
}

const servers: Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
});

async function receiverFor(sink: IdentityVerificationSink): Promise<string> {
  const server = createTrustServer({
    deps: { store: sink as never, signer: () => null },
    authenticate: unsafeDevHeaderAuthenticator(),
    coreEvents: createCoreEventReceiver({ secrets: [SECRET], sink }),
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}${CORE_EVENTS_PATH}`;
}

async function deliver(url: string, event: Record<string, unknown> | string, opts: { secret?: string; eventId?: string; signature?: string } = {}) {
  const body = typeof event === "string" ? event : JSON.stringify(event);
  const id = opts.eventId ?? (typeof event === "string" ? "" : String(event.event_id));
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-wasla-signature": opts.signature ?? signatureOf(opts.secret ?? SECRET, body),
      "x-wasla-event-id": id,
      "x-wasla-delivery-attempt": "1",
    },
    body,
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

conformance("core.identity.verified consumer", (backend) => {
  it("a genuine event marks an enrolled person verified, and the card shows it on the next read", async () => {
    const nura = person({ identity_verified: false });
    const w = await backend.world(nura);
    const url = await receiverFor(w.store);
    const deps = { store: w.store, signer: () => null };
    expect((await readMyCard(deps, nura.identity_id)).ok && (await readMyCard(deps, nura.identity_id))).toMatchObject({
      value: { identity: { verified: false } },
    });
    const res = await deliver(url, envelope(nura.identity_id));
    expect(res).toEqual({ status: 200, body: { outcome: "applied" } });
    expect(await readMyCard(deps, nura.identity_id)).toMatchObject({ ok: true, value: { identity: { verified: true } } });
  });

  it("the data export carries the durable verification Trust holds (and null before any event)", async () => {
    const nura = person({ identity_verified: false });
    const w = await backend.world(nura);
    const url = await receiverFor(w.store);
    const deps = { store: w.store, signer: () => null };
    const before = await exportMyData(deps, nura.identity_id, "2026-12-11T00:00:00.000Z");
    expect(before).toMatchObject({ ok: true, value: { subject: { identity_verified: false, identity_verification: null } } });
    const event = envelope(nura.identity_id, {}, { channel_type: "phone", verified_at: "2026-12-04T09:00:00.000Z" });
    await deliver(url, event);
    const after = await exportMyData(deps, nura.identity_id, "2026-12-11T00:00:00.000Z");
    expect(after.ok).toBe(true);
    if (!after.ok) return;
    expect(after.value.subject).toEqual({
      wasla_code: expect.any(String),
      display_name: expect.any(String),
      identity_verified: true,
      identity_verification: { source: "wasla-core", status: "verified", channel_type: "phone", verified_at: "2026-12-04T09:00:00.000Z" },
    });
    expect(after.value.includes).toContain("identity_verification");
    // معرّفُ Core الداخليُّ لا يُصدَّر.
    expect(JSON.stringify(after.value)).not.toContain(String((event.payload as { principal_id: string }).principal_id));
  });

  it("the same event delivered again is a 200 duplicate with no second effect", async () => {
    const nura = person({ identity_verified: false });
    const w = await backend.world(nura);
    const url = await receiverFor(w.store);
    const event = envelope(nura.identity_id);
    expect((await deliver(url, event)).body).toEqual({ outcome: "applied" });
    expect(await deliver(url, event)).toEqual({ status: 200, body: { outcome: "duplicate" } });
    expect(await deliver(url, event)).toEqual({ status: 200, body: { outcome: "duplicate" } });
  });

  it("a different body under a recorded event_id is refused 409 and changes nothing", async () => {
    const nura = person({ identity_verified: false });
    const w = await backend.world(nura);
    const url = await receiverFor(w.store);
    const event = envelope(nura.identity_id);
    await deliver(url, event);
    const swapped = { ...event, payload: { ...(event.payload as object), channel_type: "email" } };
    expect(await deliver(url, swapped)).toEqual({ status: 409, body: { code: "event_id_conflict" } });
  });

  it("an event older than the applied one is recorded as stale and does not overwrite", async () => {
    const nura = person({ identity_verified: false });
    const w = await backend.world(nura);
    const url = await receiverFor(w.store);
    await deliver(url, envelope(nura.identity_id, { occurred_at: "2026-12-05T00:00:00.000Z" }));
    const older = envelope(nura.identity_id, { occurred_at: "2026-12-01T00:00:00.000Z" });
    expect(await deliver(url, older)).toEqual({ status: 200, body: { outcome: "stale" } });
    expect(await deliver(url, older)).toEqual({ status: 200, body: { outcome: "duplicate" } });
  });

  it("a person enrolled after the event takes the durable state", async () => {
    const late = person({ identity_verified: false });
    const w = await backend.world();
    const url = await receiverFor(w.store);
    expect((await deliver(url, envelope(late.identity_id))).body).toEqual({ outcome: "applied" });
    await w.seedPerson(late);
    expect(await readMyCard({ store: w.store, signer: () => null }, late.identity_id)).toMatchObject({
      ok: true,
      value: { identity: { verified: true } },
    });
  });

  it("a forged or missing signature is 401 and nothing is recorded", async () => {
    const nura = person({ identity_verified: false });
    const w = await backend.world(nura);
    const url = await receiverFor(w.store);
    const event = envelope(nura.identity_id);
    expect(await deliver(url, event, { secret: "x".repeat(40) })).toEqual({ status: 401, body: { code: "invalid_signature" } });
    expect(await deliver(url, event, { signature: "" })).toEqual({ status: 401, body: { code: "invalid_signature" } });
    expect(await deliver(url, event, { signature: "sha1=abc" })).toEqual({ status: 401, body: { code: "invalid_signature" } });
    // A signature over other bytes (the body was altered in transit).
    const body = JSON.stringify(event);
    expect(await deliver(url, body.replace("telegram", "phone"), { eventId: String(event.event_id), signature: signatureOf(SECRET, body) })).toEqual({
      status: 401,
      body: { code: "invalid_signature" },
    });
    // Nothing applied: the genuine one is still the first.
    expect((await deliver(url, event)).body).toEqual({ outcome: "applied" });
  });

  it("an event that breaks the contract is 422 even when correctly signed", async () => {
    const nura = person({ identity_verified: false });
    const w = await backend.world(nura);
    const url = await receiverFor(w.store);
    const id = nura.identity_id;
    const bad: Record<string, unknown>[] = [
      envelope(id, { producer: "wasla-market" }),
      envelope(id, { entity_id: randomUUID() }),
      envelope(id, { entity_type: "person" }),
      envelope(id, { extra: 1 }),
      envelope(id, {}, { channel_type: "sms" }),
      envelope(id, {}, { verified_at: "yesterday" }),
      envelope(id, {}, { display_name: "leak" }),
      envelope(id, {}, { identity_id: "not-a-uuid" }),
      envelope(id, { occurred_at: "2026-12-04" }),
    ];
    for (const e of bad) expect(await deliver(url, e), JSON.stringify(e)).toEqual({ status: 422, body: { code: "invalid_event" } });
    // The id header must be the body's event_id: the dedupe key cannot lie.
    expect(await deliver(url, envelope(id), { eventId: randomUUID() })).toEqual({ status: 422, body: { code: "invalid_event" } });
    expect(await deliver(url, "not json", { eventId: randomUUID() })).toEqual({ status: 422, body: { code: "invalid_event" } });
    expect(await deliver(url, envelope(id, { event_type: "core.money.credited" }))).toEqual({ status: 422, body: { code: "unsupported_event" } });
    expect(await deliver(url, envelope(id, { version: 2 }))).toEqual({ status: 422, body: { code: "unsupported_event" } });
    expect(await readMyCard({ store: w.store, signer: () => null }, id)).toMatchObject({ value: { identity: { verified: false } } });
  });

  it("concurrent deliveries of one event apply it exactly once", async () => {
    const nura = person({ identity_verified: false });
    const w = await backend.world(nura);
    const url = await receiverFor(w.store);
    const event = envelope(nura.identity_id);
    const results = await Promise.all(Array.from({ length: 8 }, () => deliver(url, event)));
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(results.filter((r) => r.body.outcome === "applied")).toHaveLength(1);
    expect(results.filter((r) => r.body.outcome === "duplicate")).toHaveLength(7);
  });

  it("an oversized body is 413 before any parsing", async () => {
    const w = await backend.world();
    const url = await receiverFor(w.store);
    const big = JSON.stringify({ pad: "x".repeat(70 * 1024) });
    const res = await deliver(url, big, { eventId: randomUUID() });
    expect(res).toEqual({ status: 413, body: { code: "payload_too_large" } });
  });
});

it("store outage: 503 (Core retries) and the retry applies once the store is back", async () => {
  const { createMemoryTrustStore } = await import("../../src/trust/store/memory.js");
  const store = createMemoryTrustStore();
  const nura = person({ identity_verified: false });
  store.seedPerson(nura);
  const url = await receiverFor(store);
  const event = envelope(nura.identity_id);
  store.failNextWrite();
  expect(await deliver(url, event)).toEqual({ status: 503, body: { code: "store_unavailable" } });
  expect(store.inboundEvents()).toHaveLength(0);
  expect(store.personByCode(nura.wasla_code)?.identity_verified).toBe(false);
  expect(await deliver(url, event)).toEqual({ status: 200, body: { outcome: "applied" } });
  expect(store.verificationOf(nura.identity_id)?.source_event_id).toBe(event.event_id);
});

it("PostgreSQL unreachable: 503, never a 2xx Core would treat as delivered", async () => {
  const { createPgTrustStore } = await import("../../src/trust/store/pg.js");
  const down = createPgTrustStore({ connect: () => Promise.reject(new Error("ECONNREFUSED")) });
  const url = await receiverFor(down);
  expect(await deliver(url, envelope(randomUUID()))).toEqual({ status: 503, body: { code: "store_unavailable" } });
});

it("refuses to build a receiver with a secret Core would not accept (< 32 chars) or none", () => {
  expect(() => createCoreEventReceiver({ secrets: ["short"], sink: {} as never })).toThrow(/at least 32/);
  expect(() => createCoreEventReceiver({ secrets: [], sink: {} as never })).toThrow(/at least 32/);
});

it("accepts the previous secret during rotation", async () => {
  const { createMemoryTrustStore } = await import("../../src/trust/store/memory.js");
  const store = createMemoryTrustStore();
  const server = createServer(createCoreEventReceiver({ secrets: [SECRET, "p".repeat(32)], sink: store }));
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  expect((await deliver(url, envelope(randomUUID()), { secret: "p".repeat(32) })).status).toBe(200);
});
