import { test, expect, type Page } from "@playwright/test";
import { expectReadable } from "../../../../e2e/support/readability.ts";
import { STORAGE_KEY } from "../../../app/settings.ts";
import { openFixture } from "../../members/tests/openFixture.ts";
import { walletInit, type WalletControl } from "../../send/check/fakeWallet.ts";
import { createPeriodFixture, providers, type Failure } from "./periodFixture.ts";

const at = 1_728_087_638;
const { snapshot } = createPeriodFixture(at).chain;
const daily = snapshot.spendingLimits[0]!;
const once = snapshot.spendingLimits[1]!;
type Fixture = Window & {
  periodChain: ReturnType<typeof createPeriodFixture>["chain"];
  __sendWallet: WalletControl;
};

async function open(page: Page, watch = false, second: string | null = providers.rpcSecondary) {
  await page.route("**/*", route => new URL(route.request().url()).hostname === "localhost" ? route.continue() : route.abort());
  await page.clock.setFixedTime(at * 1000);
  await page.addInitScript(walletInit, { address: daily.members[0]! });
  await page.addInitScript(({ settings, storage, address }) => {
    localStorage.setItem(storage, JSON.stringify(settings));
    if (address) localStorage.setItem("opensquadron.watch.v1", address);
  }, { storage: STORAGE_KEY, settings: { ...providers, rpcSecondary: second }, address: watch ? daily.members[0]! : null });
  await openFixture(page, "/src/features/limits/tests/harness.html?state=period", "s31");
  await expect(page.getByTestId("s31-check-0")).toBeEnabled();
  await expect(page.getByTestId("s31-add")).toHaveCount(0);
  expect(await calls(page)).toBe(0);
}
const calls = (page: Page) => page.evaluate(() => (window as unknown as Fixture).periodChain.calls.length);
const setMode = (page: Page, mode: Failure) =>
  page.evaluate(mode => { (window as unknown as Fixture).periodChain.mode = mode; }, mode);
test.afterEach(async ({ page }) => {
  expect(await page.evaluate(() => (window as unknown as Fixture).__sendWallet.calls)).toBe(0);
});

test("watch-only keyboard search checks just the selected cap and keeps spenders, exact currency and recipients visible", async ({ page }) => {
  await open(page, true);
  const row = page.getByTestId("s31-limit-0");
  const period = page.getByTestId("s31-period-0");
  await page.getByTestId("s31-search").fill(daily.destinations[0]!);
  await expect(page.getByTestId("s31-count")).toContainText("1 of 2 shown");
  await expect(page.getByTestId("s31-spenders-0")).toContainText("Watching");
  for (const key of daily.members) await expect(page.getByTestId("s31-spenders-0")).toContainText(key);
  await expect(page.getByTestId("s31-recipients-0")).toContainText(daily.destinations[0]!);
  await expect(row).toContainText("0.0000 SOL");
  const button = row.getByRole("button", { name: /Check period for Vault 0/ });
  await button.focus();
  await page.keyboard.press("Enter");
  const outcome = period.getByTestId("s31-cap-result");
  await expect(outcome).toContainText("1.5000 SOL");
  await expect(outcome).toContainText("A successful use would reset");
  await expect(outcome).toContainText("more than 24 hours later");
  await expect(outcome).toContainText("EDT");
  await expect(outcome).toContainText("Both chain clocks");
  await expect(outcome).toContainText("It doesn’t verify vault funds, authorize a payment or simulate one.");
  await expect(page.getByTestId("s31-check-0")).toBeFocused();
  await expectReadable(row);
  expect(await calls(page)).toBe(6);
  await page.getByTestId("s31-clear").click();
  await expect(page.getByTestId("s31-period-1").getByTestId("s31-cap-result")).toHaveCount(0);
  await page.getByTestId("s31-check-1").click();
  const one = page.getByTestId("s31-period-1");
  await expect(one).toContainText("0 base units");
  await expect(one).toContainText(once.mint);
  await expect(one).toContainText("It never resets.");
  await expect(page.getByTestId("s31-recipients-1")).toContainText("Any address");
  await expectReadable(page.getByTestId("s31-limit-1"));
  expect(await calls(page)).toBe(12);
});

test("two clocks at equality keep zero, clocks across the boundary withhold, both one second later restore", async ({ page }) => {
  await open(page);
  const period = page.getByTestId("s31-period-0");
  const button = page.getByTestId("s31-check-0");
  await page.evaluate(() => { (window as unknown as Fixture).periodChain.at--; });
  await button.click();
  await expect(period).toContainText("No reset yet");
  await expect(period).toContainText("0.0000 SOL");
  await page.evaluate(() => { (window as unknown as Fixture).periodChain.at++; });
  await setMode(page, "straddle");
  await button.click();
  await expect(period).toContainText("don’t confirm the same period");
  await expect(page.getByTestId("s31-cap-result")).toHaveCount(0);
  await setMode(page, "none");
  await button.click();
  await expect(period).toContainText("1.5000 SOL");
  await page.clock.setFixedTime((at + 60) * 1000);
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(period).toContainText("This check expired");
  await expect(page.getByTestId("s31-cap-result")).toHaveCount(0);
  expect(await calls(page)).toBe(18);
});

test("a stale clock, provider mismatch and removed limit never leave a previous cap visible", async ({ page }) => {
  await open(page);
  const period = page.getByTestId("s31-period-0");
  const button = page.getByTestId("s31-check-0");
  await button.click();
  await expect(period).toContainText("1.5000 SOL");
  for (const [mode, words] of [["stale", "recent reading"], ["diverge", "different records"],
    ["otherNetwork", "selected network"], ["failure", "both providers"], ["missing", "may have been removed"]] as const) {
    await setMode(page, mode);
    await button.click();
    await expect(period).toContainText(words);
    await expect(period).not.toContainText(/SECRET|bravo|alpha/);
    await expect(period.getByTestId("s31-cap-result")).toHaveCount(0);
  }
  await expect(button).toHaveText("Refresh list");
  await setMode(page, "none");
  await button.click();
  await expect(button).toHaveText("Check period");
  await button.click();
  await expect(period).toContainText("1.5000 SOL");
  await setMode(page, "role");
  await button.click();
  await expect(period).toContainText("The squadron or limit changed");
  await expect(period.getByTestId("s31-cap-result")).toHaveCount(0);
});

test("a cancelled, filtered or retargeted request cannot complete into the next scope", async ({ page }) => {
  await open(page);
  const button = page.getByTestId("s31-check-0");
  const status = page.getByTestId("s31-period-0");
  await setMode(page, "hold");
  await button.click();
  await expect.poll(() => calls(page)).toBe(6);
  await expect(button).toHaveText("Cancel check");
  await button.press("Space");
  await expect(status).toContainText("Check cancelled");
  await button.click();
  await expect.poll(() => calls(page)).toBe(12);
  await page.getByTestId("s31-search").fill("unmatched");
  await expect(button).toHaveCount(0);
  await page.getByTestId("s31-clear").click();
  await expect(button).toHaveText("Check period");
  await button.click();
  await expect.poll(() => calls(page)).toBe(18);
  await page.evaluate(key => {
    const settings = JSON.parse(localStorage.getItem(key)!);
    localStorage.setItem(key, JSON.stringify({ ...settings, rpcSecondary: null }));
    window.dispatchEvent(new StorageEvent("storage", { key }));
  }, STORAGE_KEY);
  await expect(button).toHaveText("Check period");
  expect(await page.evaluate(() => (window as unknown as Fixture).periodChain.aborted)).toBe(3);
  await button.click();
  await expect(status).toContainText("Choose two independent RPC providers");
  await expect(status.getByRole("link", { name: "RPC settings" })).toHaveAttribute("href", "/settings");
  await expectReadable(status);
  await expect(page.getByTestId("s31-cap-result")).toHaveCount(0);
  expect(await calls(page)).toBe(18);
});
