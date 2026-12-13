import { expect, test } from "@playwright/test";
import { openFixture } from "../../members/tests/openFixture.ts";
import { BTC } from "./scenarios.ts";
import { FIXTURE_USDC } from "../../../data/fixture/index.ts";

const now = 1_796_385_604_000;
const url = "/src/features/market/e2e/harness.html?case=";
test.beforeEach(async ({ page }) => { await page.clock.setFixedTime(now); });

test("a real spread takes priority over a server’s smaller label and exposes the sources and ages", async ({ page }) => {
  await openFixture(page, url + "gap", "s16-page");
  const row = page.getByTestId("price-check-SOL");
  await expect(row).toHaveAttribute("data-status", "gap");
  await expect(row.locator("summary")).toContainText("3.01% gap");
  await expect(row.locator("dd")).toHaveCount(3);
  for (const text of ["CoinGecko", "CoinMarketCap", "On-chain", "$134.05", "$135.70", "$138.20", "6 s ago", "Above the 1% alert level"]) {
    await expect(row).toContainText(text);
  }
  await expect(page.getByTestId("s16-comparison-credit")).toBeVisible();
  await row.locator("summary").focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("price-info-SOL")).toBeHidden();
  await page.keyboard.press("Space");
  await row.getByRole("link", { name: "Market details" }).click();
  await expect(page.getByTestId("s16-stats-price-cmc")).toContainText("$138.20");
});

test("unpriced holdings remain visible with a recovery path and without a zero", async ({ page }) => {
  await openFixture(page, url + "missing", "s16-page");
  const row = page.getByTestId("price-check-SOL");
  await expect(row).toHaveAttribute("data-status", "missing");
  await row.locator("summary").click();
  await expect(row).toContainText("Refresh or check");
  await expect(row).not.toContainText("$0");
});

test("stale sources stay out of the gap and the stablecoin check", async ({ page }) => {
  await openFixture(page, url + "stalepeg", "s16-page");
  const row = page.getByTestId("price-check-" + FIXTURE_USDC);
  await expect(row).toHaveAttribute("data-status", "stale");
  await row.locator("summary").click();
  await expect(row).toContainText("excluded");
  await expect(page.getByTestId("s16-peg-USDC")).toHaveCount(0);
});

test("StrictMode batches one opt-in read with only held mints and no credentials", async ({ page }) => {
  const queries: string[] = [];
  await page.route("**/v1/market/composite**", async (route) => {
    const url = new URL(route.request().url());
    const headers = await route.request().allHeaders();
    expect(headers.authorization ?? headers.cookie ?? headers.referer).toBeUndefined();
    expect(url.origin).toBe("http://127.0.0.1:4191");
    expect([...url.searchParams.keys()]).toEqual(["mints"]);
    queries.push(url.searchParams.get("mints")!);
    const base = { value: "127.5", source: "coingecko", observedAt: now, stale: false };
    await route.fulfill({ headers: { "access-control-allow-origin": "*" }, json: {
      SOL: { ...base, readings: [base], disagreement: { limitBps: 100, marked: false, compared: ["coingecko"], bps: null } },
    } });
  });
  await openFixture(page, url + "hosted", "s16-page");
  await expect(page.getByTestId("price-check-SOL")).toHaveAttribute("data-status", "gap");
  await expect(page.getByTestId("price-info-SOL")).toContainText("$127.5");
  expect(queries).toEqual([[BTC, FIXTURE_USDC, "SOL"].sort().join(",")]);
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect.poll(() => queries.length).toBe(2);
});

test("a limited server leaves direct quotes visible and blocks early manual retries", async ({ page }) => {
  await page.route("**/v1/market/composite**", route => route.fulfill({
    status: 429, headers: { "access-control-allow-origin": "*", "retry-after": "60", "access-control-expose-headers": "retry-after" },
  }));
  await openFixture(page, url + "hosted", "s16-page");
  await expect(page.getByTestId("price-checks")).toContainText("Server rate limit.");
  await expect(page.getByTestId("price-check-SOL")).toContainText("$138.20");
  await expect(page.getByRole("button", { name: "Refresh", exact: true })).toBeDisabled();
});
