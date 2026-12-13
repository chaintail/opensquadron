import { expect, test, type Page } from "@playwright/test";
import { connectWallet, go, open } from "../../connect/e2e/harness/open.ts";
import { THIRD } from "../../create/e2e/constants.ts";
import { creation, creationRequests, founder, receiptKey, returning, reviewCreation, savedReceipt, settingsKey } from "./creation.ts";

const roster = "/squadrons";
const recovery = (page: Page) => page.getByTestId("s03-resume-create");

test("an unlisted founder returns in a fresh tab without knowing the address", async ({ page, context, isMobile }) => {
  await open(page, roster, { scenario: { list: "empty" }, storage: returning });
  await expect(page.getByTestId("s03-empty")).toBeVisible();
  await expect(recovery(page)).toHaveCount(0);
  const tab = await context.newPage();
  await page.close();
  const requests = creationRequests(tab);
  await open(tab, roster, { ...founder, scenario: { list: "empty" } });
  await expect(recovery(tab)).toBeVisible();
  await expect(tab.getByTestId("s03-empty-create")).toHaveCount(0);
  await expect(tab.getByTestId("s03-list")).toHaveCount(0);
  expect(requests).toEqual([]);
  await reviewCreation(tab, recovery(tab), tab.getByTestId("s03-saved"), isMobile);
});

test("the same watched key never reveals a receipt, and changing accounts retires the old link", async ({ page }) => {
  await open(page, roster, { ...founder, storage: { [receiptKey]: savedReceipt, "opensquadron.watch.v1": creation.creator } });
  await expect(page.getByTestId("s03-list")).toBeVisible();
  await expect(recovery(page)).toHaveCount(0);
  await connectWallet(page);
  await go(page, roster);
  await expect(recovery(page)).toBeVisible();
  await expect(page.getByTestId("s03-list")).toBeVisible();
  await page.evaluate(() => window.__changeKey.Phantom!());
  await expect(recovery(page)).toHaveCount(0);
  expect(await page.evaluate(key => localStorage.getItem(key), receiptKey)).toBe(savedReceipt);
});

test("a rapid disconnect ends receipt visibility before the adapter updates", async ({ page }) => {
  await open(page, roster, { ...founder, scenario: { list: "never" }, storage: returning });
  await expect(page.getByTestId("s03-loading")).toBeVisible();
  await expect(recovery(page)).toBeVisible();
  await page.evaluate(() => window.__cycleAccount.Phantom!());
  await expect(recovery(page)).toHaveCount(0);
});

test("only a matching wallet, network and derived address survive refreshes", async ({ page, context }) => {
  const tab = await context.newPage();
  await open(page, roster, { ...founder, storage: returning, scenario: { list: "error" } });
  await expect(recovery(page)).toBeVisible();
  const url = new URL("/receipt-tab", page.url()).href;
  await tab.route(url, route => route.fulfill({ contentType: "text/html", body: "<title>Receipt test</title>" }));
  await tab.goto(url);
  const write = (key: string, value: string) => tab.evaluate(({ key, value }) => localStorage.setItem(key, value), { key, value });
  for (const value of [
    "{}", "x".repeat(1025), JSON.stringify({ ...creation, creator: THIRD }),
    JSON.stringify({ ...creation, network: "devnet" }), JSON.stringify({ ...creation, multisig: THIRD }),
  ]) {
    await write(receiptKey, value);
    await expect(recovery(page)).toHaveCount(0);
    await write(receiptKey, savedReceipt);
    await expect(recovery(page)).toBeVisible();
  }
  await write(settingsKey, JSON.stringify({ network: "devnet" }));
  await expect(recovery(page)).toHaveCount(0);
  await write(receiptKey.replace("mainnet-beta", "devnet"), JSON.stringify({ ...creation, network: "devnet" }));
  await expect(recovery(page)).toBeVisible();
  await recovery(page).click();
  await expect(page.getByTestId("s04-pending").locator('a[href="/settings"]')).toBeVisible();
  expect(await page.evaluate(key => localStorage.getItem(key), receiptKey)).toBe(savedReceipt);
});

test("missing and inaccessible receipts preserve the regular creation path without loading its engine", async ({ page }) => {
  const requests = creationRequests(page);
  const validators: string[] = [];
  page.on("request", request => { if (request.url().includes("/create/receipt.ts")) validators.push(request.url()); });
  await open(page, roster, { ...founder, scenario: { list: "empty" } });
  await connectWallet(page);
  await go(page, roster);
  await expect(page.getByTestId("s03-empty-create")).toBeVisible();
  await page.evaluate(key => {
    const get = Storage.prototype.getItem;
    Storage.prototype.getItem = function (k) {
      if (k === key) throw new DOMException("Storage unavailable", "SecurityError");
      return get.call(this, k);
    };
    window.dispatchEvent(new StorageEvent("storage", { key, newValue: "untrusted" }));
    window.dispatchEvent(new Event("pageshow"));
  }, receiptKey);
  await expect(page.getByTestId("s03-empty-create")).toBeVisible();
  await expect(recovery(page)).toHaveCount(0);
  expect([...requests, ...validators]).toEqual([]);
});
