/**
 * الغرض: F-T02 — صفحةُ الحسابِ الأصيل في متصفّحٍ حقيقيّ ضدَّ `TRUST_AUTH_MODE=native`: تسجيلٌ ودخولٌ
 *   وخروج، البطاقةُ ورمزُ QR بـ`Bearer`، الجلساتُ وإنهاءُ الأخرى، والرمزُ لا يُخزَّنُ في المتصفّح، وaxe
 *   (WCAG 2 AA) بلا مخالفةٍ في الوضعينِ الفاتحِ والداكن.
 * ينتمي إلى: tests/browser
 */
import { expect, test, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

const PASSWORD = "browser-account-password-1";
let counter = 0;
const freshEmail = () => `account-${Date.now()}-${++counter}@example.test`;

async function register(page: Page, email: string, name = "سارة"): Promise<void> {
  await page.goto("/");
  await expect(page.locator("#signed-in")).toBeHidden();
  await page.fill("#register-email", email);
  await page.fill("#register-password", PASSWORD);
  await page.fill("#register-name", name);
  await page.click('#register-form button[type="submit"]');
  await expect(page.locator("#log")).toHaveText("أُنشئَ حسابُك ودخلت.");
  await expect(page.locator("#signed-in")).toBeVisible();
}

async function login(page: Page, email: string, password = PASSWORD): Promise<void> {
  await page.goto("/");
  await page.fill("#login-email", email);
  await page.fill("#login-password", password);
  await page.click('#login-form button[type="submit"]');
}

async function axe(page: Page): Promise<void> {
  const result = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  expect(result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
}

test("register shows my card, its QR, and this session; nothing lands in browser storage", async ({ page }) => {
  const email = freshEmail();
  await register(page, email);
  await expect(page.locator("#me")).toContainText(email);
  await expect(page.locator("#my-card .code")).toHaveText(/^WSL-/);
  await expect(page.locator("#my-card")).toContainText("سارة");
  const qr = page.locator("#my-card img.qr");
  await expect(qr).toBeVisible();
  expect(await qr.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);
  await expect(page.locator("#sessions li")).toHaveCount(1);
  await expect(page.locator("#sessions li")).toContainText("هذه الجلسة");
  // كلمةُ المرورِ لا تبقى في الحقل، والرمزُ لا يُخزَّن.
  await expect(page.locator("#register-password")).toHaveValue("");
  const stored = await page.evaluate(() => ({ local: localStorage.length, session: sessionStorage.length, cookie: document.cookie }));
  expect(stored).toEqual({ local: 0, session: 0, cookie: "" });
  // الرمزُ في الذاكرةِ وحدَها: إعادةُ التحميلِ تُخرِج.
  await page.reload();
  await expect(page.locator("#signed-out")).toBeVisible();
  await expect(page.locator("#signed-in")).toBeHidden();
});

test("wrong password is refused in Arabic; the right one signs in; rotate re-renders the QR", async ({ page }) => {
  const email = freshEmail();
  await register(page, email);
  await login(page, email, "not-the-password-at-all");
  await expect(page.locator("#log")).toHaveText("البريدُ أو كلمةُ المرورِ غيرُ صحيحة.");
  await expect(page.locator("#log")).toHaveClass(/error/);
  await expect(page.locator("#signed-out")).toBeVisible();
  await login(page, email);
  await expect(page.locator("#log")).toHaveText("دخلت.");
  await expect(page.locator("#my-card")).toContainText("إصدار الرمز: 1");
  await page.click("#rotate");
  await expect(page.locator("#my-card")).toContainText("إصدار الرمز: 2");
  await expect(page.locator("#log")).toContainText("دُوِّر الرمز");
});

test("ending the other sessions signs the other tab out; logout ends this one", async ({ browser }) => {
  const email = freshEmail();
  const first = await (await browser.newContext()).newPage();
  const second = await (await browser.newContext()).newPage();
  await register(first, email);
  await login(second, email);
  await expect(second.locator("#sessions li")).toHaveCount(2);
  await second.click("#revoke-others");
  await expect(second.locator("#log")).toContainText("أُنهيَت 1");
  await expect(second.locator("#sessions li")).toHaveCount(1);
  // الجلسةُ الأولى انتهت على الخادم: أوّلُ طلبٍ منها يُعيدُها إلى شاشةِ الدخول.
  await first.click("#rotate");
  await expect(first.locator("#log")).toHaveText("انتهت الجلسة؛ ادخلْ من جديد.");
  await expect(first.locator("#signed-out")).toBeVisible();
  await second.click("#logout");
  await expect(second.locator("#log")).toHaveText("خرجت.");
  await expect(second.locator("#signed-out")).toBeVisible();
  // الخروجُ أنهى الجلسةَ على الخادمِ لا في الصفحةِ وحدَها.
  await login(second, email);
  await expect(second.locator("#sessions li")).toHaveCount(1);
});

test("recovery answers the same way whether or not the account exists", async ({ page }) => {
  const known = freshEmail();
  await register(page, known);
  await page.click("#logout");
  for (const email of [known, freshEmail()]) {
    await page.fill("#recover-email", email);
    await page.click('#recover-form button[type="submit"]');
    await expect(page.locator("#log")).toHaveText("إن كانَ لهذا البريدِ حساب، فسيصلُه رابطُ الاستعادة.");
  }
});

for (const scheme of ["light", "dark"] as const) {
  test(`axe WCAG 2 AA, ${scheme}: signed out and signed in`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto("/");
    await axe(page);
    await register(page, freshEmail());
    await expect(page.locator("#my-card img.qr")).toBeVisible();
    await axe(page);
  });
}
