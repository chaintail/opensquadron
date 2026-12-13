import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { KEYS, PINNED_NOW, WALLET_NAME, detailPath, injectWallet, injectWatch, urlFor } from "./support.ts";
import type { BatchSteering } from "./batchFixture.ts";

type Harness = { batchFixture: BatchSteering };
async function open(page: Page, state: BatchSteering = {}, watch = false) {
  await page.context().route("**/*", route =>
    new URL(route.request().url()).hostname === "127.0.0.1" ? route.continue() : route.abort());
  await page.clock.setFixedTime(PINNED_NOW);
  if (watch) await page.addInitScript(injectWatch, KEYS.controller);
  else await page.addInitScript(injectWallet, { key: KEYS.controller, name: WALLET_NAME });
  await page.addInitScript(fixture => { Object.assign(window, { batchFixture: fixture }); }, state);
  await page.goto(urlFor("batch", detailPath("5")));
  await expect(page.getByTestId("s10-batch")).toBeVisible({ timeout: 25_000 });
  await expect(page.getByTestId("s10-title")).toHaveText("Review batch items");
}
async function change(page: Page, changes: BatchSteering) {
  await page.evaluate(next => { Object.assign((window as unknown as Harness).batchFixture, next); }, changes);
}
async function current(page: Page) {
  return page.evaluate(() => (window as unknown as Harness).batchFixture);
}
async function noActions(page: Page) {
  for (const id of ["s10-dock", "s10-approve", "s10-execute", "s10-reject", "s10-cancel", "s10-sim-tag",
    "s10-share", "s10-amount", "s10-actions", "s10-raw-toggle"]) await expect(page.getByTestId(id)).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.dataset.walletRequested)).toBeUndefined();
}
test.afterEach(async ({ page }) => {
  if (await page.getByTestId("s10-batch").count()) await noActions(page);
  expect(await page.evaluate(() => document.documentElement.dataset.walletRequested)).toBeUndefined();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
});

const item = (page: Page, n: number) => page.getByTestId("s10-batch-item-" + n);
const state = (page: Page, n: number) => page.getByTestId("s10-batch-item-" + n + "-status");

test("batch ordered items disclose their own exact amounts and raw keys without a signing path", async ({ page }) => {
  await open(page, { stale: true });
  await expect(page.getByTestId("s10-batch-timing")).toContainText("approved batch can still execute");
  await expect(page.getByTestId("s10-batch-progress")).toHaveText("7 of 12 executed. Item 8 is next in order.");
  await expect(page.getByTestId("s10-batch")).toContainText("one.invalid and two.invalid");
  await expect(page.getByTestId("s10")).not.toContainText(/private|hidden|FORGED/);
  await expect(page.locator(".pd-batch-items > li h3")).toHaveText(["Item 1", "Item 2", "Item 3", "Item 4", "Item 5"]);
  await expect(item(page, 1)).toContainText("Send 1.000000001 SOL");
  await expect(item(page, 1)).toContainText(KEYS.director);
  await expect(state(page, 1)).toHaveText("Executed");
  await expect(item(page, 2)).toContainText("Unknown action");
  await expect(page.getByTestId("s10-batch-item-2-flag-UNKNOWN_PROGRAM")).toBeVisible();
  await expect(item(page, 3)).toContainText("Send 12.345678 USDC");
  await expect(item(page, 3)).toContainText("To token account");
  await expect(item(page, 4)).toContainText("No actions could be decoded");
  await expect(item(page, 4).locator("details")).toHaveCount(0);
  const raw = page.getByTestId("s10-batch-item-2-raw");
  await raw.locator("summary").press("Enter");
  await expect(raw.locator(".pd-raw")).toBeVisible();
  await expect(raw).toContainText("c0ffee");
  await expect(raw).toContainText(KEYS.director);
  await expect(raw).toContainText(KEYS.treasurer);
  await noActions(page);
  await page.getByTestId("s10-batch-outstanding").press("Enter");
  await expect(item(page, 8).locator("h3")).toBeFocused();
  await expect(item(page, 1)).toHaveCount(0);
  await expect(state(page, 7)).toHaveText("Executed");
  await expect(state(page, 8)).toHaveText("Next in order");
  await expect(state(page, 9)).toHaveText("Not executed");
  await page.getByTestId("s10-batch-next").click();
  await expect(page.locator(".pd-batch-items > li h3")).toHaveText(["Item 11", "Item 12"]);
  await expect(page.getByTestId("s10-batch-next")).toHaveCount(0);
  await page.getByTestId("s10-batch-prev").click();
  await expect(item(page, 6).locator("h3")).toBeFocused();
  const input = page.getByLabel("Item number");
  await input.fill("13");
  await input.press("Enter");
  await expect(page.getByRole("alert")).toContainText("from 1 to 12");
  await input.fill("2");
  await input.press("Enter");
  await expect(item(page, 2).locator("h3")).toBeFocused();
  await expect(raw.locator(".pd-raw")).toBeHidden();
  expect((await current(page)).requests).toEqual(expect.arrayContaining([1, 6, 11]));
});

test("batch cached pages are hidden during a fresh read, after closure and on endpoint disagreement", async ({ page }) => {
  await open(page);
  await expect(item(page, 1)).toBeVisible();
  await page.getByTestId("s10-batch-next").click();
  await expect(item(page, 6)).toBeVisible();
  await change(page, { delay: 1, missing: 1 });
  await page.getByTestId("s10-batch-prev").click();
  await expect(page.getByTestId("s10-batch-loading")).toBeVisible();
  await expect(page.locator(".pd-item")).toHaveCount(0);
  await change(page, { delay: 0 });
  await page.evaluate(() => window.dispatchEvent(new Event("release-batch")));
  const error = page.getByTestId("s10-batch-error");
  await expect(error).toContainText("missing or closed");
  await expect(page.locator(".pd-item")).toHaveCount(0);
  await expect(error).not.toContainText("sensitive-example");
  await page.getByLabel("Item number").fill("8");
  await page.getByTestId("s10-batch-find").click();
  await expect(item(page, 8).locator("h3")).toBeFocused();
  await change(page, { itemMismatch: 6 });
  await page.getByTestId("s10-batch-refresh").click();
  await expect(error).toContainText("couldn’t be verified");
  await expect(page.locator(".pd-item")).toHaveCount(0);
  await change(page, { itemMismatch: 0, missing: 0 });
  await page.getByTestId("s10-batch-refresh").click();
  await expect(item(page, 6)).toBeVisible();
});

test("batch changed evidence blocks the entire group and retry refreshes proposal and progress", async ({ page }) => {
  await open(page, { changedDuringRead: true });
  const error = page.getByTestId("s10-batch-error");
  await expect(error).toContainText("batch changed");
  await expect(page.locator(".pd-item")).toHaveCount(0);
  await change(page, { change: true, changedDuringRead: false, executed: 8 });
  await page.getByTestId("s10-batch-refresh").click();
  await expect(page.getByTestId("s10-batch-progress")).toContainText("8 of 12 executed");
  await page.getByTestId("s10-batch-next").click();
  await expect(state(page, 8)).toHaveText("Executed");
  await expect(state(page, 9)).toHaveText("Next in order");
  await change(page, { error: true });
  await page.getByTestId("s10-batch-refresh").click();
  await expect(error).toContainText("couldn’t be verified");
  await expect(error).not.toContainText("private");
  await expect(page.locator(".pd-item")).toHaveCount(0);
  await change(page, { error: false });
  await page.getByTestId("s10-batch-first").click();
  await expect(item(page, 1).locator("h3")).toBeFocused();
});

test("batch cancelled after partial execution keeps prior items visible on narrow screens", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 760 });
  await open(page, { status: "cancelled", executed: 3, size: 7 }, true);
  await expect(page.getByTestId("s10-batch-progress")).toContainText("3 of 7 executed. The remaining items cannot execute.");
  await expect(state(page, 3)).toHaveText("Executed");
  await expect(state(page, 4)).toHaveText("Not executed");
  await expect(page.getByTestId("s10-batch-outstanding")).toHaveCount(0);
  await expect(page.getByTestId("s10")).not.toContainText("Nothing moved");
  await expect(page.getByTestId("s10-batch")).toContainText("Earlier executions still stand.");
  await item(page, 3).locator("summary").click();
  await expect(item(page, 3).locator(".pd-raw")).toBeVisible();
  expect(await page.locator(".pd-batch *").evaluateAll(nodes => nodes.filter(node =>
    node.clientWidth > 0 && node.scrollWidth > node.clientWidth + 2 && !(node instanceof HTMLInputElement)
  ).map(node => node.tagName + "." + node.className))).toEqual([]);
});

test("batch empty draft has no phantom items or controls", async ({ page }) => {
  await open(page, { status: "draft", executed: 0, size: 0 });
  await expect(page.getByTestId("s10-batch-empty")).toContainText("no items");
  await expect(page.locator(".pd-batch summary, .pd-batch nav, .pd-item")).toHaveCount(0);
});

test("batch stale vote remains read only", async ({ page }) => {
  await open(page, { status: "active", stale: true, executed: 0, size: 2 });
  await expect(page.getByTestId("s10")).toContainText("Voting is closed");
  await expect(page.getByTestId("s10-batch-progress")).toContainText("remaining items cannot execute");
});

test("batch navigation aborts a delayed page without publishing its contents on another proposal", async ({ page }) => {
  await open(page, { delay: 6 });
  await page.getByTestId("s10-batch-next").click();
  await expect.poll(async () => (await current(page)).requests).toContain(6);
  await noActions(page);
  await page.evaluate(path => {
    history.pushState(null, "", path);
    dispatchEvent(new PopStateEvent("popstate"));
  }, detailPath("3"));
  await expect(page.getByTestId("s10-decided")).toBeVisible();
  await expect(page.getByTestId("s10-batch")).toHaveCount(0);
  await expect.poll(async () => (await current(page)).cancelled).toBeGreaterThan(0);
  await page.evaluate(() => window.dispatchEvent(new Event("release-batch")));
  await expect(page.locator(".pd-item")).toHaveCount(0);
});
test("batch complete execution has no outstanding item or suggested action", async ({ page }) => {
  await open(page, { status: "executed", executed: 7, size: 7 });
  await expect(page.getByTestId("s10-batch-progress")).toContainText("7 of 7 executed.");
  await expect(page.getByTestId("s10-batch-outstanding")).toHaveCount(0);
  await page.getByTestId("s10-batch-next").click();
  await expect(state(page, 7)).toHaveText("Executed");
});

test("batch disagreement on the proposal starts no item request", async ({ page }) => {
  await open(page, { disagreement: true });
  await expect(page.getByTestId("s10-batch")).toContainText("proposal reads disagree");
  await expect(page.locator(".pd-item")).toHaveCount(0);
  expect((await current(page)).requests).toBeUndefined();
  await change(page, { disagreement: false, listDisagreement: true });
  await page.getByTestId("s10-batch-refresh").click();
  await expect(page.getByTestId("s10-cached")).toContainText("could not be verified");
  await expect(page.locator(".pd-item")).toHaveCount(0);
  await change(page, { listDisagreement: false });
  await page.getByTestId("s10-cached").getByRole("button").click();
  await expect(item(page, 1)).toBeVisible();
});
test("batch keyboard refresh reads new progress immediately after returning to the next outstanding item", async ({ page }) => {
  await open(page, { size: 7, executed: 3 });
  const press = async (control: string) => {
    const target = page.getByTestId("s10-batch-" + control);
    await target.focus();
    await expect(target).toBeFocused();
    await target.press("Enter");
  };
  await item(page, 1).locator("summary").press("Enter");
  await change(page, { missing: 6 });
  await press("next");
  await expect(page.getByTestId("s10-batch-error")).toContainText("missing or closed");
  await change(page, { missing: 0 });
  await press("refresh");
  for (const n of [6, 7]) {
    await item(page, n).locator("summary").press("Enter");
    await expect(item(page, n).locator(".pd-raw")).toBeVisible();
  }
  await press("outstanding");
  await expect(item(page, 4).locator("h3")).toBeFocused();
  await expect(state(page, 4)).toHaveText("Next in order");
  await change(page, { executed: 4, change: true, requests: [] });
  await press("refresh");
  await expect(page.getByTestId("s10-batch-progress")).toContainText("4 of 7 executed.");
  await expect(state(page, 4)).toHaveText("Executed");
  await expect(state(page, 5)).toHaveText("Next in order");
  expect((await current(page)).requests).toContain(1);
});
