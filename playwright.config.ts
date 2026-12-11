/**
 * الغرض: متصفّحٌ حقيقيٌّ (Chromium) ضدَّ خادمِ الثقةِ في وضعِ التطوير — يقيسُ بنودَ Issue #36
 *   القابلةَ للأتمتة: الشبكةُ البطيئة (2)، الانقطاعُ والاستعادة (3)، التباينُ وإمكانيةُ الوصول (5).
 *   البندانِ 1 (هاتفٌ حقيقيّ) و4 (VoiceOver/TalkBack) ميدانيّانِ ولا يُدَّعى قياسُهما هنا.
 * ينتمي إلى: tests/browser
 */
import { defineConfig, devices } from "@playwright/test";

const port = Number(process.env.TRUST_BROWSER_PORT ?? 8097);

export default defineConfig({
  testDir: "tests/browser",
  testMatch: "**/*.spec.ts",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  use: { baseURL: `http://127.0.0.1:${port}`, ...devices["Pixel 7"] },
  webServer: {
    command: "node dist/http/main.js",
    url: `http://127.0.0.1:${port}/`,
    reuseExistingServer: false,
    timeout: 30_000,
    env: { TRUST_DEV_AUTH: "1", PORT: String(port), HOST: "127.0.0.1", WASLA_QR_SECRET: "browser-test-secret-not-production" },
  },
});
