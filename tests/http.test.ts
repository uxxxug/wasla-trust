/**
 * الواجهةُ عبرَ HTTP — الشكلُ والحالاتُ، لا القواعد (القواعدُ حُكِمت في مكانِها).
 *
 * أهمُّ ما يُقاسُ هنا: أنَّ `{found:false}` يخرجُ كما هو (200) ولا يتحوّلُ إلى 404 يفرّقُ
 * بين «رمزٍ لا صاحبَ له» و«شخصٍ حجبك».
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import { createTrustServer } from "../src/http/app.js";
import { unsafeDevHeaderAuthenticator } from "../src/http/auth.js";
import { person, world } from "./helpers.js";

let server: Server;
let base = "";
let viewer = "";
let target = "";

beforeAll(async () => {
  const me = person({ full_name: "نورة" });
  const other = person({ full_name: "سالم" });
  const w = world(me, other);
  viewer = me.identity_id;
  target = other.wasla_code;
  server = createTrustServer({
    deps: { store: w.store, signer: () => null },
    authenticate: unsafeDevHeaderAuthenticator(),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  base = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
});

function call(path: string, init: RequestInit & { viewer?: string | null } = {}): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (init.viewer !== null) headers["x-identity-id"] = init.viewer ?? viewer;
  return fetch(`${base}${path}`, { ...init, headers: { ...headers, ...(init.headers ?? {}) } });
}

describe("trust http", () => {
  it("answers health without a caller", async () => {
    const response = await fetch(`${base}/health`);
    expect(response.status).toBe(200);
  });

  it("refuses a caller with no identity", async () => {
    const response = await call("/v1/network/overview", { viewer: null });
    expect(response.status).toBe(401);
  });

  it("returns the card for a code the caller can see", async () => {
    const response = await call("/v1/network/people", {
      method: "POST",
      body: JSON.stringify({ wasla_code: target }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { found: boolean; first_name?: string };
    expect(body.found).toBe(true);
    expect(body.first_name).toBe("سالم");
  });

  it("returns found:false with 200 for a code nobody holds", async () => {
    const response = await call("/v1/network/people", {
      method: "POST",
      body: JSON.stringify({ wasla_code: "WSL-0000-0000-0" }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ found: false });
  });

  it("refuses a body with two identifiers", async () => {
    const response = await call("/v1/network/people", {
      method: "POST",
      body: JSON.stringify({ wasla_code: target, qr_token: "WQ1.x.1.y" }),
    });
    expect(response.status).toBe(400);
  });

  it("runs a command and reports the resulting level", async () => {
    const response = await call("/v1/network/commands", {
      method: "POST",
      body: JSON.stringify({ command: "relationship.set", wasla_code: target, state: "saved" }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, level: "SAVED_CONTACT" });
  });

  it("refuses an unknown command as a shape error", async () => {
    const response = await call("/v1/network/commands", {
      method: "POST",
      body: JSON.stringify({ command: "circle.rename", name: "x" }),
    });
    expect(response.status).toBe(400);
  });
});
