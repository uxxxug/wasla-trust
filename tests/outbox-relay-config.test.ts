/**
 * الغرض: إعدادُ ناقلِ الصادرِ مغلقٌ افتراضيّاً (Fail-Closed)، وتصنيفُ ردودِ Core، والتأجيلُ الأسّيُّ بسقفِه.
 * الحالة: منفَّذ.
 */
import { describe, expect, it } from "vitest";
import { backoffMs, classify, CORE_PIN_TRUST_EVENT_INGRESS, OutboxRelayRefused, outboxRelayConfigFromEnv, RELAY_LIMITS } from "../src/events/outbox-relay.js";

const full = { TRUST_OUTBOX_RELAY: "on", TRUST_CORE_EVENTS_URL: "https://core.example", TRUST_CORE_SERVICE_TOKEN: "t" };

describe("outboxRelayConfigFromEnv", () => {
  it("is disabled when unset, empty or off", () => {
    for (const v of [undefined, "", "off"]) expect(outboxRelayConfigFromEnv({ ...full, TRUST_OUTBOX_RELAY: v }, true)).toEqual({ enabled: false });
  });

  it("refuses on while the pinned Core does not admit trust.*", () => {
    expect(() => outboxRelayConfigFromEnv(full, false)).toThrow(OutboxRelayRefused);
  });

  it("defaults to the pin: Core 0453cb3 admits trust.*, so on is accepted", () => {
    expect(CORE_PIN_TRUST_EVENT_INGRESS).toBe(true);
    expect(outboxRelayConfigFromEnv(full)).toMatchObject({ enabled: true });
  });

  it("refuses any other flag value, missing URL or token, a non-http URL, and plain http in production", () => {
    const bad = [
      { ...full, TRUST_OUTBOX_RELAY: "true" },
      { ...full, TRUST_CORE_EVENTS_URL: undefined },
      { ...full, TRUST_CORE_SERVICE_TOKEN: "" },
      { ...full, TRUST_CORE_EVENTS_URL: "not a url" },
      { ...full, TRUST_CORE_EVENTS_URL: "ftp://core.example" },
      { ...full, TRUST_CORE_EVENTS_URL: "http://core.example", NODE_ENV: "production" },
    ];
    for (const env of bad) expect(() => outboxRelayConfigFromEnv(env, true), JSON.stringify(env)).toThrow(OutboxRelayRefused);
  });

  it("enables with everything present once ingress is admitted", () => {
    expect(outboxRelayConfigFromEnv({ ...full, NODE_ENV: "production" }, true)).toEqual({ enabled: true, baseUrl: "https://core.example", serviceToken: "t" });
    expect(outboxRelayConfigFromEnv({ ...full, TRUST_CORE_EVENTS_URL: "http://127.0.0.1:4000" }, true)).toMatchObject({ enabled: true });
  });
});

describe("classify", () => {
  const id = "e1";
  it("maps Core's documented statuses", () => {
    expect(classify(202, { event_id: id, accepted: true, first_delivery: true }, id)).toEqual({ kind: "delivered", status: 202, first_delivery: true });
    expect(classify(202, { event_id: "other", accepted: true, first_delivery: true }, id)).toMatchObject({ kind: "retry", reason: "contract_violation" });
    expect(classify(202, { event_id: id, accepted: false, first_delivery: true }, id)).toMatchObject({ kind: "retry", reason: "contract_violation" });
    expect(classify(202, null, id)).toMatchObject({ kind: "retry", reason: "contract_violation" });
    expect(classify(400, {}, id)).toMatchObject({ kind: "rejected", reason: "core_rejected" });
    expect(classify(401, {}, id)).toEqual({ kind: "refused", status: 401 });
    expect(classify(403, {}, id)).toEqual({ kind: "refused", status: 403 });
    expect(classify(429, {}, id)).toMatchObject({ kind: "retry", reason: "rate_limited" });
    expect(classify(503, {}, id)).toMatchObject({ kind: "retry", reason: "server_error" });
    expect(classify(200, {}, id)).toMatchObject({ kind: "retry", reason: "unexpected_status" });
    expect(classify(404, {}, id)).toMatchObject({ kind: "retry", reason: "unexpected_status" });
  });
});

describe("backoffMs", () => {
  it("doubles from the base and caps at the maximum", () => {
    expect(backoffMs(1)).toBe(RELAY_LIMITS.baseBackoffMs);
    expect(backoffMs(2)).toBe(2 * RELAY_LIMITS.baseBackoffMs);
    expect(backoffMs(4)).toBe(8 * RELAY_LIMITS.baseBackoffMs);
    expect(backoffMs(40)).toBe(RELAY_LIMITS.maxBackoffMs);
  });
});
