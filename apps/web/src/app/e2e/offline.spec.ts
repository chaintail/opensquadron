import { expect, test, type Page } from "@playwright/test";
import { multisigPda } from "@opensquadron/txcheck";
import { FIXTURE_MULTISIG } from "../../data/fixture/index.ts";
import { connectWallet, go, open } from "../../features/connect/e2e/harness/open.ts";
import { SECOND_MULTISIG } from "../../features/connect/e2e/harness/scenarios.ts";
import { recoveryKey } from "../../features/create/receipt.ts";
import { FOUNDER, SECOND } from "../../features/create/e2e/constants.ts";
import { decodeBase58 } from "../address.ts";
import { STORAGE_KEY } from "../settings.ts";

const notice = (page: Page) => page.getByTestId("read-continuity");
async function offline(page: Page, lost: boolean) {
  await page.context().setOffline(lost);
  await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(!lost);
}

const outbound = new WeakMap<Page, string[]>();
test.beforeEach(({ page }) => {
  const external: string[] = [];
  outbound.set(page, external);
  page.on("request", request => {
    const url = new URL(request.url());
    if (/^https?:/.test(url.protocol) && !["localhost", "127.0.0.1"].includes(url.hostname)) external.push(url.hostname);
  });
});

test.afterEach(({ page }) => expect(outbound.get(page)).toEqual([]));

test("a brief interruption preserves the roster until a keyboard refresh @compact", async ({ page }) => {
  await open(page, "/squadrons");
  const row = page.getByTestId("s03-row-" + FIXTURE_MULTISIG);
  await expect(row).toBeVisible();
  await expect(notice(page)).toHaveCount(0);
  await offline(page, true);
  await expect(notice(page).getByRole("status")).toContainText("out of date");
  await expect(row).toContainText("Halyard Treasury");
  await expect(page.getByTestId("s03-empty")).toHaveCount(0);
  await offline(page, false);
  const refresh = notice(page).getByRole("button", { name: "Refresh data" });
  await expect(notice(page).getByRole("status")).toContainText("hasn’t been checked");
  await refresh.focus();
  await page.keyboard.press("Enter");
  await expect(notice(page)).toHaveCount(0);
  await expect(page.locator("main")).toBeFocused();
  await expect(row).toBeVisible();
  await expect(page).toHaveURL(/\/squadrons$/);
});

test("a network switch while paused discards prior data and resumes the new scope only", async ({ page }) => {
  await open(page, "/watch", { storage: { "opensquadron.watch.v1": FIXTURE_MULTISIG } });
  const voters = page.getByTestId("squadron-threshold");
  await expect(voters).toBeVisible();
  await offline(page, true);
  await expect(notice(page)).toContainText("out of date");
  await page.evaluate(key => {
    localStorage.setItem(key, JSON.stringify({ network: "devnet" }));
    window.dispatchEvent(new StorageEvent("storage", { key }));
  }, STORAGE_KEY);
  await expect(page.getByRole("heading", { name: "Squadron on Devnet" })).toBeVisible();
  await expect(voters).toHaveCount(0);
  await expect(notice(page).getByRole("status")).toContainText("Reconnect");
  await expect(page.getByText("Reading squadron", { exact: false })).toHaveCount(0);
  await offline(page, false);
  await expect(voters).toBeVisible();
  await expect(notice(page)).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Squadron on Devnet" })).toBeVisible();
});

test("a delayed response from the old network cannot repopulate a newly connected roster", async ({ page }) => {
  await open(page, "/more", { scenario: { list: "switch" } });
  await page.evaluate(() => { window.__scenario!.oldKey = true; });
  await go(page, "/squadrons");
  await page.waitForFunction(() => !!window.__scenario?.release);
  await page.evaluate(() => {
    Reflect.set(window, "__oldRoster", window.__scenario!.release);
    window.__scenario!.oldKey = false;
  });
  await offline(page, true);
  await expect(notice(page).getByRole("status")).toContainText("Reconnect");
  await page.evaluate(key => {
    localStorage.setItem(key, JSON.stringify({ network: "devnet" }));
    window.dispatchEvent(new StorageEvent("storage", { key }));
  }, STORAGE_KEY);
  await expect(page.getByTestId("s03-empty")).toHaveCount(0);
  await offline(page, false);
  const current = page.getByTestId("s03-row-" + SECOND_MULTISIG);
  await expect(current).toBeVisible();
  await page.evaluate(async () => {
    Reflect.get(window, "__oldRoster")();
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  await expect(notice(page)).toHaveCount(0);
  await expect(current).toBeVisible();
  await expect(page.getByTestId("s03-row-" + FIXTURE_MULTISIG)).toHaveCount(0);
});

test("temporary settings and unsaved input survive a local disconnect without a read warning", async ({ page }) => {
  await page.addInitScript(key => {
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = function (name, value) {
      if (name === key) throw new DOMException("No storage", "QuotaExceededError");
      original.call(this, name, value);
    };
  }, STORAGE_KEY);
  await open(page, "/settings");
  await page.getByTestId("s02-network").click();
  const network = page.getByRole("combobox", { name: "Network" });
  await network.selectOption("devnet");
  await offline(page, true);
  await expect(network).toHaveValue("devnet");
  await page.getByRole("button", { name: "Save connection" }).click();
  await expect(page.getByTestId("settings-temporary")).toBeVisible();
  await expect(page.getByTestId("s02-network")).toContainText("Devnet");
  await expect(notice(page)).toHaveCount(0);
  await offline(page, false);
  await expect(page.getByTestId("settings-temporary")).toBeVisible();
  await expect(page.getByTestId("s02-network")).toContainText("Devnet");
  expect(await page.evaluate(key => localStorage.getItem(key), STORAGE_KEY)).toBeNull();
});

test("notification preferences remain local and usable through a disconnect", async ({ page }) => {
  await open(page, "/notifications", { wallets: ["Phantom"] });
  await connectWallet(page);
  await go(page, "/notifications");
  const toggle = page.getByTestId("s26-event-executed");
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  await offline(page, true);
  await toggle.focus();
  await page.keyboard.press("Space");
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await expect(notice(page)).toHaveCount(0);
  await offline(page, false);
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await expect(page.getByTestId("s26-telegram-state")).toHaveText("Not linked");
});

test("an uncertain creation stays pending without a wallet operation on reconnect", async ({ page }) => {
  const owner = { network: "mainnet-beta" as const, creator: FOUNDER };
  const key = recoveryKey(owner);
  const value = JSON.stringify({
    ...owner, multisig: multisigPda(SECOND), createKey: SECOND, signature: "1".repeat(63) + "2",
    lastValidBlockHeight: 400, slot: 318204550, label: "Operations",
  });
  await page.addInitScript(() => {
    type Wallet = { features: Record<string, Record<string, unknown>> };
    const calls = { registered: false, signs: 0 };
    Object.assign(window, { __offlineCheck: calls });
    const api = { register(wallet: Wallet) {
      const signing = wallet.features["solana:signTransaction"];
      if (!signing) return;
      calls.registered = true;
      signing.signTransaction = async () => { calls.signs++; throw new Error("Unexpected wallet request"); };
    } };
    window.addEventListener("wallet-standard:register-wallet", e => (e as CustomEvent).detail(api));
    window.dispatchEvent(new CustomEvent("wallet-standard:app-ready", { detail: api }));
  });
  await open(page, "/connect", { storage: { [key]: value }, wallets: ["Phantom"], walletPublicKey: [...decodeBase58(FOUNDER)!] });
  await connectWallet(page);
  await go(page, "/create");
  const pending = page.getByTestId("s04-pending");
  await expect(pending).toContainText("Operations");
  await offline(page, true);
  await expect(pending).toBeVisible();
  await offline(page, false);
  // With no verification pair the receipt points to setup before a status check.
  await expect(pending.locator('a[href="/settings"]')).toBeVisible();
  await expect(page.getByTestId("s04-create")).toHaveCount(0);
  expect(await page.evaluate(k => localStorage.getItem(k), key)).toBe(value);
  expect(await page.evaluate(() => Reflect.get(window, "__offlineCheck"))).toEqual({ registered: true, signs: 0 });
});
