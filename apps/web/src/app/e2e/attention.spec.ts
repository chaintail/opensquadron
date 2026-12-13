import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { vaultKey } from "../../data/live/vaults.ts";
import { FIXTURE_MULTISIG } from "../../data/fixture/index.ts";
import { connectWallet, go } from "../../features/connect/e2e/harness/open.ts";
import { STORAGE_KEY } from "../settings.ts";
import { WALLET_KEY, walletScript } from "../../features/connect/e2e/harness/wallet.ts";
import type { Outcome, Role } from "./queueProvider.ts";

const root = "/s/" + FIXTURE_MULTISIG;
const queue = root + "/proposals";
const link = (page: Page) => page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: /^Proposals\b/ });
const reads = (page: Page) => page.evaluate(() => {
  const { decisions, history, full } = window.__queue;
  return { decisions, history, full };
});
const one = /1 proposal needs your attention/;
const denied = "Proposals, personal count unavailable";

async function start(page: Page, outcome: Outcome, role: Role = "voter", signedIn = true) {
  await page.route(/^https?:\/\/(?!localhost[:/]|127\.0\.0\.1[:/])/, route => route.abort());
  await page.route(/\/src\/app\/devProvider\.ts(\?.*)?$/, route => route.fulfill({
    contentType: "text/javascript", body: 'export { createDevProvider } from "/src/app/e2e/queueProvider.ts";',
  }));
  await page.addInitScript(walletScript(["Phantom"]));
  await page.addInitScript(initial => {
    window.__queue = { ...initial, decisions: 0, full: 0, history: [] };
  }, { role, outcome });
  await page.goto("/connect");
  if (signedIn) await connectWallet(page);
  await go(page, root + "/assets");
  await expect(link(page)).toBeVisible();
}

test("one verified decision opens the real partial inbox with no whole archive read @compact", async ({ page }) => {
  await start(page, "one");
  await expect(link(page)).toHaveAccessibleName(one);
  expect(await reads(page)).toEqual({ decisions: 1, history: [], full: 0 });
  await link(page).click();
  await expect(page.getByTestId("s09-earlier")).toBeVisible();
  await expect(page.getByTestId("s09-earlier-scope")).toContainText("Older proposals may still need");
  expect(await reads(page)).toEqual({ decisions: 1, history: [null], full: 0 });
});

test("a disconnected inbox preserves the page while marking the personal count paused", async ({ page }) => {
  await start(page, "one");
  await expect(link(page)).toHaveAccessibleName(one);
  await link(page).click();
  const earlier = page.getByTestId("s09-earlier");
  await expect(earlier).toBeVisible();
  // On desktop the first row also loads deferred detail panels. Disconnect
  // after those arrive to exercise a loaded inbox, not a failed page import.
  if (page.viewportSize()!.width >= 1280) await expect(page.getByTestId("s10-title")).toBeVisible();
  await page.context().setOffline(true);
  await expect(link(page)).toHaveAccessibleName(/personal count paused/);
  await expect(page.getByTestId("queue-status")).toHaveCount(0);
  const notice = page.getByTestId("read-continuity");
  await expect(notice.getByRole("status")).toContainText("out of date");
  await expect(earlier).toBeVisible();
  await page.context().setOffline(false);
  await notice.getByRole("button", { name: "Refresh data" }).click();
  await expect(notice).toHaveCount(0);
  await expect(link(page)).toHaveAccessibleName(one);
  await expect(earlier).toBeVisible();
  expect(await reads(page)).toEqual({ decisions: 2, history: [null, null], full: 0 });
});

test("an unavailable count still opens earlier proposals by keyboard @compact", async ({ page }) => {
  await start(page, "denied");
  await expect.poll(async () => (await reads(page)).decisions).toBe(3);
  await expect(link(page)).toHaveAccessibleName(denied, { timeout: 1500 });
  await link(page).focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(url => url.pathname === queue);
  await page.getByTestId("s09-earlier").click();
  await expect(page.getByTestId("s09-earlier")).toHaveCount(0);
  await expect(link(page)).toHaveAccessibleName(denied);
  expect(await reads(page)).toEqual({ decisions: 3, history: [null, "5"], full: 0 });
});

const zero = "Proposals, no proposals need your attention";
const retrying = "Proposals, retrying your personal count";
const setOutcome = (page: Page, next: Outcome) => page.evaluate(result => {
  window.__queue.outcome = result;
  window.__queue.resolve?.();
}, next);

async function checkLink(page: Page, expected: string) {
  const nav = link(page);
  await expect(nav).toHaveAttribute("href", queue);
  const badge = nav.locator("[data-state]");
  await expect(badge).toHaveText(expected);
  await expect(badge).toBeInViewport({ ratio: 1 });
  expect(await nav.evaluate(node => {
    const box = node.getBoundingClientRect();
    const marker = node.querySelector("[data-state]")!;
    const bounds = marker.getBoundingClientRect();
    return {
      target: box.width >= 44 && box.height >= 44,
      contained: bounds.x >= box.x && bounds.right <= box.right && bounds.y >= box.y && bounds.bottom <= box.bottom,
      fits: marker.scrollWidth <= marker.clientWidth + 1 && node.scrollWidth <= node.clientWidth + 1,
    };
  })).toEqual({ target: true, contained: true, fits: true });
}

test("the count alone can be retried from the inbox without paging, duplicate requests or lost focus @compact", async ({ page }) => {
  await start(page, "denied");
  await expect(link(page)).toHaveAccessibleName(denied);
  await checkLink(page, page.viewportSize()!.width < 1100 ? "?" : "Unavailable");
  await expect(page.getByTestId("queue-status")).toHaveCount(0);
  await link(page).click();
  const status = page.getByTestId("queue-status");
  await expect(status.getByRole("status")).toContainText("Couldn’t count");
  await expect(status).not.toContainText("private diagnostic");
  await expect(page.getByTestId("s09-earlier")).toBeVisible();
  await checkLink(page, page.viewportSize()!.width < 1100 ? "?" : "Unavailable");
  await setOutcome(page, "waiting");
  const retry = status.getByRole("button", { name: "Retry count" });
  await retry.focus();
  await expect(retry).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(link(page)).toHaveAccessibleName(retrying);
  await expect(retry).toBeDisabled();
  await page.keyboard.press("Enter");
  await setOutcome(page, "one");
  await expect(link(page)).toHaveAccessibleName(one);
  await expect(page.getByRole("main")).toBeFocused();
  await expect(status).toHaveCount(0);
  await checkLink(page, "1");
  expect(await reads(page)).toEqual({ decisions: 4, history: [null], full: 0 });
});

test("a refresh retains the last count until the first failure, then recovers to a verified zero", async ({ page }) => {
  await start(page, "one");
  await expect(link(page)).toHaveAccessibleName(one);
  await page.clock.install();
  await page.clock.fastForward(16_000);
  await setOutcome(page, "waiting");
  await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
  await expect(link(page)).toHaveAccessibleName(/1 proposal needs your attention, refreshing/);
  await setOutcome(page, "denied");
  await expect(link(page)).toHaveAccessibleName(retrying);
  await expect(link(page)).not.toContainText("1");
  await expect(link(page)).toHaveAccessibleName(denied);
  await setOutcome(page, "zero");
  await page.clock.fastForward(8_100);
  await expect(link(page)).toHaveAccessibleName(zero);
  await expect(link(page).locator("[data-state]")).toHaveCount(0);
  expect(await reads(page)).toEqual({ decisions: 5, history: [], full: 0 });
});

test("a rate-limited personal count explains the wait and respects Retry-After", async ({ page }) => {
  await page.clock.install();
  await start(page, "busy");
  await expect(link(page)).toHaveAccessibleName(retrying);
  await link(page).click();
  const status = page.getByTestId("queue-status");
  await expect(status).toContainText("The server is busy.");
  await expect(status).toContainText("Retrying in");
  const retry = status.getByRole("button", { name: "Retry count" });
  await expect(retry).toBeDisabled();
  await expect(page.getByTestId("s09-earlier")).toBeVisible();
  expect(await reads(page), "initial list").toEqual({ decisions: 1, history: [null], full: 0 });
  for (const expected of [2, 3]) {
    await page.clock.fastForward(4_100);
    await expect.poll(async () => (await reads(page)).decisions).toBe(expected);
    expect(await reads(page), "while waiting").toEqual({ decisions: expected, history: [null], full: 0 });
  }
  await expect(link(page)).toHaveAccessibleName(denied);
  await expect(status).toContainText("Try again in");
  await expect(retry).toBeDisabled();
  await retry.focus();
  await expect(retry).toBeFocused();
  await page.keyboard.press("Enter");
  await setOutcome(page, "one");
  await page.clock.fastForward(2_000);
  expect(await reads(page)).toEqual({ decisions: 3, history: [null], full: 0 });
  await page.clock.fastForward(3_100);
  await expect(link(page)).toHaveAccessibleName(one);
  await expect(status).toHaveCount(0);
  expect(await reads(page)).toEqual({ decisions: 4, history: [null], full: 0 });
});

for (const identity of ["anonymous", "watch", "outside", "creator"] as const) {
  test(`${identity} opens proposals with no personal count or strict reads`, async ({ page }) => {
    if (identity === "watch") await page.addInitScript(key => localStorage.setItem("opensquadron.watch.v1", key), WALLET_KEY);
    const visitor = identity === "anonymous" || identity === "watch";
    await start(page, "denied", visitor ? "voter" : identity, !visitor);
    await link(page).click();
    await expect(page.getByTestId("s09-earlier")).toBeVisible();
    await expect(link(page)).toHaveAccessibleName("Proposals");
    await expect(page.getByTestId("queue-status")).toHaveCount(0);
    expect(await reads(page)).toEqual({ decisions: 0, history: [null], full: 0 });
  });
}

test("switching network or account drops a pending count and a linked read never opens the queue", async ({ page }) => {
  await start(page, "waiting");
  await expect(link(page)).toHaveAccessibleName("Proposals, checking your personal count");
  await page.evaluate(key => {
    window.__queue.outcome = "zero";
    localStorage.setItem(key, JSON.stringify({ network: "devnet" }));
    window.dispatchEvent(new StorageEvent("storage", { key }));
  }, STORAGE_KEY);
  await expect(link(page)).toHaveAccessibleName(zero);
  await setOutcome(page, "denied");
  await go(page, queue + "/5?review=nested");
  await expect(page.getByTestId("s10-linked-page")).toBeVisible();
  await expect(link(page)).toHaveCount(0);
  await go(page, root + "/assets");
  await expect(link(page)).toHaveAccessibleName(zero);
  await page.evaluate(() => window.__changeKey.Phantom!());
  await expect(link(page)).toHaveAccessibleName("Proposals");
  expect(await reads(page)).toEqual({ decisions: 2, history: [], full: 0 });
});

test("a vault update removes a lost voting role, and another squadron reads its own count", async ({ page }) => {
  await start(page, "denied");
  await expect(link(page)).toHaveAccessibleName(denied);
  await link(page).click();
  await expect(page.getByTestId("s09-earlier")).toBeVisible();
  await page.evaluate(key => {
    window.__queue.role = "creator";
    window.dispatchEvent(new StorageEvent("storage", { key, storageArea: localStorage }));
  }, vaultKey({ network: "mainnet-beta", multisig: FIXTURE_MULTISIG }));
  await expect(link(page)).toHaveAccessibleName("Proposals");
  await expect(page.getByTestId("queue-status")).toHaveCount(0);
  expect(await reads(page)).toEqual({ decisions: 3, history: [null], full: 0 });
  await page.evaluate(() => {
    window.__queue.role = "voter";
    window.__queue.outcome = "zero";
  });
  await go(page, "/s/4Nd1mBQtrMJVYVfKGmTKgSdVSLX5oiGYJs6uHCsLC6dQ/proposals");
  await expect(link(page)).toHaveAccessibleName(zero);
  await expect(page.getByTestId("s09-earlier")).toBeVisible();
  expect(await reads(page)).toEqual({ decisions: 4, history: [null, null], full: 0 });
});
