import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { openFixture } from "../../members/tests/openFixture.ts";
import { installTransferWallet } from "../../send/check/signingWallet.ts";
import type { WalletControl } from "../../send/check/fakeWallet.ts";
import { packet } from "../../swap/e2e/siteFixture.ts";

const origin = "https://treasury-operations-international.payments-and-reporting.staging.example:8443";

async function openRequest(page: Page, budget = false) {
  await page.route(/^https?:\/\/(?!localhost:)/, route => route.abort());
  const { request } = await packet({ routed: true, budget });
  const { multisig, transaction, vaultAddress, vaultIndex } = request;
  await installTransferWallet(page);
  await page.addInitScript(input => {
    window.__s14Site = { request: input, mismatch: false, results: [], declines: 0 };
    localStorage.setItem("opensquadron.wallet.v1", JSON.stringify("Solflare"));
  }, { multisig, transaction, origin, vaultIndex, vaultAddress });
  await openFixture(page, "/src/features/import/check/harness.html?case=app-swap&vault=1&origin=https://wrong.example", "site-swap");
  const screen = page.getByTestId("site-swap");
  await expect(screen).toContainText(origin);
  await expect(screen).toContainText(vaultAddress);
  await expect(screen).toContainText("Swap 2 USDC for SOL");
  await expect(screen).toContainText("0.034567264 SOL");
  expect(await counts(page)).toMatchObject({ quotes: 0, calls: 0, sent: 0, results: [] });
  await fits(page);
  return multisig;
}

function counts(page: Page) {
  return page.evaluate(() => {
    const { results, declines, revoked } = window.__s14Site!;
    const { sent, quotes } = window.swapFixture;
    return { results, declines, revoked, sent, quotes, calls: (window as unknown as { __sendWallet: WalletControl }).__sendWallet.calls };
  });
}

async function fits(page: Page) {
  expect(await page.evaluate(() => {
    const rows = document.querySelectorAll<HTMLElement>(".swap-origin, .swap-keys dd, .swap-list dd, .swap button, .swap-review button");
    return document.documentElement.scrollWidth <= innerWidth && [...rows].every(element => {
      const rect = element.getBoundingClientRect();
      return !rect.width || (rect.left >= -1 && rect.right <= innerWidth + 1 && element.scrollWidth <= element.clientWidth + 1);
    });
  })).toBe(true);
}

async function review(page: Page) {
  await page.getByRole("button", { name: "Check route" }).click();
  await expect(page.getByTestId("swap-minimum")).toHaveText("0.034567264 SOL");
  await fits(page);
  await page.getByRole("button", { name: "Review proposal" }).click();
  const sheet = page.getByTestId("swap-review");
  await expect(sheet).toContainText(origin);
  await expect(sheet).toContainText("Byreal → Raydium CLMM");
  await expect(sheet).toContainText("Wallet fees");
  const button = page.getByTestId("swap-hold");
  await expect(button).toBeEnabled();
  expect(await counts(page)).toMatchObject({ quotes: 1, calls: 0, sent: 0, results: [] });
  await fits(page);
  await button.focus();
  await page.keyboard.down("Space");
}

test("site swap shows the exact origin through consent, hold and proposal creation", async ({ page }) => {
  const multisig = await openRequest(page);
  await review(page);
  try { await page.waitForURL("**/s/" + multisig + "/proposals/1"); }
  finally { await page.keyboard.up("Space"); }
  expect(await counts(page)).toMatchObject({ results: [{ status: "submitted", index: "1" }], calls: 1, sent: 1, quotes: 3, declines: 0 });
});

test("a withdrawn grant while signing never releases the delayed wallet response", async ({ page }) => {
  await openRequest(page);
  await page.evaluate(() => { (window as unknown as { __sendWallet: WalletControl }).__sendWallet.next = "delay"; });
  await review(page);
  await page.waitForFunction(() => !!(window as unknown as { __sendWallet: WalletControl }).__sendWallet.release);
  await page.keyboard.up("Space");
  await page.evaluate(() => {
    window.__s14Site!.revoked = true;
    (window as unknown as { __sendWallet: WalletControl }).__sendWallet.release!();
  });
  await expect(page.getByTestId("site-swap")).toContainText("request ended");
  expect(await counts(page)).toMatchObject({ results: [], calls: 1, sent: 0, quotes: 2 });
});

test("separate swap declines the budget request first and only quotes after adoption", async ({ page }) => {
  const multisig = await openRequest(page, true);
  await expect(page.getByRole("button", { name: "Check route" })).toHaveCount(0);
  await page.getByRole("button", { name: "Decline and start separate swap" }).click();
  await expect(page.getByTestId("swap-draft")).toContainText("2 USDC");
  expect(new URL(page.url()).pathname).toBe("/s/" + multisig + "/swap");
  expect(await counts(page)).toMatchObject({ results: [], declines: 1, revoked: true, quotes: 0, calls: 0, sent: 0 });
  await page.getByRole("button", { name: "Use these details" }).click();
  await expect(page.getByRole("textbox", { name: "You sell" })).toHaveValue("2");
  await expect(page.getByTestId("swap-minimum")).toBeVisible();
  expect(await counts(page)).toMatchObject({ results: [], declines: 1, revoked: true, quotes: 1, calls: 0, sent: 0 });
});

test("revocation in the final network check stops the actual wallet handoff", async ({ page }) => {
  await openRequest(page);
  await page.evaluate(() => {
    const fetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const value = await fetch(url, init);
      if (typeof init?.body === "string" && init.body.includes("getGenesisHash")) window.__s14Site!.revoked = true;
      return value;
    };
  });
  await review(page);
  try { await expect(page.getByTestId("site-swap")).toContainText("request ended"); }
  finally { await page.keyboard.up("Space"); }
  expect(await counts(page)).toMatchObject({ results: [], calls: 0, sent: 0, quotes: 2 });
});

test("a submitted proposal remains pending after the signing deadline and recovers without another site reply", async ({ page }) => {
  const multisig = await openRequest(page);
  await page.evaluate(() => {
    const now = Date.now;
    window.swapFixture.splitStatus = true;
    Date.now = () => now() + (window.swapFixture.statusReads ? 125_000 : 0);
  });
  await review(page);
  try { await page.waitForURL("**/s/" + multisig + "/swap"); }
  finally { await page.keyboard.up("Space"); }
  const reply = { results: [{ status: "pending", index: "1" }], calls: 1, sent: 1, quotes: 3, declines: 0 };
  expect(await counts(page)).toMatchObject(reply);
  await page.evaluate(() => { window.swapFixture.splitStatus = false; });
  await page.getByRole("button", { name: "Check status" }).click();
  await page.waitForURL("**/s/" + multisig + "/proposals/1");
  expect(await counts(page)).toMatchObject(reply);
});
