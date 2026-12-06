/**
 * بطاقتي (U-1) على المخزنين: معرّفي ورمزُ QR الحاليّ، والتدويرُ يُبطِلُ كلَّ رمزٍ سابقٍ
 * دونَ تغييرِ المعرّفِ العامّ.
 */
import { expect, it } from "vitest";
import { conformance } from "./backends.js";
import { person } from "../helpers.js";
import {
  readMyCard,
  readNetworkPerson,
  runNetworkCommand,
  type TrustNetworkDeps,
} from "../../src/trust/contracts.js";
import { createHmacQrSigner } from "../../src/trust/qr.js";

const signer = createHmacQrSigner("t".repeat(32));

conformance("my card", (backend) => {
  async function setup() {
    const me = person({ full_name: "نورة الحربي", identity_verified: true });
    const other = person({ full_name: "سالم" });
    const w = await backend.world(me, other);
    const deps: TrustNetworkDeps = { store: w.store, signer: () => signer };
    return { me, other, w, deps };
  }

  it("shows my code, my name, Core's verification and a signed QR for the current version", async () => {
    const { me, deps } = await setup();
    const card = await readMyCard(deps, me.identity_id);
    expect(card).toEqual({
      ok: true,
      value: {
        wasla_code: me.wasla_code,
        display_name: "نورة الحربي",
        identity: { verified: true },
        qr: { token: signer.sign({ waslaCode: me.wasla_code, version: 1 }), version: 1 },
      },
    });
  });

  it("lets someone else open my trust card by scanning the QR", async () => {
    const { me, other, deps } = await setup();
    const card = await readMyCard(deps, me.identity_id);
    if (!card.ok || card.value.qr === null) throw new Error("no card");
    const seen = await readNetworkPerson(deps, { userId: other.identity_id, languageCode: "ar" }, {
      kind: "qr",
      qrToken: card.value.qr.token,
    });
    expect(seen.ok && seen.value).toMatchObject({ found: true, self: false, wasla_code: me.wasla_code });
  });

  it("rotating the QR invalidates the old token and keeps the public code", async () => {
    const { me, other, deps } = await setup();
    const before = await readMyCard(deps, me.identity_id);
    const rotated = await runNetworkCommand(deps, me.identity_id, { command: "card.rotate_qr" });
    expect(rotated).toEqual({ ok: true, value: { ok: true } });
    const after = await readMyCard(deps, me.identity_id);
    if (!before.ok || !after.ok || before.value.qr === null || after.value.qr === null)
      throw new Error("no card");
    expect(after.value.wasla_code).toBe(before.value.wasla_code);
    expect(after.value.qr.version).toBe(2);
    const viewer = { userId: other.identity_id, languageCode: "ar" };
    const old = await readNetworkPerson(deps, viewer, { kind: "qr", qrToken: before.value.qr.token });
    expect(old).toEqual({ ok: true, value: { found: false } });
    const fresh = await readNetworkPerson(deps, viewer, { kind: "qr", qrToken: after.value.qr.token });
    expect(fresh.ok && fresh.value).toMatchObject({ found: true, wasla_code: me.wasla_code });
  });

  it("has no QR when signing is off, but the card still works", async () => {
    const { me, w } = await setup();
    const card = await readMyCard({ store: w.store, signer: () => null }, me.identity_id);
    expect(card.ok && card.value.qr).toBeNull();
    expect(card.ok && card.value.wasla_code).toBe(me.wasla_code);
  });

  it("refuses a caller who is not an active person", async () => {
    const erased = person({ erased_at: "2026-12-01T00:00:00.000Z" });
    const suspended = person({ is_blocked: true });
    const w = await backend.world(erased, suspended);
    const deps: TrustNetworkDeps = { store: w.store, signer: () => signer };
    for (const id of [erased.identity_id, suspended.identity_id, "00000000-0000-4000-8000-ffffffffffff"]) {
      expect(await readMyCard(deps, id)).toEqual({ ok: false, error: "ACTOR_UNAVAILABLE" });
    }
    expect(await runNetworkCommand(deps, erased.identity_id, { command: "card.rotate_qr" })).toEqual({
      ok: false,
      error: "ACTOR_UNAVAILABLE",
    });
  });
});
