/**
 * الغرض: متصفّحٌ حقيقيٌّ (Chromium) ضدَّ خادمِ الثقة — يقيسُ بنودَ Issue #36
 *   القابلةَ للأتمتة: الشبكةُ البطيئة (2)، الانقطاعُ والاستعادة (3)، التباينُ وإمكانيةُ الوصول (5).
 *   البندانِ 1 (هاتفٌ حقيقيّ) و4 (VoiceOver/TalkBack) ميدانيّانِ ولا يُدَّعى قياسُهما هنا.
 *   خادمان: وضعُ التطويرِ لصفحةِ التطوير (`dev`)، ووضعُ `TRUST_AUTH_MODE=native` لصفحةِ الحساب (`native`، F-T02).
 * ينتمي إلى: tests/browser
 */
import { defineConfig, devices } from "@playwright/test";

const port = Number(process.env.TRUST_BROWSER_PORT ?? 8097);
const nativePort = Number(process.env.TRUST_BROWSER_NATIVE_PORT ?? port + 1);
const qr = { WASLA_QR_SECRET: "browser-test-secret-not-production" };

export default defineConfig({
  testDir: "tests/browser",
  testMatch: "**/*.spec.ts",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  use: { ...devices["Pixel 7"] },
  projects: [
    { name: "dev", testIgnore: "**/account.spec.ts", use: { baseURL: `http://127.0.0.1:${port}` } },
    { name: "native", testMatch: "**/account.spec.ts", use: { baseURL: `http://127.0.0.1:${nativePort}` } },
  ],
  webServer: [
    {
      command: "node dist/http/main.js",
      url: `http://127.0.0.1:${port}/`,
      reuseExistingServer: false,
      timeout: 30_000,
      env: { TRUST_DEV_AUTH: "1", PORT: String(port), HOST: "127.0.0.1", ...qr },
    },
    {
      command: "node dist/http/main.js",
      url: `http://127.0.0.1:${nativePort}/`,
      reuseExistingServer: false,
      timeout: 30_000,
      env: { TRUST_AUTH_MODE: "native", PORT: String(nativePort), HOST: "127.0.0.1", ...qr },
    },
  ],
});
