/**
 * الغرض: F-T02 — صفحةُ الحسابِ الأصيل (`TRUST_AUTH_MODE=native`). تُخدَمُ من أسماءٍ ثابتةٍ فقط وبالسياسةِ
 *   المقفلةِ نفسِها، ولا تحملُ شيئاً من صفحةِ التطوير: لا `x-identity-id` ولا تسجيلَ تطويريّاً، والرمزُ في
 *   الذاكرةِ وحدَها (لا تخزينَ في المتصفّح). وضعُ التطويرِ لا يخدمُها، ووضعُ Core لا يخدمُ أيَّ صفحة.
 * الحالة: منفَّذ. سلوكُ الصفحةِ في متصفّحٍ حقيقيٍّ في tests/browser/account.spec.ts.
 * ينتمي إلى: tests
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { bootFromEnv } from "../src/http/boot.js";

const servers: Server[] = [];

async function boot(env: Record<string, string>): Promise<{ base: string; banner: string }> {
  const { server, banner } = bootFromEnv(env);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  servers.push(server);
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, banner };
}

let native = { base: "", banner: "" };
let dev = { base: "", banner: "" };
beforeAll(async () => {
  native = await boot({ TRUST_AUTH_MODE: "native" });
  dev = await boot({ TRUST_DEV_AUTH: "1" });
});
afterAll(async () => {
  await Promise.all(servers.map((s) => new Promise((done) => s.close(done))));
});

const accountSource = () => readFile(resolve("web/account/account.js"), "utf8");

describe("native account page (F-T02)", () => {
  it("is served on / in native mode, with the locked-down policy, and the banner says so", async () => {
    expect(native.banner).toMatch(/account page on \//);
    const response = await fetch(`${native.base}/`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    const csp = response.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain("unsafe-inline");
    const html = await response.text();
    expect(html).toContain('lang="ar"');
    expect(html).toContain('dir="rtl"');
    expect(html).toContain('src="/account.js"');
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/i);
    // لا شيءَ من صفحةِ التطوير.
    expect(html).not.toContain("وضع التطوير فقط");
    expect(html).not.toContain("/app.js");
    expect(html).not.toMatch(/identity/i);
  });

  it("serves its script and the shared stylesheet, and nothing of the dev page", async () => {
    const script = await fetch(`${native.base}/account.js`);
    expect(script.status).toBe(200);
    expect(script.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(await script.text()).toBe(await accountSource());
    const css = await fetch(`${native.base}/app.css`);
    expect(css.status).toBe(200);
    expect(css.headers.get("content-type")).toBe("text/css; charset=utf-8");
    // سكربتُ التطويرِ ليس من هذه الصفحة: لا يُخدَم، ويسقطُ إلى الموجّهِ المصادَقِ فيُرفَض.
    expect((await fetch(`${native.base}/app.js`)).status).toBe(401);
    for (const path of ["/account/index.html", "/account/account.js", "/../package.json", "/index.html"]) {
      expect((await fetch(`${native.base}${path}`)).status).not.toBe(200);
    }
  });

  it("is not served in dev mode: dev keeps its own page", async () => {
    expect((await fetch(`${dev.base}/account.js`)).status).not.toBe(200);
    const html = await (await fetch(`${dev.base}/`)).text();
    expect(html).toContain("وضع التطوير فقط");
  });

  it("authenticates by Bearer only and keeps the token out of browser storage", async () => {
    // الشيفرةُ وحدَها، بلا التعليقاتِ التي تشرحُ ما تتجنّبُه.
    const source = (await accountSource()).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    expect(source).toContain("authorization = `Bearer ${state.token}`");
    expect(source).not.toMatch(/x-identity-id/i);
    expect(source).not.toMatch(/localStorage|sessionStorage|indexedDB|document\.cookie/);
    expect(source).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/);
    expect(source).not.toMatch(/\/v1\/dev\//);
    expect(source).not.toMatch(/\b(prompt|alert|confirm)\(/);
  });

  it("translates every account error code into Arabic", async () => {
    const source = await accountSource();
    const contract = await readFile(resolve("src/trust/accounts.ts"), "utf8");
    const union = /export type AccountErrorCode =([\s\S]*?);/.exec(contract)?.[1] ?? "";
    const codes = [...union.matchAll(/"([A-Z_]+)"/g)].map((m) => m[1]!);
    expect(codes.length).toBeGreaterThan(5);
    for (const code of codes) expect(source, code).toMatch(new RegExp(`\\b${code}:`));
  });
});
