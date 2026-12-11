/**
 * الغرض: بنودُ Issue #36 القابلةُ للأتمتةِ في متصفّحٍ حقيقيّ — لا محاكاةَ DOM.
 *   (2) Slow 4G و3G: زمنُ أوّلِ رسمٍ مقيسٌ ومسجَّلٌ، و«جارٍ التحديث…» لا يبقى معلّقاً.
 *   (3) انقطاعٌ ثمّ عودة: «أعِدِ المحاولة» يظهرُ مرّةً واحدةً مهما تكرّرَ الفشل، ويعملُ بعدَ العودة.
 *   (5) axe-core (WCAG 2 AA) بلا مخالفةٍ واحدة — منها التباين ≥ 4.5:1 — في الوضعينِ الفاتحِ والداكن.
 * الحدودُ حدودُ MOVE Pro المعلنةُ قبلَ هذا الاختبار (انظر PROFILES) لا أرقامٌ وُضِعَت بعدَ القياس. القياساتُ تُكتَبُ إلى `test-results/issue-36-network.json` وتُرفَعُ أثراً في CI.
 * ينتمي إلى: tests/browser
 */
import { expect, test, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { mkdirSync, writeFileSync } from "node:fs";

/**
 * ملفّا الشبكةِ بتعريفِ Chromium DevTools نفسِه (`Slow4GConditions` و`Slow3GConditions` في NetworkManager.ts)
 * مع إبطاءِ المعالجِ ×4 (Lighthouse mobile) — التعريفُ نفسُه في MOVE Pro (`scripts/lib/rider-surface-budget.ts`
 * و`scripts/lib/first-paint-budget.ts`). الحدودُ حدودُ القسمِ 9.9 هناك: على Slow 4G حاجزٌ (FCP ≤ 1800 ·
 * LCP ≤ 2500)، وعلى 3G **قياسٌ وتسجيلٌ وشرطُ حياةٍ** لا حاجزُ زمن — زمنُ ذهابٍ وإيابٍ واحدٌ هناك 2000 ms،
 * فحاجزُ 1800 ms مستحيلٌ بالتعريف، ومعيارُ Issue #36 للبندِ (2) هو «مقيسٌ ومسجَّلٌ ولا "جارٍ…" معلّق».
 */
const PROFILES = {
  "slow-4g": { latency: 150 * 3.75, download: ((1.6 * 1000 * 1000) / 8) * 0.9, upload: ((750 * 1000) / 8) * 0.9, cpu: 4, budget: { fcpMs: 1800, lcpMs: 2500 } },
  "slow-3g": { latency: 400 * 5, download: ((500 * 1000) / 8) * 0.8, upload: ((500 * 1000) / 8) * 0.8, cpu: 4, budget: null },
} as const;

const measured: Record<string, unknown> = {};

async function enroll(page: Page, name: string): Promise<void> {
  await page.fill("#enroll-name", name);
  await page.click('#enroll-form button[type="submit"]');
  await expect(page.locator("#log")).toContainText("سُجِّلتَ");
  await expect(page.locator("#busy")).toHaveText("");
}

test.describe("Issue #36 — (2) شبكةٌ بطيئة", () => {
  for (const [name, p] of Object.entries(PROFILES)) {
    test(`${name}: أوّلُ رسمٍ مقيسٌ${p.budget ? ` ضمنَ FCP ≤ ${p.budget.fcpMs} · LCP ≤ ${p.budget.lcpMs}` : ""} ولا «جارٍ…» معلّق`, async ({ page, context }) => {
      // هويّةٌ مسجّلةٌ أوّلاً بلا تقييدٍ كي يُقاسَ التحميلُ الكاملُ بالبطاقةِ والدوائر.
      await page.goto("/");
      await enroll(page, `شبكة ${name}`);
      const identity = await page.inputValue("#identity");
      expect(identity).toMatch(/^[0-9a-f-]{36}$/);

      const cdp = await context.newCDPSession(page);
      await cdp.send("Network.enable");
      await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
      await cdp.send("Network.emulateNetworkConditions", {
        offline: false,
        latency: p.latency,
        downloadThroughput: p.download,
        uploadThroughput: p.upload,
      });
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: p.cpu });
      await page.addInitScript(() => {
        (window as unknown as { __lcp: number }).__lcp = 0;
        new PerformanceObserver((list) => {
          for (const e of list.getEntries()) (window as unknown as { __lcp: number }).__lcp = Math.round(e.startTime);
        }).observe({ type: "largest-contentful-paint", buffered: true });
      });
      await page.goto("/", { waitUntil: "load" });
      const paint = await page.evaluate(() => {
        const entries = performance.getEntriesByType("paint");
        const fcp = entries.find((e) => e.name === "first-contentful-paint");
        const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
        const lcp = (window as unknown as { __lcp: number }).__lcp;
        return { fcp: fcp ? Math.round(fcp.startTime) : null, lcp: lcp > 0 ? lcp : null, load: nav ? Math.round(nav.loadEventEnd) : null };
      });
      // «جارٍ التحديث…» يُطفَأُ بعدَ اكتمالِ الطلبات (البطاقةُ والنظرةُ العامّة) على الشبكةِ نفسِها.
      const started = Date.now();
      await expect(page.locator("#busy")).toHaveText("", { timeout: 30_000 });
      await expect(page.locator("#my-card")).not.toContainText("لم تُعرَضْ بعد", { timeout: 30_000 });
      const settledMs = paint.load === null ? null : paint.load + (Date.now() - started);
      measured[name] = { ...paint, settledMs, budget: p.budget, network: { latencyMs: p.latency, downBps: p.download, upBps: p.upload, cpuSlowdown: p.cpu } };
      expect(paint.fcp, "first-contentful-paint مقيس").not.toBeNull();
      if (p.budget) {
        expect(paint.fcp as number).toBeLessThanOrEqual(p.budget.fcpMs);
        expect(paint.lcp, "largest-contentful-paint مقيس").not.toBeNull();
        expect(paint.lcp as number).toBeLessThanOrEqual(p.budget.lcpMs);
      }
    });
  }

  test.afterAll(() => {
    mkdirSync("test-results", { recursive: true });
    writeFileSync(
      "test-results/issue-36-network.json",
      `${JSON.stringify({ measured_at: new Date().toISOString(), browser: "chromium", device: "Pixel 7", profiles: measured }, null, 2)}\n`,
    );
  });
});

test.describe("Issue #36 — (3) انقطاعٌ ثمّ استعادة", () => {
  test("«أعِدِ المحاولة» مرّةً واحدةً ويعملُ بعدَ العودة", async ({ page, context }) => {
    await page.goto("/");
    await enroll(page, "انقطاع");
    await context.setOffline(true);
    // فشلانِ متتاليانِ: الزرُّ لا يتكرّر.
    for (let i = 0; i < 2; i += 1) {
      await page.click('#identity-form button[type="submit"]');
      await expect(page.locator("#log")).toContainText("تعذّرَ تحديثُ الصفحةِ");
      await expect(page.locator("#busy")).toHaveText("");
    }
    const retry = page.getByRole("button", { name: "أعِدِ المحاولة" });
    await expect(retry).toHaveCount(1);
    await context.setOffline(false);
    await retry.click();
    await expect(page.locator("#busy")).toHaveText("");
    await expect(retry).toHaveCount(0);
    await expect(page.locator("#my-card")).toContainText("WSL-");
  });
});

test.describe("Issue #36 — (5) التباينُ وإمكانيةُ الوصول", () => {
  for (const scheme of ["light", "dark"] as const) {
    test(`axe WCAG 2 AA بلا مخالفة — ${scheme}`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await page.goto("/");
      await enroll(page, `تباين ${scheme}`);
      await page.fill("#circle-name", "العائلة");
      await page.click('#circle-form button[type="submit"]');
      await expect(page.locator("#circles")).toContainText("العائلة");
      const result = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
      const summary = result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`);
      expect(summary).toEqual([]);
      expect(result.passes.some((r) => r.id === "color-contrast")).toBe(true);
    });
  }
});
