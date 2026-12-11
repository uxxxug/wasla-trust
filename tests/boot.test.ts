/**
 * الإقلاعُ والمصادقة (TR-2، `docs/SECURITY.md` S-1): لا خادمَ بلا إعلانِ وضعِ التطويرِ صراحةً،
 * والرأسُ التطويريُّ لا يقبلُ إلّا UUID.
 */
import { describe, expect, it } from "vitest";
import type { IncomingMessage } from "node:http";
import { bootFromEnv } from "../src/http/boot.js";
import { DevAuthRefused, devModeEnabled, unsafeDevHeaderAuthenticator } from "../src/http/auth.js";

const req = (headers: Record<string, string>) => ({ headers }) as unknown as IncomingMessage;

describe("boot", () => {
  it.each([{}, { TRUST_DEV_AUTH: "" }, { TRUST_DEV_AUTH: "0" }, { TRUST_DEV_AUTH: "true" }, { TRUST_DEV_AUTH: "yes" }])(
    "refuses to start without TRUST_DEV_AUTH=1 (%o)",
    (env) => {
      expect(() => bootFromEnv(env)).toThrow(DevAuthRefused);
      expect(devModeEnabled(env)).toBe(false);
    },
  );

  it("starts in dev mode and says loudly that it is unsafe", () => {
    const { server, banner } = bootFromEnv({ TRUST_DEV_AUTH: "1" });
    expect(server.listening).toBe(false);
    expect(banner).toMatch(/DEV MODE/);
    expect(banner).toMatch(/UNSAFE/);
    expect(banner).toMatch(/qr off/);
    expect(banner).toMatch(/memory store/);
  });

  it("TR-7: mounts the Core event receiver only with a signing secret, and refuses a short one", async () => {
    expect(bootFromEnv({ TRUST_DEV_AUTH: "1" }).banner).toMatch(/core events off/);
    expect(() => bootFromEnv({ TRUST_DEV_AUTH: "1", CORE_EVENT_SIGNING_SECRET: "short" })).toThrow(DevAuthRefused);
    expect(() =>
      bootFromEnv({ TRUST_DEV_AUTH: "1", CORE_EVENT_SIGNING_SECRET: "k".repeat(32), CORE_EVENT_SIGNING_SECRET_PREVIOUS: "old" }),
    ).toThrow(DevAuthRefused);
    const off = bootFromEnv({ TRUST_DEV_AUTH: "1" }).server;
    const on = bootFromEnv({ TRUST_DEV_AUTH: "1", CORE_EVENT_SIGNING_SECRET: "k".repeat(32) });
    expect(on.banner).toMatch(/core events on/);
    const status = async (server: import("node:http").Server) => {
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      const { port } = server.address() as import("node:net").AddressInfo;
      const res = await fetch(`http://127.0.0.1:${port}/v1/events/core`, { method: "POST", body: "{}" });
      await new Promise((r) => server.close(r));
      return { status: res.status, body: await res.json() };
    };
    // Mounted: an unsigned body is refused by the signature check.
    expect(await status(on.server)).toEqual({ status: 401, body: { code: "invalid_signature" } });
    // Not mounted: the path is unknown and falls to authentication like any other.
    expect(await status(off)).toEqual({ status: 401, body: { code: "unauthenticated" } });
  });

  it("uses the PostgreSQL store when DATABASE_URL is set", async () => {
    const { server, banner } = bootFromEnv({ TRUST_DEV_AUTH: "1", DATABASE_URL: "postgresql://nobody@127.0.0.1:1/none" });
    expect(banner).toMatch(/postgres store/);
    server.emit("close");
  });
});

describe("dev header authenticator", () => {
  const auth = unsafeDevHeaderAuthenticator();
  it("accepts a UUID and normalises its case", () => {
    expect(auth(req({ "x-identity-id": "00000000-0000-4000-8000-00000000000A" }))).toBe(
      "00000000-0000-4000-8000-00000000000a",
    );
  });
  it.each(["", "alice", "00000000-0000-4000-8000-00000000000", "' or 1=1 --"])("rejects %j", (value) => {
    expect(auth(req({ "x-identity-id": value }))).toBeNull();
  });
  it("rejects a missing header", () => {
    expect(auth(req({}))).toBeNull();
  });
});
