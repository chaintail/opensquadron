import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { KEYS, PINNED_NOW, WALLET_NAME, detailPath, injectWallet, listPath, urlFor } from "./support.ts";
import type { HistorySteering } from "./historyFixture.ts";

type Harness = { historyFixture: HistorySteering };
async function open(page: Page, at: string, opts: HistorySteering = {}) {
  await page.context().route("**/*", route =>
    new URL(route.request().url()).hostname === "127.0.0.1" ? route.continue() : route.abort());
  await page.clock.setFixedTime(PINNED_NOW);
  await page.addInitScript(injectWallet, { key: KEYS.controller, name: WALLET_NAME });
  await page.addInitScript(state => { Object.assign(window, { historyFixture: state }); }, opts);
  await page.goto(urlFor("paged", at));
}
async function steer(page: Page, changes: HistorySteering) {
  await page.evaluate(next => { Object.assign((window as unknown as Harness).historyFixture, next); }, changes);
}
async function inspect(page: Page) {
  return page.evaluate(() => (window as unknown as Harness).historyFixture);
}
async function navigate(page: Page, path: string) {
  await page.evaluate(path => {
    history.pushState(null, "", path);
    dispatchEvent(new PopStateEvent("popstate"));
  }, path);
}
test.afterEach(async ({ page }) => {
  expect(await page.evaluate(() => document.documentElement.dataset.walletRequested)).toBeUndefined();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
});

test("paged inbox advances through an empty range and discovers older decisions", async ({ page }) => {
  await open(page, listPath());
  const scope = page.getByTestId("s09-earlier-scope");
  await expect(scope).toContainText("50 proposals loaded", { timeout: 20_000 });
  await expect(scope).toContainText("Older proposals may still need a vote or execution");
  await expect(page.getByTestId("s09-tab-needs-count")).toHaveText("…");
  await expect(page.getByTestId("s09-partial-empty")).toBeVisible();
  await expect(page.getByTestId("s09-empty")).toHaveCount(0);
  const more = page.getByTestId("s09-earlier");
  await more.focus();
  await more.press("Enter");
  await expect(scope).toContainText("Before #51");
  await expect(page.getByTestId("s09-tab-history-count")).toHaveText("50+");
  await more.click();
  await expect(page.getByTestId("s09-row-6")).toHaveAttribute("data-state", "you");
  await expect(page.getByTestId("s09-row-5")).toHaveAttribute("data-state", "ready");
  await expect(page.getByTestId("s09-tab-needs-count")).toHaveText("2");
  await expect(page.getByTestId("s09-tab-history-count")).toHaveText("51");
  await expect(more).toHaveCount(0);
  await page.getByTestId("s09-tab-active").click();
  await page.getByTestId("s09-filter-stage").selectOption("blocked");
  await expect(page.getByTestId("s09-row-3")).toContainText("Stale settings change");
  const batch = page.getByTestId("s09-row-4");
  await expect(batch).toContainText("Approved");
  await expect(batch).not.toContainText(/Read.only batch|Review execution|Unlocked|Ready to execute/i);
  await expect(page.getByTestId("s09-row-4-countdown")).toHaveCount(0);
  await expect(page.getByTestId("s09-row-5")).toHaveCount(0);
});

test("paged inbox keeps rows on a page failure and applies private search after retry", async ({ page }) => {
  await open(page, listPath("history"), { failNext: true });
  await expect(page.getByTestId("s09-row-150")).toBeVisible({ timeout: 20_000 });
  const more = page.getByTestId("s09-earlier");
  await more.click();
  await expect(page.getByTestId("s09-earlier-error")).toContainText("Couldn’t load earlier proposals", { timeout: 20_000 });
  await expect(page.getByTestId("s09-error")).toHaveCount(0);
  await expect(page.getByTestId("s09-row-101")).toHaveCount(1);
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await page.getByRole("searchbox").fill("#1");
  await expect(page.getByTestId("s09-no-matches")).toContainText("loaded proposals");
  await steer(page, { failNext: false });
  await expect(more).toHaveText("Retry earlier");
  await more.click();
  await expect(page.getByTestId("s09-earlier-cursor")).toHaveText("Before #51");
  await more.click();
  await expect(page.getByTestId("s09-row-1")).toBeVisible();
  await expect(page.getByRole("searchbox")).toHaveValue("#1");
  expect(page.url()).not.toContain("%231");
  expect((await inspect(page)).requests?.slice(-2)).toEqual(["101", "51"]);
});

test("paged inbox reconciles a concurrent closure before offering another action", async ({ page }) => {
  await open(page, detailPath("6"), { checked: true });
  await expect(page.getByTestId("s10-approve")).toBeEnabled({ timeout: 20_000 });
  await steer(page, { closed: true });
  await page.getByRole("button", { name: "Refresh proposal" }).click();
  await expect(page.getByTestId("s10-cached")).toContainText("different decisions");
  await expect(page.getByTestId("s10-approve")).toHaveCount(0);
  await page.getByTestId("s10-cached").getByRole("button", { name: "Try again" }).click();
  await expect(page.getByTestId("s10-cached")).toHaveCount(0);
  await expect(page.getByTestId("s10")).toHaveAttribute("data-status", "executed");
  await navigate(page, listPath());
  await expect(page.getByTestId("s09-tab-needs-count")).toHaveText("1");
  await expect(page.getByTestId("s09-row-6")).toHaveCount(0);
  await expect(page.getByTestId("s09-row-5")).toHaveCount(1);
  await page.getByTestId("s09-earlier").click();
  await expect(page.getByTestId("s09-earlier-cursor")).toContainText("#51");
  await page.getByTestId("s09-earlier").click();
  await expect(page.getByTestId("s09-earlier")).toHaveCount(0);
  await expect(page.getByTestId("s09-row-5")).toHaveCount(1);
  await page.getByTestId("s09-tab-history").click();
  await expect(page.getByTestId("s09-row-6")).toHaveCount(1);
});

test("paged inbox exact links distinguish stale vault, settings and batch approvals outside the page", async ({ page }) => {
  await open(page, detailPath("5"));
  await expect(page.getByTestId("s10-timing")).toContainText("stale vault approval", { timeout: 20_000 });
  await expect(page.getByTestId("s10-execute")).toBeEnabled();
  await navigate(page, detailPath("3"));
  await expect(page.getByTestId("s10-timing")).toContainText("can no longer execute");
  await expect(page.getByTestId("s10-execute")).toHaveCount(0);
  await expect(page.getByTestId("s10-cancel")).toBeEnabled();
  await navigate(page, detailPath("4"));
  await expect(page.getByTestId("s10")).toContainText("approved batch can still execute");
  await expect(page.getByTestId("s10-execute")).toHaveCount(0);
  await navigate(page, detailPath("2"));
  await expect(page.getByTestId("s10")).toContainText("stale draft");
  await expect(page.getByTestId("s10-approve")).toHaveCount(0);
  expect((await inspect(page)).details).toEqual(expect.arrayContaining(["5", "3", "4", "2"]));
  expect((await inspect(page)).requests?.every(cursor => cursor === null)).toBe(true);
});

test("paged inbox stale refresh leaves older rows visible and recovery rechecks prior pages", async ({ page }) => {
  await open(page, listPath("history"));
  await page.getByTestId("s09-earlier-end").click();
  await expect(page.getByTestId("s09-earlier-cursor")).toContainText("#51");
  await steer(page, { error: true });
  await page.getByTestId("s09-refresh-list").click();
  await expect(page.getByTestId("s09-error")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("s09-row-150")).toHaveCount(1);
  await expect(page.getByTestId("s09-earlier")).toBeDisabled();
  await steer(page, { error: false });
  await page.getByTestId("s09-error").getByRole("button", { name: "Try again" }).click();
  await expect(page.getByTestId("s09-earlier")).toBeEnabled();
  expect((await inspect(page)).requests?.slice(-2)).toEqual([null, "101"]);
});

test("paged inbox cancels an old request when a smaller squadron opens", async ({ page }) => {
  await open(page, listPath("history"), { holdNext: true, emptyStart: true });
  await expect(page.getByTestId("s09-partial-empty")).toBeVisible({ timeout: 20_000 });
  await page.getByTestId("s09-earlier").click();
  await expect.poll(async () => (await inspect(page)).requests?.at(-1)).toBe("101");
  await navigate(page, `/s/${KEYS.director}/proposals?tab=history`);
  await expect(page.getByTestId("s09-row-23")).toBeVisible();
  await expect.poll(async () => (await inspect(page)).cancelled).toBeGreaterThan(0);
  await page.evaluate(() => dispatchEvent(new Event("release-history")));
  await expect(page.getByTestId("s09-earlier")).toHaveCount(0);
  await expect(page.getByTestId("s09-row-150")).toHaveCount(0);
});
