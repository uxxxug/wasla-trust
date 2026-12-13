/**
 * الغرض: بصمةُ عقودِ Core التي يعتمدُ عليها Trust (TR-10) مربوطةٌ بدبّوسِ CI: `contracts/core-pin.json` يسمّي
 *   commit Core نفسَه الذي يثبّتُه `WASLA_CORE_SHA` في كلِّ موضعٍ من `.github/workflows/ci.yml`، ويحملُ sha256 لكلِّ
 *   ملفِّ عقد. مطابقةُ البصماتِ لملفّاتِ Core الحقيقيّةِ عندَ ذلك الـcommit تجري في وظيفةِ «Verify against real Core»
 *   (tests/core-live/contract-pin.test.ts) لأنَّها وحدَها تسحبُ Core. لا نسخةَ محلّيّةَ من ملفّاتِ Core (قاعدةُ X3b في Core).
 * الحالة: منفَّذ.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CORE_PIN_TRUST_EVENT_INGRESS } from "../src/events/outbox-relay.js";

const pin = JSON.parse(readFileSync(new URL("../contracts/core-pin.json", import.meta.url), "utf8")) as { core_sha: string; capabilities: { trust_event_ingress: boolean }; files: Record<string, string> };
const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");

describe("Core contract pin", () => {
  it("names the Core commit CI pins, everywhere CI pins Core", () => {
    expect(pin.core_sha).toMatch(/^[0-9a-f]{40}$/);
    const pinned = [...ci.matchAll(/WASLA_CORE_SHA:\s*([0-9a-f]{40})/g)].map((m) => m[1]);
    expect(pinned).toEqual([pin.core_sha]);
    const fetched = [...ci.matchAll(/fetch core uxxxug\/wasla-core ([0-9a-f]{40})/g)].map((m) => m[1]);
    expect(fetched).toEqual([pin.core_sha]);
  });

  it("fingerprints the contracts Trust depends on", () => {
    expect(Object.keys(pin.files).sort()).toEqual([
      "contracts/events/core.identity.account_link_review.opened.v1.schema.json",
      "contracts/events/core.identity.verified.v1.schema.json",
      "contracts/events/envelope.schema.json",
      "contracts/openapi/core-v1.yaml",
    ]);
    for (const digest of Object.values(pin.files)) expect(digest).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("declares whether the pinned Core admits trust.* events, mirrored by the relay gate", () => {
    expect(Object.keys(pin.capabilities)).toEqual(["trust_event_ingress"]);
    expect(typeof pin.capabilities.trust_event_ingress).toBe("boolean");
    expect(CORE_PIN_TRUST_EVENT_INGRESS).toBe(pin.capabilities.trust_event_ingress);
  });
});
