import { expect, test } from "@playwright/test";
import type { Page, TestInfo } from "@playwright/test";

/** The fixture data's readings were observed at this time; the page's clock stands 4 s later. */
const NOW = 1_796_385_604_000;
const VAULT_0 = "B2wZWpHvpAuEioYqaYx1LKEnpipNKxuUzZdSrH7vHfFL";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const WATCH_KEY = "opensquadron.watch.v1";

/** A changed value's tint reaches 2 px past the text on each side (a kit rule); the text itself is never cut. */
const OVERHANG = 2;

const phone = (info: TestInfo) => info.project.name === "phone";

async function open(page: Page, scenario = "default", query = ""): Promise<void> {
  await page.clock.setFixedTime(NOW);
  await page.goto(`/src/features/assets/e2e/harness.html?case=${scenario}${query ? `&${query}` : ""}`);
}

async function rows(page: Page) {
  await expect(page.locator('[data-testid^="s06-row-"]:not([data-testid$="-amount"]):not([data-testid$="-price"]):not([data-testid$="-value"])').first()).toBeVisible();
}

const box = async (page: Page, id: string) => {
  const b = await page.getByTestId(id).boundingBox();
  if (!b) throw new Error(`${id} has no box`);
  return b;
};

test("default: the vault, its holdings sorted by value, each price with source and age", async ({ page }, info) => {
  await open(page);
  await rows(page);
  const vh = page.viewportSize()!.height;

  await expect(page.getByTestId("s06")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Assets", level: 1 })).toBeVisible();
  await expect(page.getByTestId("s06-vault-select-0")).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("s06-vault-select")).toContainText("All vaults");

  const usdc = `s06-row-${USDC}`;
  await expect(page.getByTestId(`${usdc}-amount`)).toHaveText("12,230.00 USDC");
  await expect(page.getByTestId(`${usdc}-value`)).toHaveText("$12,230.00");
  await expect(page.getByTestId(`${usdc}-price`)).toContainText("$1.00");
  await expect(page.getByTestId(`${usdc}-price`)).toContainText("Pyth 4 s");
  await expect(page.getByTestId("s06-row-SOL-amount")).toHaveText("7.0000 SOL");
  await expect(page.getByTestId("s06-row-SOL-price")).toContainText("$138.20");
  await expect(page.getByTestId("s06-in-vaults-total")).toContainText("$13,197.40");
  // Venue equity is its own group.
  await expect(page.getByTestId("s06-venue-jupiter")).toContainText("Jupiter Perps");
  await expect(page.getByTestId("s06-venue-jupiter")).toContainText("$385.05");
  await expect(page.getByTestId("s06-venue-jupiter")).toContainText("+$15.05");

  // Sorted by value: USDC above SOL.
  expect((await box(page, usdc)).y).toBeLessThan((await box(page, "s06-row-SOL")).y);

  // P04: vault total and context lead above the grouped holdings surface.
  await expect(page.getByTestId("s06-vault-context")).toContainText("In Operations");
  await expect(page.getByTestId("s06-vault-total")).toHaveAttribute("aria-label", "$13,197.40");

  // Numeric targets (updated for Onyx layout.topBar 72 px, type.pageTitle 32 px and P04 vault total hero).
  const select = await box(page, "s06-vault-select");
  const first = await box(page, usdc);
  expect(select.y / vh).toBeLessThanOrEqual((phone(info) ? 0.19 : 0.22) + 0.01);
  expect(first.y / vh).toBeLessThanOrEqual((phone(info) ? 0.56 : 0.7) + 0.01);
  expect(first.height).toBeGreaterThanOrEqual(phone(info) ? 60 : 52);
  const logo = await page.getByTestId(usdc).locator(".s06-logo").boundingBox();
  expect(logo!.width).toBe(phone(info) ? 28 : 24);
  expect(logo!.height).toBe(phone(info) ? 28 : 24);

  // Amount and value never truncated and on one line.
  for (const id of [`${usdc}-amount`, `${usdc}-value`, "s06-row-SOL-amount", "s06-row-SOL-value"]) {
    const m = await page.getByTestId(id).evaluate((el) => {
      const line = parseFloat(getComputedStyle(el).lineHeight);
      return { overflow: el.scrollWidth - el.clientWidth, height: el.getBoundingClientRect().height, line };
    });
    expect(m.overflow, id).toBeLessThanOrEqual(OVERHANG);
    expect(m.height, id).toBeLessThanOrEqual(m.line + 1);
  }
});

test("desktop columns share their right edges", async ({ page }, info) => {
  test.skip(phone(info), "columns are the desktop layout");
  await open(page);
  await rows(page);
  const right = async (id: string) => {
    const b = await box(page, id);
    return Math.round(b.x + b.width);
  };
  expect(await right(`s06-row-${USDC}-value`)).toBe(await right("s06-row-SOL-value"));
  const num = (id: string) => page.getByTestId(id).locator(".s06-amount__num").boundingBox();
  const a = await num(`s06-row-${USDC}-amount`);
  const b = await num("s06-row-SOL-amount");
  expect(Math.round(a!.x + a!.width)).toBe(Math.round(b!.x + b!.width));
});

test("all vaults merges an asset held in two vaults and lists both venue accounts", async ({ page }) => {
  await open(page);
  await rows(page);
  await page.getByTestId("s06-vault-select-all").click();
  await expect(page).toHaveURL(/vault=all/);
  await expect(page.getByTestId(`s06-row-${USDC}-amount`)).toHaveText("15,230.00 USDC");
  await expect(page.getByTestId("s06-in-vaults-total")).toContainText("$16,197.40");
  await expect(page.getByTestId("s06-venue-jupiter")).toBeVisible();
  await expect(page.getByTestId("s06-venue-percolator")).toContainText("−$0.02");
  await page.getByTestId("s06-vault-select-1").click();
  await expect(page.getByTestId(`s06-row-${USDC}-amount`)).toHaveText("3,000.00 USDC");
  await expect(page.getByTestId("s06-row-SOL")).toHaveCount(0);
});

test("the selector moves with the arrow keys", async ({ page }) => {
  await open(page);
  await rows(page);
  await page.getByTestId("s06-vault-select-0").focus();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByTestId("s06-vault-select-1")).toHaveAttribute("aria-checked", "true");
  await page.keyboard.press("Home");
  await expect(page.getByTestId("s06-vault-select-all")).toHaveAttribute("aria-checked", "true");
});

test("an unpriced token reads No price and a dash", async ({ page }) => {
  await open(page, "unpriced");
  await rows(page);
  const row = "s06-row-9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
  await expect(page.getByTestId(`${row}-price`)).toHaveText("No price");
  await expect(page.getByTestId(`${row}-value`)).toHaveText("—");
  await expect(page.getByTestId(`${row}-amount`)).toHaveText("1.500000 SBR");
  // It sorts last and does not count toward the total.
  expect((await box(page, row)).y).toBeGreaterThan((await box(page, "s06-row-SOL")).y);
  await expect(page.getByTestId("s06-in-vaults-total")).toContainText("$13,197.40");
});

test("an old price says so", async ({ page }) => {
  await open(page, "old");
  await rows(page);
  await expect(page.getByTestId("s06-row-SOL-price")).toContainText("Pyth 2 min old");
  await expect(page.getByTestId(`s06-row-${USDC}-price`)).not.toContainText("old");
});

test("an empty vault says what appears and offers Receive", async ({ page }) => {
  await open(page, "empty");
  await expect(page.getByTestId("s06-empty")).toContainText("This vault is empty");
  await expect(page.getByTestId("s06-empty")).toContainText("Receive assets with the vault address.");
  await expect(page.getByTestId("s06-at-venues")).toHaveCount(0);
  await page.getByTestId("s06-empty-receive").click();
  await expect(page.getByTestId("s06-receive-qr")).toBeVisible();
});

test("loading draws the final layout and keeps each row's height", async ({ page }) => {
  await open(page, "loading");
  const skeleton = page.getByTestId("s06-loading").locator("li").first();
  await expect(skeleton).toBeVisible();
  await expect(page.getByTestId("s06")).toHaveAttribute("aria-busy", "true");
  await expect(page.getByTestId("s06-receive")).toBeDisabled();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  const before = (await skeleton.boundingBox())!.height;
  const selectBefore = (await box(page, "s06-vault-select")).y;
  await page.evaluate(() => window.__readsRelease?.());
  await rows(page);
  const after = (await page.getByTestId(`s06-row-SOL`).boundingBox())!.height;
  expect(Math.abs(after - before)).toBeLessThanOrEqual(1);
  expect(Math.abs((await box(page, "s06-vault-select")).y - selectBefore)).toBeLessThanOrEqual(1);
});

test("an error says what happened next to it and Try again recovers", async ({ page }) => {
  await open(page, "error");
  await expect(page.getByTestId("s06-error")).toContainText("Could not read balances from either endpoint.", { timeout: 15_000 });
  await expect(page.getByTestId("s06-retry")).toHaveText("Try again");
  await page.evaluate(() => window.__readsRecover?.());
  await page.getByTestId("s06-retry").click();
  await rows(page);
  await expect(page.getByTestId("s06-error")).toHaveCount(0);
});

test("receive: the vault's address, its code, copy", async ({ page, context }, info) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await open(page);
  await rows(page);
  await page.getByTestId("s06-receive").click();
  const sheet = page.getByTestId("s06-receive-sheet");
  await expect(sheet).toBeVisible();
  await expect(sheet).toContainText("Operations address");
  await expect(sheet).toContainText("Send only Solana assets to this address.");
  const text = await page.getByTestId("s06-receive-address").innerText();
  expect(text.replace(/\s+/g, "")).toBe(VAULT_0);
  expect(text.split(/\s+/).every((g) => g.length <= 4)).toBe(true);

  const qr = await box(page, "s06-receive-qr");
  const width = page.viewportSize()!.width;
  if (phone(info)) expect(Math.abs(qr.width / width - 0.6)).toBeLessThanOrEqual(0.02);
  else expect(qr.width).toBe(200);
  expect(Math.abs(qr.width - qr.height)).toBeLessThanOrEqual(1);

  await page.getByTestId("s06-receive-copy").click();
  await expect(page.getByTestId("s06-receive-copy")).toHaveText("Copied");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(VAULT_0);

  // Another vault, another address.
  await page.getByTestId("s06-receive-vault-1").click();
  await expect(sheet).toContainText("Reserve address");
  expect((await page.getByTestId("s06-receive-address").innerText()).replace(/\s+/g, "")).not.toBe(VAULT_0);
});

test("receive offers Share where the browser can share", async ({ page }) => {
  await page.addInitScript(() => {
    (window as unknown as { __shared: unknown[] }).__shared = [];
    Object.defineProperty(navigator, "share", { value: (d: unknown) => ((window as unknown as { __shared: unknown[] }).__shared.push(d), Promise.resolve()), configurable: true });
  });
  await open(page);
  await rows(page);
  await page.getByTestId("s06-receive").click();
  await page.getByTestId("s06-receive-share").click();
  expect(await page.evaluate(() => (window as unknown as { __shared: { text: string }[] }).__shared[0]?.text)).toBe(VAULT_0);
});

test("watch-only: the holdings and Receive stay, Send goes", async ({ page }) => {
  await page.addInitScript(([key, value]) => localStorage.setItem(key as string, value as string), [WATCH_KEY, VAULT_0]);
  await open(page);
  await rows(page);
  await expect(page.getByTestId("s06-receive")).toBeEnabled();
  await expect(page.getByTestId("s06-send")).toHaveCount(0);
});

test("Send opens the send screen of this squadron", async ({ page }) => {
  await open(page);
  await rows(page);
  await expect(page.getByTestId("s06-send")).toHaveAttribute("href", /^\/s\/HSVRjSSZULGUDQ5T2MWno47VnNvdXZWp9hSrvUgnDN7a\/send$/);
  await expect(page.getByTestId("s06-venue-jupiter")).toHaveAttribute("href", /\/positions$/);
});

test("320 px: nothing clips or scrolls sideways with a long amount", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  await open(page, "long");
  await rows(page);
  const usdc = `s06-row-${USDC}`;
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  for (const id of [`${usdc}-amount`, `${usdc}-value`]) {
    const m = await page.getByTestId(id).evaluate((el) => ({ overflow: el.scrollWidth - el.clientWidth, height: el.getBoundingClientRect().height, line: parseFloat(getComputedStyle(el).lineHeight) }));
    expect(m.overflow, id).toBeLessThanOrEqual(OVERHANG);
    expect(m.height, id).toBeLessThanOrEqual(m.line + 1);
  }
  await expect(page.getByTestId(`${usdc}-amount`)).toHaveText("9,876,543,210,123.45 USDC");
});
