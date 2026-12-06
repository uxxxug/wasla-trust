/**
 * الغرض: صفحةُ التطويرِ الدنيا (TR-4، مقياسُ القبولِ الثاني) — تُخدَمُ من ثلاثةِ أسماءٍ ثابتةٍ فقط،
 *   برؤوسٍ تمنعُ التنفيذَ الخارجيَّ والتضمين، وبلا أيِّ ملفٍّ من خارجِ مجلّدِ الواجهة.
 * الحالة: منفَّذ. الصفحةُ نفسُها لا تُنفَّذُ في الاختبار (لا DOM): يُتحقَّقُ من الخدمةِ والرؤوسِ
 *   والمحتوى، ومن أنّ السكربتَ ملفٌّ خارجيٌّ لا كتلةٌ مضمَّنةٌ تكسرُ CSP.
 * ينتمي إلى: tests
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolve } from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createTrustServer, type TrustAppOptions } from "../src/http/app.js";
import { unsafeDevHeaderAuthenticator } from "../src/http/auth.js";
import { person, world } from "./helpers.js";

const servers: Server[] = [];

async function start(options: Partial<TrustAppOptions> = {}): Promise<{ base: string; identity: string }> {
  const member = person();
  const w = world(member);
  const server = createTrustServer({
    deps: { store: w.store, signer: () => null },
    authenticate: unsafeDevHeaderAuthenticator(),
    ...options,
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  servers.push(server);
  const { port } = server.address() as AddressInfo;
  return { base: `http://127.0.0.1:${port}`, identity: member.identity_id };
}

let withPage = { base: "", identity: "" };
let withoutPage = "";
beforeAll(async () => {
  withPage = await start({ web: { dir: resolve("web") } });
  withoutPage = (await start()).base;
});
afterAll(async () => {
  await Promise.all(servers.map((s) => new Promise((done) => s.close(done))));
});

describe("development page", () => {
  it("serves the page without authentication, with a locked-down policy", async () => {
    const response = await fetch(`${withPage.base}/`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    const csp = response.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain("unsafe-inline");
    const html = await response.text();
    expect(html).toContain('dir="rtl"');
    expect(html).toContain("وضع التطوير فقط");
    expect(html).toContain("ليست توثيقاً من وصلة ولا ضماناً");
    // لا كتلةَ سكربتٍ مضمَّنة: كلُّ تنفيذٍ من ملفٍّ يخدمُه الخادم.
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/i);
  });

  it("serves the stylesheet and the script with their own types", async () => {
    const css = await fetch(`${withPage.base}/app.css`);
    expect(css.status).toBe(200);
    expect(css.headers.get("content-type")).toBe("text/css; charset=utf-8");
    const js = await fetch(`${withPage.base}/app.js`);
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(await js.text()).toContain("/v1/network/commands");
  });

  it("refuses any other path, including attempts to climb out of the folder", async () => {
    for (const path of ["/package.json", "/../package.json", "/web/index.html", "/index.html", "/app.js.map"]) {
      const response = await fetch(`${withPage.base}${path}`, {
        headers: { "x-identity-id": withPage.identity },
      });
      expect(response.status).toBe(404);
    }
  });

  it("is absent when the server was not given a page: the path falls through to the API, and stays closed", async () => {
    expect((await fetch(`${withoutPage}/`)).status).toBe(401);
    expect(
      (await fetch(`${withoutPage}/`, { headers: { "x-identity-id": withPage.identity } })).status,
    ).toBe(404);
  });
});
