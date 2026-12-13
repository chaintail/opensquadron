import { expect, test } from "@playwright/test";
import type { Page, Route } from "@playwright/test";

const now = 1_796_385_604_000;
const usdc = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const unknown = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const path = "**/v1/market/composite?*";
const source = (source: string, value: string, sourceAt = now - 8_000) => ({
  source, value, sourceAt, observedAt: now - 3_000, stale: false, endpoint: "https://quotes.invalid/private",
});
function pair(a: ReturnType<typeof source>, b: ReturnType<typeof source>) {
  return { ...a, readings: [a, b], disagreement: { limitBps: 100 } };
}
const gap = pair(source("cmc", "138.20"), source("coingecko", "145.11"));
const aligned = pair(source("cmc", "1"), source("coingecko", "1.01"));
const result = { SOL: gap, [usdc]: aligned };

test.beforeEach(async ({ page }) => {
  await page.route(url => url.hostname !== "127.0.0.1", r => r.abort());
  await page.clock.setFixedTime(now);
});

async function load(page: Page, scenario = "default", query = "&compare=1") {
  await page.goto(`/src/features/assets/e2e/harness.html?case=${scenario}${query}`);
  await expect(page.getByTestId("s06-loading")).toHaveCount(0);
}

async function server(page: Page, data: object = result) {
  const requests: string[] = [];
  await page.route(path, async r => {
    requests.push(new URL(r.request().url()).search);
    await r.fulfill({ json: data });
  });
  return requests;
}

test("one advisory request in StrictMode, with exact amounts, source names and keyboard return", async ({ page }) => {
  const requests = await server(page);
  await load(page, "liquidity");
  const action = page.getByTestId("s06-prices");
  await expect(action).toContainText("SOL · 5% gap");
  await expect(page.getByTestId("s06-vault-total")).toHaveAttribute("aria-label", "$13,197.40");
  await action.focus();
  await page.keyboard.press("Enter");
  const modal = page.getByRole("dialog", { name: "Price sources" });
  await expect(modal).toBeVisible();
  await expect(modal).toContainText("In Operations");
  await expect(modal).toContainText("Limited liquidity");
  const quotes = modal.getByTestId("price-info-SOL");
  await expect(quotes).toBeVisible();
  for (const text of ["CoinGecko", "CoinMarketCap", "Pyth", "$145.11", "$138.20", "8 s ago"]) {
    await expect(quotes).toContainText(text);
  }
  await expect(modal).not.toContainText("quotes.invalid");
  await expect(modal.getByTestId("s16-comparison-credit")).toBeVisible();
  await expect(modal.getByTestId("price-check-" + usdc)).toHaveAttribute("data-status", "compared");
  await expect(modal.getByTestId("s06-market")).toHaveAttribute("href", /\/market$/);
  await modal.getByTestId("price-check-" + usdc).locator("summary").focus();
  await page.keyboard.press("Space");
  await expect(modal.getByTestId("price-info-" + usdc)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(action).toBeFocused();
  await expect(page.getByTestId("s06-row-SOL-price")).toContainText("$138.20");
  await action.click();
  await expect(modal).toBeVisible();
  expect(requests).toEqual(["?mints=" + encodeURIComponent(usdc + ",SOL")]);
  await modal.getByTestId("s06-market").click();
  await expect(page).toHaveURL(/\/market$/);
  await expect(modal).toHaveCount(0);
});

test("a stale or invalid quote cannot trigger a gap and a different vault cannot inherit it", async ({ page }) => {
  const requests = await server(page, {
    SOL: pair(source("cmc", "138.20"), source("coingecko", "300", now - 120_001)),
    [usdc]: pair(source("cmc", "1"), source("coingecko", "0.2", now + 1)),
  });
  await load(page);
  await page.getByTestId("s06-prices").click();
  const sheet = page.getByTestId("s06-price-sheet");
  await expect(sheet.getByText("Checking sources…")).toHaveCount(0);
  await expect(sheet.locator('[data-status="gap"]')).toHaveCount(0);
  await sheet.getByTestId("price-check-SOL").locator("summary").click();
  await expect(sheet.getByTestId("price-info-SOL")).toContainText("old · excluded");
  await sheet.getByTestId("price-check-" + usdc).locator("summary").click();
  await expect(sheet.getByTestId("price-info-" + usdc)).toContainText("Invalid time · excluded");
  await page.evaluate(() => {
    window.history.pushState(null, "", "?vault=1");
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  await expect(sheet).toHaveCount(0);
  await expect(page.getByTestId("s06-vault-select-1")).toHaveAttribute("aria-checked", "true");
  await page.getByTestId("s06-prices").click();
  await expect(sheet).toContainText("In Reserve");
  await expect(sheet.getByTestId("price-check-SOL")).toHaveCount(0);
  await expect.poll(() => requests.length).toBe(2);
  expect(requests[1]).toBe("?mints=" + usdc);
});

test("late data from an old vault is ignored, and prices cannot add permissions to a watch-only session", async ({ page }) => {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const calls: string[] = [];
  await page.addInitScript(() => localStorage.setItem("opensquadron.watch.v1", "B2wZWpHvpAuEioYqaYx1LKEnpipNKxuUzZdSrH7vHfFL"));
  await page.route(path, async (r: Route) => {
    const mints = new URL(r.request().url()).searchParams.get("mints")!;
    calls.push(mints);
    if (mints.includes("SOL")) {
      await pending;
      await r.fulfill({ json: { SOL: gap, [usdc]: pair(source("cmc", "0.75"), source("coingecko", "1")) } });
    } else await r.fulfill({ json: { [usdc]: aligned } });
  });
  await load(page);
  await expect.poll(() => calls.length).toBe(1);
  await page.getByTestId("s06-vault-select-1").click();
  await expect.poll(() => calls.length).toBe(2);
  await page.getByTestId("s06-prices").click();
  const detail = page.getByTestId("price-check-" + usdc);
  await expect(detail).toHaveAttribute("data-status", "compared");
  release();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("s06-receive")).toBeEnabled();
  await expect(page.getByTestId("s06-send")).toHaveCount(0);
  await expect(page.getByTestId("s06-prices")).toHaveText("Price sources");
  await page.getByTestId("s06-prices").click();
  await expect(detail).toHaveAttribute("data-status", "compared");
  await expect(page.getByTestId("price-check-SOL")).toHaveCount(0);
  expect(calls).toEqual([usdc + ",SOL", usdc]);
});

test("partial coverage identifies the mint and keeps unpriced assets out of the total", async ({ page }) => {
  const requests = await server(page, {
    ...result, [unknown]: pair(source("cmc", "0.001"), source("coingecko", "0.0015")),
  });
  await load(page, "unpriced");
  const action = page.getByTestId("s06-prices");
  await expect(action).toContainText("2 price gaps");
  await action.click();
  const item = page.getByTestId("price-check-" + unknown);
  await item.locator("summary").click();
  await expect(item).toContainText(unknown);
  await expect(item).toContainText("uses a fallback");
  await expect(item).not.toContainText("SBR");
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("s06-price-note")).toContainText("Priced assets only");
  await expect(page.getByTestId("s06-in-vaults-total")).toContainText("$13,197.40");
  expect(requests).toHaveLength(1);
});

test("an unavailable comparison does not hide balances, rate limits block refresh, and recovery uses one request", async ({ page }) => {
  let count = 0;
  await page.route(path, r => {
    count++;
    if (count === 1) return r.fulfill({ status: 503 });
    if (count === 2) return r.fulfill({ status: 429, headers: { "Retry-After": "30" } });
    return r.fulfill({ json: result });
  });
  await load(page);
  const action = page.getByTestId("s06-prices");
  await expect(action).toContainText("Sources limited");
  await action.click();
  await expect(page.getByTestId("price-checks")).toContainText("didn’t return comparison prices");
  const retry = page.getByTestId("price-checks").getByRole("button", { name: "Refresh" });
  await retry.click();
  await expect(page.getByTestId("price-checks")).toContainText("Try again in 30 s.");
  await expect(retry).toBeDisabled();
  await page.clock.setFixedTime(now + 30_000);
  await expect(retry).toBeEnabled();
  await retry.click();
  await expect(page.getByTestId("price-check-SOL")).toHaveAttribute("data-status", "gap");
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("s06-vault-total")).toHaveAttribute("aria-label", "$13,197.40");
  expect(count).toBe(3);
});

test("disabled service uses only local observations, including the selected vault's own USDC quote", async ({ page }) => {
  const requests = await server(page);
  await load(page, "local-gap", "");
  const action = page.getByTestId("s06-prices");
  await expect(action).toHaveText("Price sources");
  await page.getByTestId("s06-vault-select-all").click();
  await expect(action).toContainText("4% gap");
  await action.click();
  await expect(page.getByTestId("price-checks")).toContainText("1 of 2 assets have multiple current prices");
  await page.keyboard.press("Escape");
  await page.getByTestId("s06-vault-select-1").click();
  await expect(action).toHaveText("Price sources");
  await action.click();
  await expect(page.getByTestId("price-check-" + usdc)).toHaveAttribute("data-status", "single");
  await expect(page.getByTestId("price-checks")).toContainText("$0.96");
  expect(requests).toHaveLength(0);
});

test("no requests for empty, mismatched, venue-only or unavailable data, and no misidentified token", async ({ page }) => {
  const requests = await server(page);
  for (const [scenario, target] of [["empty", "s06-empty"], ["mismatch", "s06-inconsistent"], ["venue-only", "s06-venue-jupiter"]] as const) {
    await load(page, scenario);
    await expect(page.getByTestId(target)).toBeVisible();
    await expect(page.getByTestId("s06-prices")).toHaveCount(0);
  }
  await load(page, "default", "&compare&vault=9");
  await expect(page.getByTestId("s06-unavailable")).toBeVisible();
  expect(requests).toHaveLength(0);
  await load(page, "precision");
  await page.getByTestId("s06-prices").click();
  await expect(page.getByTestId("s06-price-sheet")).toContainText("Check the mint and decimals");
  await expect(page.getByTestId("price-check-" + usdc)).toHaveCount(0);
  expect(requests).toEqual(["?mints=SOL"]);
});

for (const theme of ["light", "dark"] as const) test(`price disclosure fits and has visible contrast in ${theme}`, async ({ page }) => {
  const viewport = page.viewportSize()!;
  await page.emulateMedia({ colorScheme: theme });
  await server(page);
  await load(page);
  const action = page.getByTestId("s06-prices");
  await expect(action).toContainText("5% gap");
  await page.evaluate(() => document.fonts.ready);
  for (const width of viewport.width === 390 ? [390, 320] : [viewport.width]) {
    await page.setViewportSize({ ...viewport, width });
    const metrics = await action.evaluate(el => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 1;
      const ctx = canvas.getContext("2d")!;
      const layers: string[] = [];
      for (let node: Element | null = el; node; node = node.parentElement) {
        layers.unshift(getComputedStyle(node).backgroundColor);
      }
      const paint = (color: string) => { ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1); };
      const luminance = () => {
        const pixel = ctx.getImageData(0, 0, 1, 1).data;
        const channel = (i: number) => {
          const v = pixel[i]! / 255;
          return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
        };
        return channel(0) * 0.2126 + channel(1) * 0.7152 + channel(2) * 0.0722;
      };
      layers.forEach(paint);
      const surface = luminance();
      paint(getComputedStyle(el).color);
      const text = luminance();
      const b = el.getBoundingClientRect();
      const title = document.getElementById("s06-in-vaults-head")!.getBoundingClientRect();
      return { height: b.height, right: b.right, clear: b.left >= title.right || b.top >= title.bottom,
        contrast: (Math.max(text, surface) + 0.05) / (Math.min(text, surface) + 0.05) };
    });
    expect(metrics.contrast).toBeGreaterThanOrEqual(4.5);
    expect(metrics.height).toBeGreaterThanOrEqual(44);
    expect(metrics.right).toBeLessThanOrEqual(width);
    expect(metrics.clear).toBe(true);
    await action.click();
    const sheet = page.getByTestId("s06-price-sheet");
    await expect(sheet).toHaveAttribute("data-settled", "true");
    const boxes = await sheet.evaluate(el => {
      const rows = [...el.querySelectorAll(".price-summary, .price-info, .price-quote, .price-link, .s16-attribution")];
      const visible = rows.filter(r => r.getClientRects().length);
      return {
        count: visible.length,
        clipped: visible.filter(r => r.scrollWidth > r.clientWidth + 1 || r.getBoundingClientRect().right > innerWidth + 1)
          .map(r => r.className),
        root: document.documentElement.scrollWidth - innerWidth,
      };
    });
    expect(boxes.count).toBeGreaterThanOrEqual(8);
    expect(boxes.clipped).toEqual([]);
    expect(boxes.root).toBeLessThanOrEqual(0);
    await page.keyboard.press("Escape");
    await expect(sheet).not.toBeVisible();
  }
});
