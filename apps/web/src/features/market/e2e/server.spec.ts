/**
 * Against a local market server: the call list is read over the wire from the real
 * `/v1/market/calls` route (e2e/testsupport/local-server.ts, started by playwright.spec.config.ts) and the drawer
 * lists each CoinMarketCap endpoint the adapter called, with a call time. The provider's answers are
 * replayed from saved responses: no key, no call to any provider.
 */
import { expect, test } from "@playwright/test";

const NB = "\u00a0";
const SERVER = "http://127.0.0.1:4191";
const ENDPOINTS = [
  "/v1/global-metrics/quotes/latest",
  "/v2/cryptocurrency/info",
  "/v3/cryptocurrency/quotes/latest",
  "/v3/fear-and-greed/latest",
  "/v4/dex/pairs/quotes/latest",
  "/v4/dex/spot-pairs/latest",
];

test("the drawer lists each CoinMarketCap endpoint of the local server with a call time", async ({ page, request }) => {
  const wire = (await (await request.get(`${SERVER}/v1/market/calls`)).json()) as { provider: string; endpoint: string; at: number }[];
  expect(wire.map((c) => new URL(c.endpoint).pathname).sort()).toEqual(ENDPOINTS);

  // The replay executes at server startup. Keep both browser projects within its freshness window.
  await page.clock.setFixedTime(Math.max(...wire.map(c => c.at)) + 4_000);
  await page.goto(`/src/features/market/e2e/harness.html?case=default&page=sources&server=${encodeURIComponent(SERVER)}`);
  const group = page.getByTestId("s17-group-cmc");
  await expect(group).toBeVisible();
  await expect(group.locator("[data-testid^=s17-endpoint-cmc-]")).toHaveCount(ENDPOINTS.length);
  for (const [i, path] of ENDPOINTS.entries()) {
    const row = page.getByTestId(`s17-endpoint-cmc-${i}`);
    await expect(row).toContainText(path);
    await expect(row.getByTestId("s17-endpoint-time")).toContainText(/Last live call\s+\d\d:\d\d:\d\d/);
    await expect(row).toContainText(`OK${NB}200`);
    await expect(row).toContainText(/\d+\sms/);
  }
  await expect(page.getByTestId("s17-status-cmc")).toContainText("Live");
  // The local server calls no Coingecko endpoint, so that group is absent rather than invented.
  await expect(page.getByTestId("s17-group-coingecko")).toHaveCount(0);
});
