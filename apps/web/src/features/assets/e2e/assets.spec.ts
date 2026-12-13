import { expect, test } from "@playwright/test";
import { PublicKey } from "@solana/web3.js";
import { getVaultPda } from "@sqds/multisig";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { qrMatrix } from "../qr.ts";
import type { Page, TestInfo } from "@playwright/test";

/** The fixture data's readings were observed at this time; the page's clock stands 4 s later. */
const NOW = 1_796_385_604_000;
const VAULT_0 = "B2wZWpHvpAuEioYqaYx1LKEnpipNKxuUzZdSrH7vHfFL";
const VAULT_1 = "DYZrDF9yTNMUnRhJvv9nWxqvaYXbYMV2RJUZLgKNdzir";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const WATCH_KEY = "opensquadron.watch.v1";

/** A changed value's tint reaches 2 px past the text on each side (a kit rule); the text itself is never cut. */
const OVERHANG = 2;

const phone = (info: TestInfo) => info.project.name === "phone";

test.beforeEach(async ({ page }) => {
  await page.route((url) => url.hostname !== "127.0.0.1", (route) => route.abort());
});

async function open(page: Page, scenario = "default", query = ""): Promise<void> {
  await page.clock.setFixedTime(NOW);
  await page.goto(`/src/features/assets/e2e/harness.html?case=${scenario}${query ? `&${query}` : ""}`);
}

async function rows(page: Page) {
  await expect(page.locator('[data-testid^="s06-row-"]:not([data-testid$="-amount"]):not([data-testid$="-price"]):not([data-testid$="-value"])').first()).toBeVisible();
}

const box = async (page: Page, id: string) => {
  const b = await page.getByTestId(id).boundingBox();
  if (!b) throw new Error(`${id} has no box`);
  return b;
};

test("default: the vault, its holdings sorted by value, each price with source and age", async ({ page }, info) => {
  await open(page);
  await rows(page);
  const vh = page.viewportSize()!.height;

  await expect(page.getByTestId("s06")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Assets", level: 1 })).toBeVisible();
  await expect(page.getByTestId("s06-vault-select-0")).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("s06-vault-select")).toContainText("All known (2)");

  const usdc = `s06-row-${USDC}`;
  await expect(page.getByTestId(`${usdc}-amount`)).toHaveText("12,230.00 USDC");
  await expect(page.getByTestId(`${usdc}-value`)).toHaveText("$12,230.00");
  await expect(page.getByTestId(`${usdc}-price`)).toContainText("$1.00");
  await expect(page.getByTestId(`${usdc}-price`)).toContainText("Pyth 4 s");
  await expect(page.getByTestId("s06-row-SOL-amount")).toHaveText("7.0000 SOL");
  await expect(page.getByTestId("s06-row-SOL-price")).toContainText("$138.20");
  await expect(page.getByTestId("s06-in-vaults-total")).toContainText("$13,197.40");
  // Venue equity is its own group.
  await expect(page.getByTestId("s06-venue-jupiter")).toContainText("Jupiter Perps");
  await expect(page.getByTestId("s06-venue-jupiter")).toContainText("$385.05");
  await expect(page.getByTestId("s06-venue-jupiter")).toContainText("+$15.05");

  // Sorted by value: USDC above SOL.
  expect((await box(page, usdc)).y).toBeLessThan((await box(page, "s06-row-SOL")).y);

  // P04: vault total and context lead above the grouped holdings surface.
  await expect(page.getByTestId("s06-vault-context")).toContainText("In Operations");
  await expect(page.getByTestId("s06-vault-total")).toHaveAttribute("aria-label", "$13,197.40");

  // Numeric targets (updated for Onyx layout.topBar 72 px, type.pageTitle 32 px and P04 vault total hero).
  const select = await box(page, "s06-vault-select");
  const first = await box(page, usdc);
  expect(select.y / vh).toBeLessThanOrEqual((phone(info) ? 0.19 : 0.22) + 0.01);
  expect(first.y / vh).toBeLessThanOrEqual((phone(info) ? 0.56 : 0.7) + 0.01);
  expect(first.height).toBeGreaterThanOrEqual(phone(info) ? 60 : 52);
  const logo = await page.getByTestId(usdc).locator(".s06-logo").boundingBox();
  expect(logo!.width).toBe(phone(info) ? 28 : 24);
  expect(logo!.height).toBe(phone(info) ? 28 : 24);

  // Amount and value never truncated and on one line.
  for (const id of [`${usdc}-amount`, `${usdc}-value`, "s06-row-SOL-amount", "s06-row-SOL-value"]) {
    const m = await page.getByTestId(id).evaluate((el) => {
      const line = parseFloat(getComputedStyle(el).lineHeight);
      return { overflow: el.scrollWidth - el.clientWidth, height: el.getBoundingClientRect().height, line };
    });
    expect(m.overflow, id).toBeLessThanOrEqual(OVERHANG);
    expect(m.height, id).toBeLessThanOrEqual(m.line + 1);
  }
});

test("idle Phoenix margin stays separate from available tokens and opens Positions", async ({ page }) => {
  for (const [mode, value] of [["idle", "$50.00"], ["idle-debt", "−$0.000001"]] as const) {
    await open(page, mode);
    const row = page.getByTestId("s06-venue-phoenix");
    await expect(row).toHaveAttribute("href", /\/positions$/);
    await expect(row).toContainText("No open positions");
    await expect(row).toContainText("Margin");
    await expect(row).toContainText(value);
    await expect(page.getByTestId("s06-at-venues-total")).toContainText(value);
    await expect(page.getByTestId("s06-empty")).toContainText("No tokens held directly");
    await expect(page.locator('[data-testid^="s06-row-"]')).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  }
  await open(page, "idle", "vault=1");
  await expect(page.getByTestId("s06-venue-percolator")).toBeVisible();
  await expect(page.getByTestId("s06-venue-phoenix")).toHaveCount(0);
});

test("an idle trader for another owner cannot make a vault appear empty", async ({ page }) => {
  await open(page, "idle-wrong-owner");
  await expect(page.getByTestId("s06-error")).toBeVisible();
  await expect(page.getByTestId("s06-empty")).toContainText("No tokens held directly");
  await expect(page.getByTestId("s06-venue-phoenix")).toHaveCount(0);
});

test("venue summaries subtract accrued charges and disclose an unpriced account", async ({ page }) => {
  await open(page, "venue-fees");
  await expect(page.getByTestId("s06-venue-jupiter")).toContainText("$263.00");
  await expect(page.getByTestId("s06-at-venues-total")).toContainText("$263.00");
  await expect(page.getByTestId("s06-venue-note")).toHaveCount(0);
  await open(page, "venue-unknown");
  await expect(page.getByTestId("s06-venue-note")).toContainText("Net equity is unavailable");
  await expect(page.getByTestId("s06-at-venues-total")).toContainText("—");
  await expect(page.getByTestId("s06-venue-jupiter")).not.toContainText("$265.05");
});

test("desktop columns share their right edges", async ({ page }, info) => {
  test.skip(phone(info), "columns are the desktop layout");
  await open(page);
  await rows(page);
  const right = async (id: string) => {
    const b = await box(page, id);
    return Math.round(b.x + b.width);
  };
  expect(await right(`s06-row-${USDC}-value`)).toBe(await right("s06-row-SOL-value"));
  const num = (id: string) => page.getByTestId(id).locator(".s06-amount__num").boundingBox();
  const a = await num(`s06-row-${USDC}-amount`);
  const b = await num("s06-row-SOL-amount");
  expect(Math.round(a!.x + a!.width)).toBe(Math.round(b!.x + b!.width));
});

test("all vaults merges an asset held in two vaults and lists both venue accounts", async ({ page }) => {
  await open(page);
  await rows(page);
  await page.getByTestId("s06-vault-select-all").click();
  await expect(page).toHaveURL(/vault=all/);
  await expect(page.getByTestId(`s06-row-${USDC}-amount`)).toHaveText("15,230.00 USDC");
  await expect(page.getByTestId("s06-in-vaults-total")).toContainText("$16,197.40");
  await expect(page.getByTestId("s06-venue-jupiter")).toBeVisible();
  await expect(page.getByTestId("s06-venue-percolator")).toContainText("−$0.02");
  await page.getByTestId("s06-vault-select-1").click();
  await expect(page.getByTestId(`s06-row-${USDC}-amount`)).toHaveText("3,000.00 USDC");
  await expect(page.getByTestId("s06-row-SOL")).toHaveCount(0);
});

test("the selector moves with the arrow keys", async ({ page }) => {
  await open(page);
  await rows(page);
  await page.getByTestId("s06-vault-select-0").focus();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByTestId("s06-vault-select-1")).toHaveAttribute("aria-checked", "true");
  await page.keyboard.press("Home");
  await expect(page.getByTestId("s06-vault-select-all")).toHaveAttribute("aria-checked", "true");
});

test("an unpriced token reads No price and a dash", async ({ page }) => {
  await open(page, "unpriced");
  await rows(page);
  const row = "s06-row-9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
  await expect(page.getByTestId(`${row}-price`)).toHaveText("No price");
  await expect(page.getByTestId(`${row}-value`)).toHaveText("—");
  await expect(page.getByTestId(`${row}-amount`)).toHaveText("1.500000 9xQe…VFin");
  await expect(page.getByTestId(row)).toContainText("Unknown token");
  // It sorts last and does not count toward the total.
  expect((await box(page, row)).y).toBeGreaterThan((await box(page, "s06-row-SOL")).y);
  await expect(page.getByTestId("s06-in-vaults-total")).toContainText("$13,197.40");
});

test("keyed prices and total expire together one millisecond past two minutes", async ({ page }) => {
  await open(page, "keyed-age");
  await rows(page);
  const source = (mint: string) => page.getByTestId(`s06-row-${mint}-price`).locator(".os-src");
  await expect(source("SOL")).toHaveText("CoinMarketCap 2 min");
  await expect(source(USDC)).toHaveText("CoinGecko 2 min");
  await expect(page.getByTestId("s06-price-note")).toHaveCount(0);
  await page.clock.setFixedTime(NOW + 1);
  await expect(source("SOL")).toHaveText("CoinMarketCap 2 min old");
  await expect(source(USDC)).toHaveText("CoinGecko 2 min old");
  await expect(page.getByTestId("s06-price-note")).toHaveText("Includes old prices");
  await page.getByTestId("s06-open-SOL").click();
  await expect(page.getByTestId("s06-holding").locator(".os-src")).toHaveText("CoinMarketCap 2 min old");
});

test("a future provider time cannot appear current", async ({ page }) => {
  await open(page, "future-price");
  await rows(page);
  await expect(page.getByTestId("s06-row-SOL-price")).toContainText("CoinMarketCap time invalid");
  await expect(page.getByTestId("s06-price-note")).toBeVisible();
});

test("an old price says so", async ({ page }) => {
  await open(page, "old");
  await rows(page);
  await expect(page.getByTestId("s06-row-SOL-price")).toContainText("Pyth 2 min old");
  await expect(page.getByTestId(`s06-row-${USDC}-price`)).not.toContainText("old");
});

test("an empty vault says what appears and offers Receive", async ({ page }) => {
  await open(page, "empty");
  await expect(page.getByTestId("s06-empty")).toContainText("This vault is empty");
  await expect(page.getByTestId("s06-empty")).toContainText("Receive assets with the vault address.");
  await expect(page.getByTestId("s06-at-venues")).toHaveCount(0);
  await page.getByTestId("s06-empty-receive").click();
  await expect(page.getByTestId("s06-receive-qr")).toBeVisible();
});

test("loading draws the final layout and keeps each row's height", async ({ page }) => {
  await open(page, "loading");
  const skeleton = page.getByTestId("s06-loading").locator("li").first();
  await expect(skeleton).toBeVisible();
  await expect(page.getByTestId("s06")).toHaveAttribute("aria-busy", "true");
  await expect(page.getByTestId("s06-receive")).toBeDisabled();
  const screen = page.getByRole("region", { name: "Assets", exact: true });
  await expect(screen.getByRole("heading", { name: "Assets", level: 1 })).toHaveCount(1);
  await expect(page.getByRole("status").filter({ hasText: "Loading vault balances" })).toHaveCount(1);
  expect(await screen.ariaSnapshot()).not.toMatch(/Vault\s+\d|In vault|Receive|\$|USDC|SOL\b|Coingecko|radio/i);
  await expect(screen.locator(".s06-hero")).toHaveAttribute("inert", "");
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  const before = (await skeleton.boundingBox())!.height;
  const selectBefore = (await box(page, "s06-vault-select")).y;
  await page.evaluate(() => window.__readsRelease?.());
  await rows(page);
  const after = (await page.getByTestId(`s06-row-SOL`).boundingBox())!.height;
  await expect(screen).not.toHaveAttribute("aria-busy", "true");
  await expect(page.getByRole("status").filter({ hasText: "Loading vault balances" })).toHaveCount(0);
  expect(Math.abs(after - before)).toBeLessThanOrEqual(1);
  expect(Math.abs((await box(page, "s06-vault-select")).y - selectBefore)).toBeLessThanOrEqual(1);
});

test("verified vault selection stays in reach as balances finish", async ({ page }) => {
  await open(page, "slow-balances");
  const vault = page.getByTestId("s06-vault-select-1");
  await expect(page.getByTestId("s06-loading")).toBeVisible();
  await expect(page.getByTestId("find-vault")).toBeEnabled();
  await vault.focus();
  await page.keyboard.press("Space");
  await expect(vault).toHaveAttribute("aria-checked", "true");
  await page.evaluate(() => window.__readsRelease?.());
  await rows(page);
  await expect(vault).toBeFocused();
  await expect(vault).toHaveAttribute("aria-checked", "true");
});

test("a slow venue read keeps confirmed holdings and active controls available", async ({ page }) => {
  await open(page, "slow-venues");
  await rows(page);
  await expect(page.getByTestId("s06")).not.toHaveAttribute("aria-busy", "true");
  const status = page.getByRole("status").filter({ hasText: "Loading venue accounts" });
  await expect(status).toHaveCount(1);
  const receive = page.getByTestId("s06-receive");
  await expect(receive).toBeEnabled();
  await receive.focus();
  await page.evaluate(() => window.__readsRelease?.());
  await expect(status).toHaveCount(0);
  await expect(receive).toBeFocused();
  await expect(page.getByTestId("s06-at-venues")).toBeVisible();
});

test("an error says what happened next to it and Try again recovers", async ({ page }) => {
  await open(page, "error");
  await expect(page.getByTestId("s06-error")).toContainText("Could not read balances from either endpoint.", { timeout: 15_000 });
  await expect(page.getByTestId("s06-retry")).toHaveText("Try again");
  await expect(page.getByTestId("s06")).not.toHaveAttribute("aria-busy", "true");
  await expect(page.getByTestId("s06-loading")).toHaveCount(0);
  await page.evaluate(() => window.__readsRecover?.());
  await page.getByTestId("s06-retry").focus();
  await page.keyboard.press("Enter");
  await rows(page);
  await expect(page.getByTestId("s06-error")).toHaveCount(0);
  const tools = page.getByRole("group", { name: "Vault selection" });
  await expect(tools).toBeFocused();
  await expect(tools).toBeInViewport();
  await page.keyboard.press("Tab");
  await expect(page.getByTestId("s06-vault-select").locator('[aria-checked="true"]')).toBeFocused();
});

test("an offline retry stays clear of placeholder balances until reconnection", async ({ page, context }) => {
  await open(page, "error");
  await expect(page.getByTestId("s06-retry")).toBeVisible({ timeout: 15_000 });
  await context.setOffline(true);
  await page.waitForFunction(() => !navigator.onLine);
  await page.evaluate(() => window.__readsRecover?.());
  await page.getByTestId("s06-retry").click();
  await expect(page.getByTestId("s06-error")).toContainText("Offline");
  await expect(page.getByTestId("s06")).not.toHaveAttribute("aria-busy", "true");
  await expect(page.getByTestId("s06-loading")).toHaveCount(0);
  await expect(page.getByTestId("s06-empty")).toHaveCount(0);
  await context.setOffline(false);
  await rows(page);
  await expect(page.getByTestId("s06-error")).toHaveCount(0);
});

test("receive: the vault's address, its code, copy", async ({ page, context }, info) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await open(page);
  await rows(page);
  await page.getByTestId("s06-receive").click();
  const sheet = page.getByTestId("s06-receive-sheet");
  await expect(sheet).toBeVisible();
  await expect(sheet).toContainText("Operations address");
  await expect(sheet).toContainText("Send only Solana assets to this address.");
  const text = await page.getByTestId("s06-receive-address").innerText();
  expect(text.replace(/\s+/g, "")).toBe(VAULT_0);
  expect(text.split(/\s+/).every((g) => g.length <= 4)).toBe(true);
  const copiedText = await page.getByTestId("s06-receive-address").evaluate((el) => {
    const clipboardData = new DataTransfer();
    el.dispatchEvent(new ClipboardEvent("copy", { clipboardData, bubbles: true, cancelable: true }));
    return clipboardData.getData("text/plain");
  });
  expect(copiedText).toBe(VAULT_0);

  const qr = await box(page, "s06-receive-qr");
  const width = page.viewportSize()!.width;
  if (phone(info)) expect(Math.abs(qr.width / width - 0.6)).toBeLessThanOrEqual(0.02);
  else expect(qr.width).toBe(200);
  expect(Math.abs(qr.width - qr.height)).toBeLessThanOrEqual(1);

  await page.getByTestId("s06-receive-copy").click();
  await expect(page.getByTestId("s06-receive-copy")).toHaveText("Copied");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(VAULT_0);

  // Another vault, another address.
  await page.getByTestId("s06-receive-vault-1").click();
  await expect(sheet).toContainText("Reserve address");
  expect((await page.getByTestId("s06-receive-address").innerText()).replace(/\s+/g, "")).not.toBe(VAULT_0);
});

test("receive offers Share where the browser can share", async ({ page }) => {
  await page.addInitScript(() => {
    (window as unknown as { __shared: unknown[] }).__shared = [];
    Object.defineProperty(navigator, "share", { value: (d: unknown) => ((window as unknown as { __shared: unknown[] }).__shared.push(d), Promise.resolve()), configurable: true });
  });
  await open(page);
  await rows(page);
  await page.getByTestId("s06-receive").click();
  await page.getByTestId("s06-receive-share").click();
  expect(await page.evaluate(() => (window as unknown as { __shared: { text: string }[] }).__shared[0]?.text)).toBe(VAULT_0);
});

test("watch-only: the holdings and Receive stay, Send goes", async ({ page }) => {
  await page.addInitScript(([key, value]) => localStorage.setItem(key as string, value as string), [WATCH_KEY, VAULT_0]);
  await open(page);
  await rows(page);
  await expect(page.getByTestId("s06-receive")).toBeEnabled();
  await expect(page.getByTestId("s06-send")).toHaveCount(0);
  await page.getByTestId("s06-open-SOL").click();
  await expect(page.getByTestId("s06-exact")).toHaveText("7 SOL");
  await expect(page.getByTestId("s06-detail-send-0")).toHaveCount(0);
  await expect(page.getByTestId("s06-detail-swap-0")).toHaveCount(0);
});

test("Send opens the send screen of this squadron", async ({ page }) => {
  await open(page);
  await rows(page);
  await expect(page.getByTestId("s06-send")).toHaveAttribute("href", `/s/HSVRjSSZULGUDQ5T2MWno47VnNvdXZWp9hSrvUgnDN7a/send?vault=0&mint=${USDC}`);
  await expect(page.getByTestId("s06-venue-jupiter")).toHaveAttribute("href", /\/positions$/);
});

test("320 px: nothing clips or scrolls sideways with a long amount", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  await open(page, "long");
  await rows(page);
  const usdc = `s06-row-${USDC}`;
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  for (const id of [`${usdc}-amount`, `${usdc}-value`]) {
    const m = await page.getByTestId(id).evaluate((el) => ({ overflow: el.scrollWidth - el.clientWidth, height: el.getBoundingClientRect().height, line: parseFloat(getComputedStyle(el).lineHeight) }));
    expect(m.overflow, id).toBeLessThanOrEqual(OVERHANG);
    expect(m.height, id).toBeLessThanOrEqual(m.line + 1);
  }
  await expect(page.getByTestId(`${usdc}-amount`)).toHaveText("9,876,543,210,123.45 USDC");
});

test("selected vault and mint follow Send and registered Swap actions", async ({ page }) => {
  await open(page, "default", "vault=1");
  await rows(page);
  const action = page.getByTestId("s06-send");
  await expect(action).toHaveAttribute("href", new RegExp(`/send\\?vault=1&mint=${USDC}$`));
  if (await page.evaluate(() => window.__hasSwap)) {
    await expect(page.getByTestId("s06-swap")).toHaveAttribute("href", new RegExp(`/swap\\?vault=1&from=${USDC}$`));
  } else await expect(page.getByTestId("s06-swap")).toHaveCount(0);
  await page.getByTestId("s06-vault-select-0").click();
  await expect(action).toHaveAttribute("href", new RegExp(`/send\\?vault=0&mint=${USDC}$`));
  await page.getByTestId("s06-vault-select-all").click();
  await expect(action).toHaveCount(0);
  await page.getByTestId(`s06-open-${USDC}`).click();
  await expect(page.getByTestId("s06-exact")).toHaveText("15230 USDC");
  for (const [index, address] of [VAULT_0, VAULT_1].entries()) {
    await expect(page.getByTestId(`s06-source-${index}`)).toContainText(address);
    await expect(page.getByTestId(`s06-detail-send-${index}`)).toHaveAttribute("href", new RegExp(`/send\\?vault=${index}&mint=${USDC}$`));
  }
});

test("SOL display rounds half-even and details keep exact precision and keyboard focus", async ({ page }) => {
  await open(page, "fractional");
  await rows(page);
  await expect(page.getByTestId("s06-row-SOL-amount")).toHaveText("1.0002 SOL");
  const opener = page.getByTestId("s06-open-SOL");
  await opener.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("s06-exact")).toHaveText("1.00015 SOL");
  await expect(page.getByTestId("s06-detail-send-0")).toHaveAttribute("href", /\/send\?vault=0&mint=SOL$/);
  await page.keyboard.press("Escape");
  await expect(opener).toBeFocused();
});

test("unpriced assets identify the full mint and exclude the amount from a partial total", async ({ page }) => {
  await open(page, "unpriced");
  await rows(page);
  const mint = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
  await expect(page.getByTestId("s06-price-note")).toHaveText("Priced assets only");
  await page.getByTestId(`s06-open-${mint}`).click();
  await expect(page.getByTestId("s06-mint")).toHaveText(mint);
  await expect(page.getByTestId("s06-identity")).toHaveText("Unverified token · 6 decimals");
  await expect(page.getByTestId("s06-holding")).toContainText("Check the full address");
  await expect(page.getByTestId("s06-detail-send-0")).toHaveAttribute("href", new RegExp(`/send\\?vault=0&mint=${mint}$`));
  await expect(page.getByTestId("s06-holding")).not.toContainText("SBR");
});

test("missing and stale prices have distinct labels, no false zero", async ({ page }) => {
  await open(page, "no-prices");
  await rows(page);
  await expect(page.getByTestId("s06-vault-total")).toHaveText("—");
  await expect(page.getByTestId("s06-price-note")).toHaveText("Prices unavailable");
  await expect(page.getByTestId("s06-in-vaults-total")).not.toContainText("$0.00");
  await expect(page.getByTestId("s06-send")).toBeVisible();
  await page.goto("/src/features/assets/e2e/harness.html?case=stale-source");
  await rows(page);
  await expect(page.getByTestId("s06-price-note")).toContainText("Includes old prices");
  await expect(page.getByTestId("s06-row-SOL-price")).toContainText("old");
});

test("empty token accounts have no Send, a real zero balance and a Receive option", async ({ page }) => {
  await open(page, "zero");
  await expect(page.getByTestId("s06-empty")).toBeVisible();
  await expect(page.getByTestId("s06-vault-total")).toHaveAttribute("aria-label", "$0.00");
  await expect(page.getByTestId("s06-send")).toHaveCount(0);
  await expect(page.getByTestId("s06-receive")).toBeEnabled();
});

test("unknown or duplicate vault indices and inconsistent balances cannot silently use vault zero", async ({ page }) => {
  await open(page, "default", "vault=7");
  await expect(page.getByTestId("s06-unavailable")).toBeVisible();
  await expect(page.getByTestId("s06-send")).toHaveCount(0);
  await expect(page.getByTestId("s06-receive")).toHaveCount(0);
  await page.getByTestId("s06-vault-select-1").click();
  await expect(page.getByTestId("s06-vault-context")).toHaveText("In Reserve");
  await page.goto("/src/features/assets/e2e/harness.html?vault=0&vault=1");
  await expect(page.getByTestId("s06-unavailable")).toBeVisible();
  await page.goto("/src/features/assets/e2e/harness.html?case=mismatch");
  await expect(page.getByTestId("s06-inconsistent")).toBeVisible();
  await expect(page.getByTestId("s06-send")).toHaveCount(0);
  await expect(page.getByTestId("s06-receive")).toHaveCount(0);
});

test("the selected balance disappearing during review removes its actions", async ({ page }) => {
  await open(page, "refresh");
  await rows(page);
  await page.getByTestId("s06-open-SOL").click();
  await expect(page.getByTestId("s06-holding")).toBeVisible();
  await page.clock.setFixedTime(NOW + 30_000);
  await page.evaluate(() => window.__balanceChange?.());
  await expect(page.getByTestId("s06-empty")).toBeVisible();
  await expect(page.getByTestId("s06-holding")).not.toBeVisible();
  await expect(page.getByTestId("s06-detail-send-0")).toHaveCount(0);
});

test("all vaults requires a receive destination and restores keyboard focus", async ({ page }) => {
  await open(page, "default", "vault=all");
  await rows(page);
  const opener = page.getByTestId("s06-receive");
  await opener.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("s06-receive-sheet")).toBeVisible();
  await expect(page.getByTestId("s06-receive-qr")).toHaveCount(0);
  await page.getByTestId("s06-receive-vault-1").click();
  expect((await page.getByTestId("s06-receive-address").innerText()).replace(/\s+/g, "")).toBe(VAULT_1);
  await page.keyboard.press("Escape");
  await expect(opener).toBeFocused();
});

test("clipboard denied selects the raw unspaced key for manual copy", async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true }));
  await open(page, "default", "vault=1");
  await rows(page);
  await page.getByTestId("s06-receive").click();
  await page.getByTestId("s06-receive-copy").click();
  const field = page.getByTestId("s06-receive-manual");
  await expect(field).toHaveValue(VAULT_1);
  await expect(field).toBeFocused();
  expect(await field.evaluate((el: HTMLInputElement) => [el.selectionStart, el.selectionEnd])).toEqual([0, VAULT_1.length]);
  await page.getByTestId("s06-receive-vault-0").click();
  await expect(field).toHaveCount(0);
  await expect(page.getByTestId("s06-receive-copy")).toHaveText("Copy address");
});

test("a late clipboard write cannot confirm the wrong vault", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", { value: {
      writeText: () => new Promise<void>((resolve) => window.addEventListener("finish-copy", () => resolve(), { once: true })),
    }, configurable: true });
  });
  await open(page);
  await rows(page);
  await page.getByTestId("s06-receive").click();
  await page.getByTestId("s06-receive-copy").click();
  await expect(page.getByTestId("s06-receive-copy")).toHaveText("Copying…");
  await page.getByTestId("s06-receive-vault-1").click();
  await page.evaluate(() => window.dispatchEvent(new Event("finish-copy")));
  await expect(page.getByTestId("s06-receive-copy")).toHaveText("Copy address");
});

test("dark mode draws the selected address as dark QR modules with a light four-module quiet zone", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await open(page, "default", "vault=1");
  await rows(page);
  await page.getByTestId("s06-receive").click();
  const qr = page.getByTestId("s06-receive-qr");
  await expect(qr).toBeVisible();
  const drawn = await qr.evaluate((svg: SVGSVGElement) => {
    const path = svg.querySelector("path")!;
    const size = svg.viewBox.baseVal.width;
    const level = (node: Element) => getComputedStyle(node).fill.match(/\d+/g)!.slice(0, 3).reduce((sum, v) => sum + Number(v), 0) / 3;
    return {
      ink: level(path), paper: level(svg.querySelector("rect")!),
      matrix: Array.from({ length: size }, (_, y) => Array.from({ length: size }, (_, x) => path.isPointInFill(new DOMPoint(x + 0.5, y + 0.5)))),
    };
  });
  expect(drawn.paper - drawn.ink).toBeGreaterThan(160);
  const matrix = qrMatrix(VAULT_1);
  expect(drawn.matrix.length).toBe(matrix.length + 8);
  const expected = drawn.matrix.map((line, y) => line.map((_, x) => matrix[y - 4]?.[x - 4] ?? false));
  expect(drawn.matrix).toEqual(expected);
});

test("long vault names stay reachable by keyboard without scrolling the page sideways", async ({ page }) => {
  await open(page, "many", "vault=1");
  await rows(page);
  const bar = page.getByTestId("s06-vault-select");
  const active = page.getByTestId("s06-vault-select-1");
  await expect(active).toHaveAttribute("aria-checked", "true");
  const right = await bar.evaluate((el) => el.getBoundingClientRect().right);
  expect(await active.evaluate((el) => el.getBoundingClientRect().right)).toBeLessThanOrEqual(right + 1);
  await active.focus();
  await page.keyboard.press("ArrowLeft");
  await expect(page.getByTestId("s06-vault-select-0")).toBeFocused();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
});

test("multiple source accounts show the total and explain why it cannot be sent as one", async ({ page }) => {
  await open(page, "multiple", "vault=1");
  await rows(page);
  await expect(page.getByTestId("s06-send")).toHaveCount(0);
  await expect(page.getByTestId("s06-swap")).toHaveCount(0);
  await page.getByTestId(`s06-open-${USDC}`).click();
  await expect(page.getByTestId("s06-exact")).toHaveText("3000.000001 USDC");
  await expect(page.getByTestId("s06-source-1")).toContainText("Held in 2 token accounts.");
  await expect(page.getByTestId("s06-detail-send-1")).toHaveCount(0);
});

test.describe("associated account", () => {
  const multisigPda = new PublicKey("HSVRjSSZULGUDQ5T2MWno47VnNvdXZWp9hSrvUgnDN7a");
  const vault = (index: number) => getVaultPda({ multisigPda, index })[0];
  const address = (index: number) => getAssociatedTokenAddressSync(new PublicKey(USDC), vault(index), true).toBase58();
  const link = (index: number) => `/s/${multisigPda.toBase58()}/send?vault=${index}&mint=${USDC}&source=${address(index)}&network=mainnet-beta`;
  const swapLink = (index: number) => `/s/${multisigPda.toBase58()}/swap?vault=${index}&from=${USDC}&source=${address(index)}&network=mainnet-beta`;

  test("an explicit source links to exactly its spendable amount, with other accounts kept separate", async ({ page }) => {
    await open(page, "account-split", "vault=all");
    await page.getByTestId(`s06-open-${USDC}`).click();
    await expect(page.getByTestId("s06-exact")).toHaveText("15 USDC");
    for (const index of [0, 1]) {
      await expect(page.getByTestId(`s06-associated-${index}`)).toHaveText(address(index));
      await expect(page.getByTestId(`s06-detail-send-${index}`)).toHaveAttribute("href", link(index));
      await expect(page.getByTestId(`s06-detail-swap-${index}`)).toHaveAttribute("href", swapLink(index));
      await expect(page.getByTestId(`s06-source-${index}`)).toContainText(vault(index).toBase58());
    }
    await expect(page.getByTestId("s06-account-note-0")).toHaveCount(0);
    await expect(page.getByTestId("s06-account-note-1")).toContainText(
      "12 USDC total in these accounts. 4 USDC in the associated account. 8 USDC held separately.");
    const widths = await page.getByTestId("s06-source-1").evaluate(el => Array.from(el.querySelectorAll("span,p,a"))
      .every(child => child.getBoundingClientRect().right <= innerWidth + 1 && child.scrollWidth <= child.clientWidth + 1));
    expect(widths).toBe(true);
    await page.getByTestId("s06-detail-send-1").press("Enter");
    await expect(page.getByTestId("s07-vault")).toContainText("Vault 1");
    await expect(page.getByTestId("s07-balance")).toContainText("4.00 USDC available");
    await expect(page.getByTestId("s07-source-breakdown")).toContainText(address(1));
    await page.getByTestId("s07-quick-max").click();
    await expect(page.getByTestId("s07-amount")).toHaveValue("4");
    await expect(page.getByTestId("s07-hold")).toHaveCount(0);
  });

  test("the general Send entry asks which source to use for a split token", async ({ page }) => {
    await open(page, "account-split", "vault=1");
    await expect(page.getByTestId("s06-send")).toHaveAttribute("href", `/s/${multisigPda.toBase58()}/send?vault=1&mint=${USDC}`);
    await expect(page.getByTestId("s06-swap")).toHaveAttribute("href", swapLink(1));
    await page.getByTestId("s06-send").click();
    await expect(page.getByTestId("s07-missing")).toContainText("Choose a source in Vault 1.");
    await expect(page.getByTestId("s07-amount")).toHaveCount(0);
  });

  for (const entry of ["holding", "vault"] as const) {
    test(`the ${entry} opens Swap with the associated balance, even when the larger account comes first`, async ({ page }, info) => {
      if (phone(info)) await page.addInitScript(() => localStorage.setItem("opensquadron.settings.v1",
        JSON.stringify({ version: 1, network: "mainnet-beta", theme: "night" })));
      await open(page, "account-split", entry === "holding" ? "vault=all" : "vault=1");
      if (entry === "holding") await page.getByTestId("s06-open-" + USDC).click();
      const action = page.getByTestId(entry === "holding" ? "s06-detail-swap-1" : "s06-swap");
      await expect(action).toHaveAttribute("href", swapLink(1));
      await expect(action).toHaveAccessibleName(/Swap up to 4 USDC from the associated account/);
      await action.press("Enter");
      await expect(page).toHaveURL(swapLink(1));
      await expect(page.getByLabel("From vault")).toHaveValue("1");
      await expect(page.getByLabel("Sell asset")).toHaveValue(USDC);
      await expect(page.getByTestId("swap-source-breakdown")).toContainText(address(1));
      await expect(page.getByTestId("swap-source-breakdown")).toContainText(
        "12 USDC total. 4 USDC in the associated account. 8 USDC held separately.");
      const input = page.getByRole("textbox", { name: "You sell" });
      await expect(input).toHaveValue("");
      await input.fill("4.000001");
      await expect(page.getByRole("alert")).toContainText("exceeds the associated account balance");
      await page.getByRole("button", { name: "Max", exact: true }).press("Enter");
      await expect(input).toHaveValue("4");
      await expect(page.getByTestId("swap-review")).toHaveCount(0);
      await expect(page.getByTestId("swap-hold")).toHaveCount(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    });
  }

  test("a frozen source on the next read cannot redirect a pinned Swap to the other balance", async ({ page }) => {
    await open(page, "account-drift", "vault=1");
    const action = page.getByTestId("s06-swap");
    await expect(action).toHaveAttribute("href", swapLink(1));
    await action.click();
    await expect(page.getByTestId("swap-selection-error")).toContainText("frozen");
    await expect(page.getByRole("textbox", { name: "You sell" })).toHaveCount(0);
    await expect(page.getByTestId("swap-hold")).toHaveCount(0);
  });

  for (const reason of ["devnet", "Token-2022"] as const) {
    test(reason + " leaves Send intact without offering an unsupported Swap", async ({ page }) => {
      if (reason === "devnet") await page.addInitScript(() =>
        localStorage.setItem("opensquadron.settings.v1", JSON.stringify({ version: 1, network: "devnet" })));
      await open(page, reason === "devnet" ? "account-split" : "account-2022", "vault=1");
      await page.getByTestId("s06-open-" + (reason === "devnet" ? USDC : "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin")).click();
      await expect(page.getByTestId("s06-detail-send-1")).toBeVisible();
      await expect(page.getByTestId("s06-swap-note-1")).toContainText(reason === "devnet" ? "mainnet only" : "Token-2022");
      await expect(page.getByTestId("s06-detail-swap-1")).toHaveCount(0);
      await expect(page.getByTestId("s06-swap")).toHaveCount(0);
    });
  }

  for (const [name, text] of [["separate", "No funded associated account was found"], ["empty", "associated account is empty"],
    ["frozen", "associated account is frozen"], ["unsupported", "doesn’t support"]] as const) {
    test(`${name} source shows a reason and only a relevant remedy`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: "dark" });
      await open(page, "account-" + name, "vault=1");
      await page.getByTestId(`s06-open-${USDC}`).click();
      await expect(page.getByTestId("s06-account-note-1")).toContainText(text);
      for (const id of ["s06-send", "s06-swap", "s06-detail-send-1", "s06-detail-swap-1"]) await expect(page.getByTestId(id)).toHaveCount(0);
      if (name === "separate" || name === "empty") {
        await page.getByTestId("s06-fund-1").click();
        await expect(page.getByTestId("s06-holding")).not.toBeVisible();
        await expect(page.getByTestId("s06-receive-address")).toContainText(vault(1).toBase58());
        await page.keyboard.press("Escape");
        await expect(page.getByTestId("s06-receive-sheet")).not.toBeVisible();
      } else await expect(page.getByTestId("s06-fund-1")).toHaveCount(0);
    });
  }

  test("watch mode can inspect a split holding without a transfer action", async ({ page }) => {
    await page.addInitScript(([key, value]) => localStorage.setItem(key!, value!), [WATCH_KEY, VAULT_0]);
    await open(page, "account-split", "vault=1");
    await page.getByTestId(`s06-open-${USDC}`).click();
    await expect(page.getByTestId("s06-associated-1")).toHaveText(address(1));
    await expect(page.getByTestId("s06-detail-send-1")).toHaveCount(0);
    await expect(page.getByTestId("s06-send")).toHaveCount(0);
    await expect(page.getByTestId("s06-detail-swap-1")).toHaveCount(0);
    await expect(page.getByTestId("s06-swap")).toHaveCount(0);
  });
});

test("a route change closes the old receive address before exposing the new vault", async ({ page }) => {
  await open(page);
  await rows(page);
  await page.getByTestId("s06-receive").click();
  await expect(page.getByTestId("s06-receive-sheet")).toContainText("Operations address");
  await page.evaluate(() => {
    history.pushState(null, "", location.pathname + "?vault=1");
    dispatchEvent(new PopStateEvent("popstate"));
  });
  await expect(page.getByTestId("s06-receive-sheet")).not.toBeVisible();
  await expect(page.getByTestId("s06-vault-context")).toHaveText("In Reserve");
  await page.getByTestId("s06-receive").click();
  expect((await page.getByTestId("s06-receive-address").innerText()).replace(/\s+/g, "")).toBe(VAULT_1);
});

test("same-name vaults keep their index and Devnet warning through receive", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("opensquadron.settings.v1", JSON.stringify({ version: 1, network: "devnet" })));
  await open(page, "duplicate-names", "vault=1");
  await rows(page);
  await expect(page.getByTestId("s06-vault-context")).toHaveText("In #1 · Reserves · Devnet");
  await page.getByTestId("s06-receive").click();
  await expect(page.getByTestId("s06-receive-sheet")).toContainText("Solana Devnet Use test assets only.");
  await expect(page.getByTestId("s06-receive-vault-0")).toHaveText("#0 · Reserves");
  await expect(page.getByTestId("s06-receive-vault-1")).toHaveText("#1 · Reserves");
  expect((await page.getByTestId("s06-receive-address").innerText()).replace(/\s+/g, "")).toBe(VAULT_1);
});

test("Solana and Octokn keep the same quantity, mint and identity from Assets to Send", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await open(page, "octokn");
  await rows(page);
  await expect(page.getByTestId("s06-row-SOL-amount")).toHaveText("0.5158 SOL");
  await page.getByTestId("s06-open-SOL").click();
  await expect(page.getByTestId("s06-exact")).toHaveText("0.515750001 SOL");
  await page.getByTestId("s06-detail-send-0").click();
  await expect(page.getByTestId("s07-balance")).toContainText("0.5158 SOL");
  await page.getByTestId("s07-quick-max").click();
  await expect(page.getByTestId("s07-amount")).toHaveValue("0.514859121");
  await page.goBack();
  await rows(page);
  const mint = "octo82drBEdm8CSDaEKBymVn86TBtgmPnDdmE64PTqJ";
  await expect(page.getByTestId(`s06-row-${mint}`)).toContainText("Octokn");
  await page.getByTestId(`s06-open-${mint}`).click();
  await expect(page.getByTestId("s06-exact")).toHaveText("1.23456789 OTK");
  await expect(page.getByTestId("s06-identity")).toHaveText("Octokn · Built-in token list · 9 decimals");
  await expect(page.getByTestId("s06-mint")).toHaveText(mint);
  await expect(page.getByTestId("s06-holding")).not.toContainText("USDC");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.getByTestId("s06-detail-send-0").click();
  await expect(page.getByTestId("s07-asset")).toContainText("OTK");
  await expect(page.getByTestId("s07-identity")).toContainText(mint);
  await expect(page.getByTestId("s07-identity")).toContainText("Octokn · Built-in token list · 9 decimals");
});

test("find vault validates the complete index and never saves a preview or URL", async ({ page }) => {
  await open(page, "default", "vault=7");
  await expect(page.getByTestId("s06-unavailable")).toBeVisible();
  await page.getByTestId("find-vault").click();
  const input = page.getByTestId("find-vault-index");
  const save = page.getByTestId("find-vault-save");
  const address = page.getByTestId("find-vault-address");
  await expect(input).toHaveValue("7");
  await expect(address).toBeVisible();
  const seventh = await address.innerText();
  expect(seventh).toMatch(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
  for (const invalid of ["1e2", "07", "-1", "", "256", "7.2", " 7"]) {
    await input.fill(invalid);
    await expect(address).toHaveCount(0);
    await expect(save).toBeDisabled();
  }
  await input.fill("255");
  await expect(save).toBeEnabled();
  await expect(address).not.toHaveText(seventh);
  const dialog = page.getByRole("dialog");
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await page.keyboard.press("Escape");
  await expect(dialog).not.toBeVisible();
  await expect(page.getByTestId("find-vault")).toBeFocused();
  expect(await page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith("opensquadron.vaults.")))).toEqual([]);
});

test("a link may open the vault finder but cannot choose or save an extra vault", async ({ page }) => {
  await open(page, "default", "findVault=1&vault=8");
  const input = page.getByTestId("find-vault-index");
  await expect(input).toBeVisible();
  await expect(input).toHaveValue("");
  await expect(page.getByTestId("find-vault-save")).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(/\/assets\?vault=8$/);
  await expect(page.getByTestId("s06-unavailable")).toBeVisible();
});

test("an unreadable local vault list is visible and reset only by explicit confirmation", async ({ page }) => {
  await open(page);
  const key = await page.evaluate(() => {
    const storageKey = "opensquadron.vaults.v1.mainnet-beta." + location.pathname.split("/")[2];
    localStorage.setItem(storageKey, "invalid");
    window.dispatchEvent(new StorageEvent("storage", { storageArea: localStorage, key: storageKey }));
    return storageKey;
  });
  await expect(page.getByText("Your saved vault list couldn’t be read.", { exact: false })).toBeVisible();
  await page.getByTestId("find-vault").click();
  await page.getByTestId("find-vault-index").fill("7");
  await expect(page.getByTestId("find-vault-save")).toBeDisabled();
  await page.getByRole("button", { name: "Reset saved list" }).click();
  expect(await page.evaluate(k => localStorage.getItem(k), key)).toBe("invalid");
  await page.getByRole("button", { name: "Confirm reset" }).click();
  await expect(page.getByTestId("find-vault-save")).toBeEnabled();
  expect(await page.evaluate(k => localStorage.getItem(k), key)).toBeNull();
});
