/** `GET /v1/me/card` و`GET /v1/me/card/qr.svg` عبرَ HTTP — الأشكالُ والحالاتُ والرؤوس. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import { createTrustServer } from "../src/http/app.js";
import { unsafeDevHeaderAuthenticator } from "../src/http/auth.js";
import { createHmacQrSigner } from "../src/trust/qr.js";
import { person, world } from "./helpers.js";

const signer = createHmacQrSigner("q".repeat(32));
const me = person({ full_name: "نورة" });
const other = person({ full_name: "سالم" });
const servers: Server[] = [];

async function start(withSigner: boolean): Promise<string> {
  const w = world(me, other);
  const server = createTrustServer({
    deps: { store: w.store, signer: () => (withSigner ? signer : null) },
    authenticate: unsafeDevHeaderAuthenticator(),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return `http://127.0.0.1:${address.port}`;
}

let on = "";
let off = "";
beforeAll(async () => {
  on = await start(true);
  off = await start(false);
});
afterAll(async () => {
  await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
});

const as = (id: string | null) => (id === null ? {} : { headers: { "x-identity-id": id } });

describe("my card over http", () => {
  it("needs a caller", async () => {
    expect((await fetch(`${on}/v1/me/card`)).status).toBe(401);
    expect((await fetch(`${on}/v1/me/card/qr.svg`)).status).toBe(401);
  });

  it("returns the card with a token that verifies", async () => {
    const response = await fetch(`${on}/v1/me/card`, as(me.identity_id));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const card = (await response.json()) as { wasla_code: string; qr: { token: string; version: number } };
    expect(card.wasla_code).toBe(me.wasla_code);
    expect(signer.verifySignature(card.qr.token)).toEqual({ waslaCode: me.wasla_code, version: 1 });
  });

  it("serves the QR as an inert SVG", async () => {
    const response = await fetch(`${on}/v1/me/card/qr.svg`, as(me.identity_id));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/svg+xml; charset=utf-8");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("content-security-policy")).toBe("default-src 'none'");
    const svg = await response.text();
    expect(svg.startsWith("<svg")).toBe(true);
    expect(svg).not.toMatch(/<script/i);
  });

  it("rotates through the command endpoint and the next card carries version 2", async () => {
    const rotate = await fetch(`${on}/v1/network/commands`, {
      method: "POST",
      headers: { "x-identity-id": me.identity_id, "content-type": "application/json" },
      body: JSON.stringify({ command: "card.rotate_qr" }),
    });
    expect(rotate.status).toBe(200);
    expect(await rotate.json()).toEqual({ ok: true });
    const card = (await (await fetch(`${on}/v1/me/card`, as(me.identity_id))).json()) as { qr: { version: number } };
    expect(card.qr.version).toBe(2);
  });

  it("rejects extra keys on the rotate command", async () => {
    const response = await fetch(`${on}/v1/network/commands`, {
      method: "POST",
      headers: { "x-identity-id": me.identity_id, "content-type": "application/json" },
      body: JSON.stringify({ command: "card.rotate_qr", version: 9 }),
    });
    expect(response.status).toBe(400);
  });

  it("without a signing secret: card has qr null and the SVG is 503", async () => {
    const card = (await (await fetch(`${off}/v1/me/card`, as(me.identity_id))).json()) as { qr: unknown };
    expect(card.qr).toBeNull();
    const svg = await fetch(`${off}/v1/me/card/qr.svg`, as(me.identity_id));
    expect(svg.status).toBe(503);
    expect(await svg.json()).toEqual({ code: "WASLA_QR_UNAVAILABLE" });
  });

  it("an unknown caller gets 409 ACTOR_UNAVAILABLE", async () => {
    const response = await fetch(`${on}/v1/me/card`, as("00000000-0000-4000-8000-fffffffffff0"));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ code: "ACTOR_UNAVAILABLE" });
  });
});
