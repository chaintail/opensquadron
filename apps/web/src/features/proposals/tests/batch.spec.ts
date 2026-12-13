import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { GENESIS_HASH } from "../../../app/cluster.ts";
import { STORAGE_KEY } from "../../../app/settings.ts";
import { KEYS, PINNED_NOW, WALLET_NAME, detailPath, injectWallet, injectWatch, urlFor } from "./support.ts";
import { geometry } from "./geometry.ts";
import type { BatchSteering } from "./batchFixture.ts";

type Harness = { batchFixture: BatchSteering };
async function open(page: Page, state: BatchSteering = {}, watch = false, clock = false) {
  await page.context().route("**/*", route =>
    new URL(route.request().url()).hostname === "127.0.0.1" ? route.continue() : route.abort());
  if (clock) await page.clock.install({ time: PINNED_NOW });
  else await page.clock.setFixedTime(PINNED_NOW);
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
async function noPositiveActions(page: Page) {
  for (const id of ["s10-dock", "s10-approve", "s10-execute", "s10-approve-execute", "s10-approve-anyway", "s10-sim-tag",
    "s10-share", "s10-amount", "s10-actions", "s10-raw-toggle"]) await expect(page.getByTestId(id)).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.dataset.walletRequested)).toBeUndefined();
}
async function noActions(page: Page) {
  await noPositiveActions(page);
  await expect(page.getByTestId(/^s10-(cancel|reject)$/)).toHaveCount(0);
}
test.afterEach(async ({ page }) => {
  if (await page.getByTestId("s10-batch").count()) await noPositiveActions(page);
  expect(await page.evaluate(() => document.documentElement.dataset.walletRequested)).toBeUndefined();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
});

const item = (page: Page, n: number) => page.getByTestId("s10-batch-item-" + n);
const state = (page: Page, n: number) => page.getByTestId("s10-batch-item-" + n + "-status");

test("batch ordered items disclose exact amounts and raw keys without any approval or execution path", async ({ page }) => {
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
  await noPositiveActions(page);
  await expect(page.getByTestId("s10-cancel")).toBeEnabled();
  await expect(page.getByTestId("s10-reject")).toHaveCount(0);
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
  await expect(page.getByTestId("s10-batch-progress")).toHaveCount(0);
  await expect(page.getByTestId("s10-batch")).toContainText("Progress is unavailable");
  await expect(page.getByTestId("s10-cancel")).toBeEnabled();
  await page.getByLabel("Item number").fill("8");
  await page.getByTestId("s10-batch-find").click();
  await expect(item(page, 8).locator("h3")).toBeFocused();
  await change(page, { itemMismatch: 6 });
  await page.getByTestId("s10-batch-refresh").click();
  await expect(error).toContainText("couldn’t be verified");
  await noActions(page);
  await expect(page.locator(".pd-item")).toHaveCount(0);
  await change(page, { itemMismatch: 0, missing: 0 });
  await page.getByTestId("s10-batch-refresh").click();
  await expect(item(page, 6)).toBeVisible();
});

test("batch changed evidence blocks the entire group and retry refreshes proposal and progress", async ({ page }) => {
  await open(page, { changedDuringRead: true });
  const error = page.getByTestId("s10-batch-error");
  await expect(error).toContainText("batch changed");
  await noActions(page);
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
  await noActions(page);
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
  await noActions(page);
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
  await noActions(page);
  await expect(page.locator(".pd-batch summary, .pd-batch nav, .pd-item")).toHaveCount(0);
});

test("batch stale vote remains read only", async ({ page }) => {
  await open(page, { status: "active", stale: true, executed: 0, size: 2 });
  await expect(page.getByTestId("s10")).toContainText("Voting is closed");
  await noActions(page);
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
  await noActions(page);
});

test("batch disagreement on the proposal starts no item request", async ({ page }) => {
  await open(page, { disagreement: true });
  await expect(page.getByTestId("s10-batch")).toContainText("proposal reads disagree");
  await noActions(page);
  await expect(page.locator(".pd-item")).toHaveCount(0);
  expect((await current(page)).requests).toBeUndefined();
  await change(page, { disagreement: false, listDisagreement: true });
  await page.getByTestId("s10-batch-refresh").click();
  await expect(page.getByTestId("s10-cached")).toContainText("could not be verified");
  await noActions(page);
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
// Stop exactly at the in-app route boundary. These controls cannot reach a
// real signer or obtain a fake signature even if the signing feature changes.
async function review(page: Page, action: "reject" | "cancel", touch: boolean) {
  const button = page.getByTestId("s10-" + action);
  await noPositiveActions(page);
  await expect(page.getByTestId(action === "cancel" ? "s10-reject" : "s10-cancel")).toHaveCount(0);
  await expect(button).toHaveAccessibleName(action === "cancel" ? "Vote to cancel" : "Reject");
  await expect(button).toHaveAccessibleDescription(action === "cancel" ? /until cancellation is confirmed/ : /whole batch/);
  await expect(button).toBeEnabled();
  await expect(button).toHaveCount(1);
  expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await page.evaluate(() => {
    const push = history.pushState.bind(history);
    history.pushState = (data, title, url) => {
      if (String(url).includes("/sign/")) {
        document.documentElement.dataset.batchRoute = String(url);
        return;
      }
      push(data, title, url);
    };
  });
  if (touch) await button.tap();
  else {
    await button.focus();
    await expect(button).toBeFocused();
    await button.press("Enter");
  }
  await expect(page.locator("html")).toHaveAttribute("data-batch-route", detailPath("5") + "/sign/" + action);
  await expect(page.getByTestId("s10-batch")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.dataset.walletRequested)).toBeUndefined();
}

test("batch rejection replaces an approval on the parent even when a different item is open", async ({ page }, info) => {
  await open(page, { status: "active", size: 7, executed: 0, approved: [KEYS.controller] });
  const vote = page.getByTestId("s10-batch-vote");
  await expect(vote).toContainText("0 of 2 votes to reject");
  await expect(vote).toContainText("Rejecting replaces your approval.");
  await page.getByTestId("s10-batch-next").click();
  await item(page, 7).locator("summary").press("Enter");
  await expect(item(page, 7).locator(".pd-raw")).toBeVisible();
  await review(page, "reject", info.project.name === "390");
  expect((await current(page)).requests).toEqual([1, 6]);
});

test("batch cancellation after a settings change identifies retained votes and remaining items", async ({ page }, info) => {
  await page.setViewportSize({ width: info.project.name === "390" ? 320 : 1280, height: 800 });
  await open(page, { stale: true, executed: 3, size: 7, formerVoter: true,
    cancellations: [KEYS.director, "11111111111111111111111111111111"] });
  const vote = page.getByTestId("s10-batch-vote");
  await expect(page.getByTestId("s10-batch-progress")).toContainText("3 of 7 executed.");
  await expect(vote).toContainText("1 of 2 votes to cancel");
  await expect(vote).toContainText("excludes former members");
  await expect(vote).toContainText("even if they no longer have Vote");
  await expect(vote).toContainText("can’t undo earlier executions");
  await review(page, "cancel", info.project.name === "390");
});

test("batch vote review can recheck a known parent after missing item 6 without showing old progress", async ({ page }, info) => {
  await open(page, { executed: 3, size: 7, missing: 6 });
  await page.getByTestId("s10-batch-next").click();
  await expect(page.getByTestId("s10-batch-error")).toContainText("missing or closed");
  await expect(page.getByTestId("s10-batch-progress")).toHaveCount(0);
  await expect(page.getByTestId("s10-batch-vote")).not.toContainText(/3 of 7|item 6|next in order/i);
  await review(page, "cancel", info.project.name === "390");
});

for (const status of ["active", "approved"] as const) {
  test("batch repeated " + status + " ballot cannot be submitted", async ({ page }) => {
    const cancel = status === "approved";
    await open(page, cancel ? { cancellations: [KEYS.controller] }
      : { status, executed: 0, rejected: [KEYS.controller] });
    await expect(page.getByTestId("s10-batch-vote")).toContainText(cancel ? "You voted to cancel." : "You rejected this batch.");
    await noActions(page);
  });
}

for (const role of ["agent", "nonvoter", "removed", "watch"] as const) {
  test("batch blocked for " + role, async ({ page }) => {
    await open(page, role === "watch" ? {} : { role }, role === "watch");
    await expect(page.getByTestId("s10-batch-progress")).toContainText("7 of 12 executed.");
    await noActions(page);
  });
}

test("batch voter cannot act on disputed parent or member data and refresh recovers", async ({ page }) => {
  await open(page);
  await expect(page.getByTestId("s10-cancel")).toBeEnabled();
  await change(page, { disagreement: true });
  await page.getByTestId("s10-batch-refresh").click();
  await expect(page.getByTestId("s10-batch")).toContainText("proposal reads disagree");
  await noActions(page);
  await change(page, { disagreement: false, missingProof: true });
  await page.getByTestId("s10-batch-refresh").click();
  await expect(page.getByTestId("s10-batch-error")).toBeVisible();
  await noActions(page);
  await change(page, { missingProof: false });
  await page.getByTestId("s10-batch-refresh").click();
  await expect(page.getByTestId("s10-cancel")).toBeEnabled();
  await change(page, { listDisagreement: true });
  await page.getByTestId("s10-batch-refresh").click();
  await expect(page.getByTestId("s10-cached")).toBeVisible();
  await noActions(page);
  await change(page, { listDisagreement: false });
  await page.getByTestId("s10-cached").getByRole("button").click();
  await expect(page.getByTestId("s10-cancel")).toBeEnabled();
  await change(page, { headerFailure: true });
  await page.getByTestId("s10-batch-refresh").click();
  await expect(page.getByTestId("s10-cached")).toBeVisible();
  await noActions(page);
});

test("batch an expired proposal read needs a refresh before another ballot review", async ({ page }) => {
  await open(page, {}, false, true);
  await expect(page.getByTestId("s10-cancel")).toBeEnabled();
  await page.clock.fastForward(16_000);
  await expect(page.getByTestId("s10-batch-expired")).toContainText("Refresh the batch");
  await noActions(page);
  await page.getByTestId("s10-batch-refresh").click();
  await expect(page.getByTestId("s10-cancel")).toBeEnabled();
});
test("batch a missing parent or changed header cannot reuse an earlier missing-item ballot", async ({ page }) => {
  await open(page, { missing: 1 });
  await expect(page.getByTestId("s10-cancel")).toBeEnabled();
  for (const changeTo of [{ changedDuringRead: true }, { changedDuringRead: false, parentMissingDuringPage: true }]) {
    await change(page, changeTo);
    await page.getByTestId("s10-batch-refresh").click();
    await expect(page.getByTestId("s10-batch-error")).toBeVisible();
    await expect(page.getByTestId("s10-batch-progress")).toHaveCount(0);
    await expect(page.getByTestId("s10-batch-vote")).toHaveCount(0);
    await noActions(page);
  }
  await change(page, { parentMissingDuringPage: false });
  await page.getByTestId("s10-batch-refresh").click();
  await expect(page.getByTestId("s10-cancel")).toBeEnabled();
});
for (const mode of ["day", "night"] as const) {
  test(`batch vote geometry, contrast and touch controls in ${mode} mode`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: mode === "day" ? "light" : "dark", reducedMotion: "reduce" });
    await recordProviders(page);
    await open(page, { stale: true, size: 7, executed: 3, cancellations: [KEYS.director] });
    await expect(page.getByTestId("s10-cancel")).toBeVisible();
    await geometry(page, mode, "batch");
    await prepareFile(page).click();
    await expect(preview(page)).toBeVisible();
    await geometry(page, mode, "record");
  });
}

test("batch an empty approval never offers a vote with no items left to stop", async ({ page }) => {
  await open(page, { status: "approved", size: 0, executed: 0 });
  await expect(page.getByTestId("s10-batch-empty")).toBeVisible();
  await noActions(page);
});

const prepareFile = (page: Page) => page.getByTestId("s10-batch-prepare");
const saveFile = (page: Page) => page.getByTestId("s10-batch-download");
const preview = (page: Page) => page.getByTestId("s10-batch-text");
const record = (page: Page) => page.getByTestId("s10-batch-record");

async function recordProviders(page: Page) {
  const result = { genesis: [] as string[], wrong: false, downloads: 0 };
  page.on("download", () => { result.downloads++; });
  await page.addInitScript(key => {
    localStorage.setItem(key, JSON.stringify({
      network: "mainnet-beta", rpcPrimary: "https://one.invalid/private", rpcSecondary: "https://two.invalid/hidden",
    }));
  }, STORAGE_KEY);
  await page.route(/^https:\/\/(one|two)\.invalid\//, async route => {
    const request = route.request();
    const headers = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "POST" };
    if (request.method() === "OPTIONS") return route.fulfill({ headers, status: 204 });
    const host = new URL(request.url()).host;
    const sent = await request.allHeaders();
    expect(Boolean(sent.cookie || sent.referer || sent.authorization)).toBe(false);
    expect(request.method()).toBe("POST");
    const { method, id } = request.postDataJSON();
    expect(method).toBe("getGenesisHash");
    result.genesis.push(host);
    const chain = result.wrong && host === "two.invalid" ? "devnet" : "mainnet-beta";
    return route.fulfill({ headers, json: { jsonrpc: "2.0", id, result: GENESIS_HASH[chain] } });
  });
  return result;
}

test("batch record keyboard preview and delayed download keep exact terms without renewing any vote", async ({ page }) => {
  const checks = await recordProviders(page);
  await open(page, { size: 7, executed: 3 }, false, true);
  await expect(prepareFile(page)).toHaveAccessibleName("Prepare record for items 1–5");
  expect(checks.genesis).toHaveLength(0);
  expect(checks.downloads).toBe(0);
  const started = (await current(page)).requests!.length;
  await prepareFile(page).press("Enter");
  await expect(preview(page)).toBeVisible();
  await expect(record(page).getByText("Local record · items 1–5 of 7")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(preview(page)).toBeFocused();
  const text = (await preview(page).textContent())!;
  expect(text).toContain("Checked items 1–5 of 7 only");
  expect(text).toContain("Instructions outside this check · 6–7");
  expect(text).toContain("Item 4 is next in order");
  expect(text).toContain("12.345678 USDC (12345678 raw, 6 decimals)");
  expect(text).toContain("Unknown instruction");
  expect(text).toContain("Raw instructions unavailable");
  expect(text).not.toMatch(/FORGED|one\.invalid|two\.invalid|https?:|\/sign/);
  expect(checks.genesis.sort()).toEqual(["one.invalid", "two.invalid"]);
  expect(checks.downloads).toBe(0);
  await page.clock.fastForward(20_000);
  await expect(record(page)).toContainText("earlier observation");
  await expect(page.getByTestId("s10-batch-expired")).toBeVisible();
  await change(page, { slot: 142 });
  const saved = page.waitForEvent("download");
  await saveFile(page).press("Enter");
  const file = await saved;
  expect(file.suggestedFilename()).toBe("batch-mainnet-beta-5-items-1-5.txt");
  expect(await readFile(await file.path(), "utf8")).toBe(text);
  await expect(preview(page)).toHaveText(text);
  expect(checks.genesis.sort()).toEqual(["one.invalid", "one.invalid", "two.invalid", "two.invalid"]);
  expect((await current(page)).requests?.slice(started)).toEqual([1, 1]);
  await expect(page.getByTestId("s10-batch-expired")).toBeVisible();
  await noActions(page);
  await record(page).getByRole("button", { name: "Close record" }).press("Enter");
  await expect(prepareFile(page)).toBeFocused();
  await expect(preview(page)).toHaveCount(0);
});

test("batch record signed-out cancellation stays local, page-specific and readable at narrow widths", async ({ page }) => {
  if (test.info().project.name === "390") await page.setViewportSize({ width: 320, height: 760 });
  const checks = await recordProviders(page);
  await open(page, { size: 7, executed: 3, status: "cancelled" }, true);
  await prepareFile(page).click();
  await expect(preview(page)).toContainText("Cancellation stopped later items. Earlier executions still stand.");
  await expect(preview(page)).toContainText("3 of 7 executed · 4 unexecuted");
  expect(await preview(page).evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(2);
  await page.getByTestId("s10-batch-next").click();
  await expect(prepareFile(page)).toHaveText("Prepare record for items 6–7");
  await expect(preview(page)).toHaveCount(0);
  await prepareFile(page).click();
  await expect(preview(page)).toContainText("Checked items 6–7 of 7 only");
  await expect(preview(page)).toContainText("Item 7 · Not executed");
  await expect(preview(page)).not.toContainText("Item 3 ·");
  await expect(page.getByTestId("s10-batch-outstanding")).toHaveCount(0);
  await noActions(page);
  expect(checks.downloads).toBe(0);
});

test("batch record a newer child or wrong genesis withdraws the file until a fresh review", async ({ page }) => {
  const checks = await recordProviders(page);
  await open(page, { size: 5, executed: 3 });
  await page.getByTestId("s10-batch-outstanding").click();
  await expect(item(page, 4).getByRole("heading")).toBeFocused();
  await prepareFile(page).click();
  await expect(preview(page)).toBeVisible();
  await change(page, { alteredItem: 2 });
  await saveFile(page).click();
  await expect(record(page).getByRole("alert")).toContainText("group changed");
  await expect(preview(page)).toHaveCount(0);
  await prepareFile(page).click();
  await expect(preview(page)).toContainText("e".repeat(64));
  checks.wrong = true;
  const reads = (await current(page)).requests;
  await saveFile(page).click();
  await expect(record(page).getByRole("alert")).toContainText("network");
  await expect(preview(page)).toHaveCount(0);
  await expect(saveFile(page)).toHaveCount(0);
  expect((await current(page)).requests).toEqual(reads);
  expect(checks.downloads).toBe(0);
});

for (const [situation, update] of [
  ["parent change", { changedDuringRead: true, executed: 4 }], ["status change", { revisedStatus: "cancelled" }],
  ["disputed item", { itemMismatch: 1 }], ["lost item", { missing: 1 }],
] as const) {
  test("batch record rechecking a " + situation + " hides the old group and stops download", async ({ page }) => {
    const checks = await recordProviders(page);
    await open(page, { size: 7, executed: 3 });
    await prepareFile(page).click();
    await expect(preview(page)).toBeVisible();
    await change(page, update);
    await saveFile(page).click();
    await expect(page.getByTestId("s10-batch-error")).toBeVisible();
    await expect(record(page)).toHaveCount(0);
    await expect(page.getByTestId("s10-batch-progress")).toHaveCount(0);
    await expect(page.locator(".pd-item")).toHaveCount(0);
    expect(checks.downloads).toBe(0);
  });
}

test("batch record a delayed download cannot survive navigation or an account read after unmount", async ({ page }) => {
  const checks = await recordProviders(page);
  await open(page, { size: 7, executed: 3 });
  await prepareFile(page).click();
  await expect(preview(page)).toBeVisible();
  await change(page, { delay: 1 });
  await saveFile(page).click();
  await expect(page.getByTestId("s10-batch-loading")).toBeVisible();
  await expect(preview(page)).toHaveCount(0);
  await page.evaluate(path => {
    history.pushState(null, "", path);
    dispatchEvent(new PopStateEvent("popstate"));
  }, detailPath("3"));
  await expect(page.getByTestId("s10-decided")).toBeVisible();
  await expect.poll(async () => (await current(page)).cancelled).toBeGreaterThan(0);
  await page.evaluate(() => window.dispatchEvent(new Event("release-batch")));
  await expect(record(page)).toHaveCount(0);
  expect(checks.downloads).toBe(0);
});

test("batch record a slow download check expires and a network change discards the preview", async ({ page }) => {
  const checks = await recordProviders(page);
  await open(page, { size: 7, executed: 7, status: "executed" }, false, true);
  await prepareFile(page).click();
  await expect(preview(page)).toContainText("Every item executed.");
  await change(page, { delay: 1 });
  await saveFile(page).click();
  await expect(page.getByTestId("s10-batch-loading")).toBeVisible();
  await page.clock.fastForward(20_000);
  await change(page, { delay: 0 });
  await page.evaluate(() => window.dispatchEvent(new Event("release-batch")));
  await expect(record(page).getByRole("alert")).toContainText("expired");
  await expect(preview(page)).toHaveCount(0);
  await prepareFile(page).click();
  await expect(preview(page)).toBeVisible();
  await page.evaluate(key => {
    localStorage.setItem(key, JSON.stringify({ network: "devnet" }));
    dispatchEvent(new StorageEvent("storage", { key }));
  }, STORAGE_KEY);
  await expect(preview(page)).toHaveCount(0);
  await expect(saveFile(page)).toHaveCount(0);
  expect(checks.downloads).toBe(0);
});
