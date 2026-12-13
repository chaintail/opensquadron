import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { STORAGE_KEY } from "../../../app/settings.ts";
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

async function search(page: Page, value: string) {
  const toggle = page.getByRole("button", { name: "Search", exact: true });
  await toggle.focus();
  await toggle.press("Enter");
  const input = page.getByRole("searchbox");
  await expect(input).toBeFocused();
  await input.fill(value);
  return input;
}
const back = (page: Page) => page.getByRole("button", { name: "Back to proposals" });
const position = (page: Page) => page.locator(".pp-list-col").evaluate(el => [window.scrollY, el.scrollTop]);

test("direct number keeps matching memos and prioritizes the exact loaded strip without reading while typing", async ({ page }) => {
  await open(page, listPath("history"));
  await expect(page.getByTestId("s09-row-150")).toBeVisible();
  const input = await search(page, "123");
  await expect(page.getByTestId("s09-row-150")).toBeVisible();
  await expect(page.getByTestId("s09-direct")).toHaveCount(0);
  await input.press("Enter");
  await expect(page.getByTestId("s09-row-123")).toBeFocused();
  await input.fill("proposal #6");
  await expect(page.getByTestId("s09-row-150")).toBeVisible();
  await expect(page.getByTestId("s09-direct")).toHaveAccessibleName("Open proposal #6");
  await input.press("Enter");
  await expect(page.getByTestId("s09-direct")).toBeFocused();
  expect((await inspect(page)).details ?? []).not.toContain("6");
  expect((await inspect(page)).details ?? []).not.toContain("123");
  expect(page.url().endsWith(listPath("history"))).toBe(true);
  await page.getByTestId("s09-direct").press("Enter");
  await expect(page.getByTestId("s10")).toHaveAccessibleName("Proposal 6");
  expect((await inspect(page)).details?.filter(id => id === "6")).toEqual(["6"]);
  expect((await inspect(page)).requests?.every(cursor => cursor === null)).toBe(true);
  await page.goBack();
  await expect(page.getByTestId("s09-direct")).toBeFocused();
  await expect(input).toHaveValue("proposal #6");
  await expect(page.getByTestId("s09-row-150")).toBeVisible();
});

test("direct number opens a hidden row with explicit scope, preserving filters on both Back paths", async ({ page }) => {
  const selectors = "?tab=history&stage=cancelled&kind=Swap&vault=0";
  await open(page, listPath() + selectors);
  await expect(page.getByTestId("s09-no-matches")).toBeVisible();
  const input = await search(page, "#123");
  const jump = page.getByTestId("s09-direct");
  await expect(jump).toHaveAccessibleDescription(/Mainnet.*Outside this view/);
  await expect(jump).toHaveAttribute("href", detailPath("123") + selectors);
  for (const inApp of [true, false]) {
    await jump.press("Enter");
    await expect(page.getByTestId("s10")).toHaveAccessibleName("Proposal 123");
    if (inApp) await back(page).click();
    else await page.goBack();
    await expect(jump).toBeFocused();
    await expect(input).toHaveValue("#123");
    await expect(page.getByTestId("s09-filter-kind")).toHaveValue("Swap");
    await expect(page.getByTestId("s09-filter-stage")).toHaveValue("cancelled");
    await expect(page.getByTestId("s09-filter-vault")).toHaveValue("0");
    await expect(page.getByTestId("s09-row-123")).toHaveCount(0);
    expect(page.url().endsWith(listPath() + selectors)).toBe(true);
  }
  await expect(page.getByTestId("s09-earlier")).toBeVisible();
});

test("direct number yields to a loaded strip and restores the actual scrolled page on both Back paths", async ({ page }) => {
  await open(page, listPath("history"));
  const input = await search(page, "#1");
  await expect(page.getByTestId("s09-direct")).toBeVisible();
  await page.getByTestId("s09-earlier").click();
  await expect(page.getByTestId("s09-earlier-cursor")).toContainText("#51");
  await page.getByTestId("s09-earlier").click();
  const row = page.getByTestId("s09-row-1");
  await expect(row).toBeVisible();
  await expect(page.getByTestId("s09-direct")).toHaveCount(0);
  await input.fill("");
  await expect(page.getByTestId("s09-row-150")).toBeVisible();
  for (const inApp of [false, true]) {
    await row.evaluate(el => el.scrollIntoView({ block: "center", behavior: "instant" }));
    await row.focus();
    const offset = await position(page);
    expect(Math.max(...offset)).toBeGreaterThan(500);
    await row.press("Enter");
    await expect(page.getByTestId("s10")).toHaveAccessibleName("Proposal 1");
    if (inApp) await back(page).click();
    else await page.goBack();
    await expect(row).toBeFocused();
    await expect(row).toBeInViewport();
    await expect.poll(() => position(page)).toEqual(offset);
    await expect(page.getByTestId("s09-tab-history-count")).toHaveText("51");
  }
});

test("direct number rejects malformed input, distinguishes out-of-range reads and resets on network and squadron changes", async ({ page }) => {
  await open(page, listPath("history"));
  const input = await search(page, "Proposal #151");
  const jump = page.getByTestId("s09-direct");
  await expect(jump).toHaveAccessibleDescription(/Mainnet.*Last read through #150/);
  for (const invalid of ["0", "01", "#001", "1.00", "1e3", "18446744073709551616", "#5/sign", "Proposal #5 ?tab=x", "private memo 5", KEYS.director]) {
    await input.fill(invalid);
    await expect(jump).toHaveCount(0);
  }
  for (const malformed of ["#1\n2", "5" + " ".repeat(159) + "/sign", "1\n"]) {
    await input.fill("#5");
    await input.evaluate((field: HTMLInputElement, text) => {
      if (text === "1\n") field.setSelectionRange(1, 1);
      else field.select();
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", text);
      field.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }));
    }, malformed);
    await expect(jump).toHaveCount(0);
    await expect(input).toHaveValue("");
    await expect(page.getByRole("search")).toContainText("Paste one line");
  }
  await input.fill("#5");
  await expect(jump).toHaveAttribute("href", detailPath("5") + "?tab=history");
  expect((await inspect(page)).details?.some(id => id !== "150") ?? false).toBe(false);
  expect(await page.evaluate(() => JSON.stringify([history.state, localStorage, sessionStorage]))).not.toMatch(/private memo|#5\/sign/);
  await page.evaluate(key => {
    localStorage.setItem(key, JSON.stringify({ network: "devnet" }));
    dispatchEvent(new StorageEvent("storage", { key }));
  }, STORAGE_KEY);
  await expect(jump).toHaveCount(0);
  await search(page, "#5");
  await expect(jump).toHaveAccessibleDescription(/Devnet/);
  await navigate(page, `/s/${KEYS.director}/proposals?tab=history`);
  await expect(page.getByTestId("s09-row-23")).toBeVisible();
  await expect(jump).toHaveCount(0);
  await expect(page.getByRole("searchbox")).toHaveCount(0);
});

test("direct number cannot substitute another record, recovers in place and returns from missing reads", async ({ page }) => {
  await open(page, listPath(), { wrongIndex: true });
  const input = await search(page, "#6");
  const jump = page.getByTestId("s09-direct");
  await jump.click();
  const failure = page.getByTestId("s10-error");
  await expect(failure).toContainText("different proposal");
  await expect(page.getByTestId("s10-approve")).toHaveCount(0);
  await steer(page, { wrongIndex: false });
  await failure.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByTestId("s10")).toHaveAccessibleName("Proposal 6");
  await back(page).click();
  await expect(jump).toBeFocused();
  await input.fill("#900");
  await jump.click();
  await expect(failure).toBeVisible({ timeout: 20_000 });
  await expect(failure.getByRole("button", { name: "Try again" })).toBeVisible();
  await expect(page.getByTestId("s10-dock")).toHaveCount(0);
  await back(page).click();
  await expect(jump).toBeFocused();
  await expect(input).toHaveValue("#900");
});

test("direct number entry without a known inbox origin returns to a safe list instead of reviving arbitrary history", async ({ page }) => {
  const at = detailPath("1") + "?tab=history&kind=Swap&vault=0&untrusted=discard";
  await open(page, at);
  await expect(page.getByTestId("s10")).toHaveAccessibleName("Proposal 1");
  await back(page).click();
  const list = listPath("history") + "&kind=Swap&vault=0";
  expect(page.url().endsWith(list)).toBe(true);
  const activity = listPath().replace("/proposals", "/activity");
  await page.evaluate(({ activity, at }) => {
    history.pushState(null, "", activity);
    history.pushState({ osPrev: activity }, "", at);
    dispatchEvent(new PopStateEvent("popstate"));
  }, { activity, at });
  await expect(page.getByTestId("s10")).toHaveAccessibleName("Proposal 1");
  await back(page).click();
  expect(page.url().endsWith(list)).toBe(true);
  await page.goBack();
  expect(page.url().endsWith(activity)).toBe(true);
});

for (const index of ["9007199254740993", "18446744073709551615"]) {
  test("direct number reads exact " + index + " when the general list is denied", async ({ page }) => {
    if (index.length === 20 && test.info().project.name === "390") await page.setViewportSize({ width: 320, height: 700 });
    await open(page, listPath("history"), { extraIndex: index, error: true, completeError: true });
    await expect(page.getByTestId("s09-error")).toBeVisible({ timeout: 20_000 });
    const input = await search(page, index);
    const jump = page.getByTestId("s09-direct");
    await expect(jump).toHaveAttribute("href", detailPath(index) + "?tab=history");
    await expect(jump).toHaveAccessibleDescription(/Mainnet.*separately/);
    await expect(jump).toBeInViewport();
    expect((await jump.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await input.press("Enter");
    await expect(jump).toBeFocused();
    await jump.press("Enter");
    await expect(page.getByTestId("s10")).toHaveAccessibleName("Proposal " + index);
    expect((await inspect(page)).details?.filter(id => id === index)).toEqual([index]);
    await back(page).click();
    await expect(jump).toBeFocused();
    await expect(input).toHaveValue(index);
    await expect(page.getByTestId("s09-error")).toBeVisible();
  });
}
