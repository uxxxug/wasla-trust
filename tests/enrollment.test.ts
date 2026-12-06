/**
 * التسجيلُ التطويريّ (TR-2) والبطاقةُ المحايدة: شخصٌ يُنشأُ عبرَ HTTP، يُرى برمزِه، ولا تحملُ
 * أيُّ استجابةٍ مفرداتِ Move (دور، مدينة، تقييم، مركبة).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import { createTrustServer } from "../src/http/app.js";
import { unsafeDevHeaderAuthenticator } from "../src/http/auth.js";
import { parseEnrollmentBody } from "../src/trust/enrollment.js";
import { createMemoryTrustStore } from "../src/trust/store/memory.js";
import { isCanonicalWaslaCode, waslaCodeFromBytes } from "../src/domain/wasla-code.js";

const MOVE_VOCABULARY = /\b(rider|driver|role|role_badge|city|city_name_ar|city_name_en|rating_average|rating_count|vehicle|vehicle_summary|track_record|official_verification)\b/;

describe("parseEnrollmentBody", () => {
  it("accepts a display name and an optional verification flag", () => {
    expect(parseEnrollmentBody({ display_name: "  نورة  " })).toEqual({ display_name: "نورة", identity_verified: false });
    expect(parseEnrollmentBody({ display_name: "Salem", identity_verified: true })).toEqual({
      display_name: "Salem",
      identity_verified: true,
    });
  });
  it.each([
    null,
    [],
    {},
    { display_name: "" },
    { display_name: "   " },
    { display_name: "x".repeat(81) },
    { display_name: 7 },
    { display_name: "a", identity_verified: "yes" },
    { display_name: "a", role: "driver" },
  ])("rejects %j", (body) => {
    expect(parseEnrollmentBody(body)).toBeNull();
  });
});

describe("memory enrollment", () => {
  it("issues canonical, distinct codes", async () => {
    const store = createMemoryTrustStore();
    const codes = new Set<string>();
    for (let i = 0; i < 50; i += 1) {
      const r = await store.enroll({ display_name: `p${i}`, identity_verified: false });
      if (!r.ok) throw new Error("enroll failed");
      expect(isCanonicalWaslaCode(r.value.wasla_code)).toBe(true);
      codes.add(r.value.wasla_code);
    }
    expect(codes.size).toBe(50);
  });

  it("skips a taken or erased code and fails closed when it cannot find a free one", async () => {
    const fixed = [new Uint8Array([1, 1, 1, 1, 1]), new Uint8Array([2, 2, 2, 2, 2]), new Uint8Array([3, 3, 3, 3, 3])];
    let i = 0;
    const store = createMemoryTrustStore({ codeBytes: () => fixed[Math.min(i++, 2)]! });
    store.seedTombstone(waslaCodeFromBytes(fixed[1]!));
    const a = await store.enroll({ display_name: "a", identity_verified: false });
    const b = await store.enroll({ display_name: "b", identity_verified: false });
    expect(a.ok && a.value.wasla_code).toBe(waslaCodeFromBytes(fixed[0]!));
    expect(b.ok && b.value.wasla_code).toBe(waslaCodeFromBytes(fixed[2]!));
    const c = await store.enroll({ display_name: "c", identity_verified: false });
    expect(c).toEqual({ ok: false, error: { code: "ENROLLMENT_FAILED" } });
  });
});

describe("enrollment over HTTP", () => {
  let devServer: Server;
  let plainServer: Server;
  let dev = "";
  let plain = "";

  const listen = async (server: Server) => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    return `http://127.0.0.1:${address.port}`;
  };

  beforeAll(async () => {
    const store = createMemoryTrustStore();
    const authenticate = unsafeDevHeaderAuthenticator();
    devServer = createTrustServer({ deps: { store, signer: () => null }, authenticate, devEnrollment: store });
    plainServer = createTrustServer({ deps: { store, signer: () => null }, authenticate });
    dev = await listen(devServer);
    plain = await listen(plainServer);
  });

  afterAll(async () => {
    for (const s of [devServer, plainServer]) await new Promise<void>((r) => s.close(() => r()));
  });

  const post = (base: string, path: string, body: unknown, viewer?: string) =>
    fetch(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(viewer ? { "x-identity-id": viewer } : {}) },
      body: JSON.stringify(body),
    });

  it("does not exist unless dev enrollment is wired", async () => {
    const response = await post(plain, "/v1/dev/enrollments", { display_name: "x" });
    expect(response.status).toBe(401);
    const asCaller = await post(plain, "/v1/dev/enrollments", { display_name: "x" }, "00000000-0000-4000-8000-000000000001");
    expect(asCaller.status).toBe(404);
  });

  it("rejects a malformed body", async () => {
    const response = await post(dev, "/v1/dev/enrollments", { display_name: "x", role: "rider" });
    expect(response.status).toBe(400);
  });

  it("creates two people who can find each other, with a neutral card", async () => {
    const a = await post(dev, "/v1/dev/enrollments", { display_name: "نورة أحمد" });
    const b = await post(dev, "/v1/dev/enrollments", { display_name: "سالم علي", identity_verified: true });
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    const alice = (await a.json()) as { identity_id: string; wasla_code: string };
    const bob = (await b.json()) as { identity_id: string; wasla_code: string };
    expect(Object.keys(alice).sort()).toEqual(["identity_id", "wasla_code"]);

    const card = await post(dev, "/v1/network/people", { wasla_code: bob.wasla_code }, alice.identity_id);
    expect(card.status).toBe(200);
    const text = await card.text();
    expect(text).not.toMatch(MOVE_VOCABULARY);
    expect(JSON.parse(text)).toMatchObject({
      found: true,
      self: false,
      wasla_code: bob.wasla_code,
      first_name: "سالم",
      relationship: { level: "NONE", writable: true, visibility: "card", can_endorse: false },
      trust: { identity: { verified: true }, endorsement: { opt_in_endorsed_by_viewer: false } },
    });

    const saved = await post(dev, "/v1/network/commands", { command: "relationship.set", wasla_code: bob.wasla_code, state: "saved" }, alice.identity_id);
    expect(await saved.json()).toEqual({ ok: true, level: "SAVED_CONTACT" });
    const circle = await post(dev, "/v1/network/commands", { command: "circle.create", name: "أسرة" }, alice.identity_id);
    const { circle_id } = (await circle.json()) as { circle_id: string };
    await post(dev, "/v1/network/commands", { command: "circle.invite", circle_id, wasla_code: bob.wasla_code }, alice.identity_id);

    const overview = await fetch(`${dev}/v1/network/overview`, { headers: { "x-identity-id": alice.identity_id } });
    expect(await overview.text()).not.toMatch(MOVE_VOCABULARY);
    const detail = await fetch(`${dev}/v1/network/circles/${circle_id}`, { headers: { "x-identity-id": alice.identity_id } });
    expect(detail.status).toBe(200);
    expect(await detail.text()).not.toMatch(MOVE_VOCABULARY);
  });
});
