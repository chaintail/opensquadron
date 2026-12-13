/** S26 Notification toggles at 1280 and 390 px: the Telegram channel and the five events. */
import { expect, test } from "@playwright/test";
import type { Page, TestInfo } from "@playwright/test";
import { LEGACY_PREFS_KEY, prefsKey } from "../store.ts";
import { WALLET_KEY } from "../../connect/e2e/harness/wallet.ts";
import { tokens } from "@opensquadron/ui-tokens";
import { connectWallet, fraction, go, lines, open, shot, smallTargets } from "../../connect/e2e/harness/open.ts";

const phone = (info: TestInfo) => info.project.name === "phone";
const frame = (info: TestInfo) => (phone(info) ? "390" : "1280");
const hexRgb = (hex: string) => {
  const n = Number.parseInt(hex.slice(1), 16);
  return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
};
const PREFS = prefsKey("mainnet-beta", "", "wallet", WALLET_KEY);
const CHANNEL = `opensquadron.dev.telegram.${PREFS}`;
const LINKED = JSON.stringify({ version: 1, telegram: { linked: true, handle: "@ops_crew" }, events: {}, test: null });
const EVENTS = ["new", "approval", "unlocked", "executed", "health"] as const;

async function signedIn(page: Page, extra: Parameters<typeof open>[2] = {}) {
  await open(page, "/notifications", { wallets: ["Phantom"], ...extra });
  await connectWallet(page);
  await go(page, "/notifications");
}

test.describe("S26 notifications", () => {
  test("default: channels first, events under it, rows meet the numeric targets", async ({ page }, info) => {
    await signedIn(page);
    await expect(page.getByRole("heading", { name: "Notifications", level: 1 })).toBeVisible();
    await expect(page.getByTestId("s26-telegram")).toBeVisible();
    await expect(page.getByTestId("s26-telegram-state")).toHaveText("Not linked");
    await expect(page.getByTestId("s26-preview")).toContainText("No Telegram messages are sent.");
    await expect(page.getByTestId("s26-local")).toContainText("These choices don’t start notifications.");
    const heads = await page.locator("main h2:visible").allInnerTexts();
    expect(heads.map((h) => h.toLowerCase())).toEqual(["channels", "events"]);
    // The channels card sits under the top bar, screen head and section head (Onyx layout.appBar / topBar, controlHeightSmall, space.5 / space.6).
    const vh = page.viewportSize()!.height;
    const chrome = phone(info)
      ? tokens.layout.appBar + tokens.space[1] + tokens.space[1] + tokens.layout.controlHeightSmall + tokens.space[5]
      : tokens.layout.topBar + tokens.space[2] + tokens.space[1] + tokens.layout.controlHeightSmall + tokens.space[6];
    const headH = tokens.layout.tagHeight + tokens.space[1] + tokens.space[2];
    expect(await fraction(page, "s26-telegram")).toBeLessThanOrEqual((chrome + headH) / vh + 0.01);
    // Five events, each a row of at least 48 px (phone 56) with a 44 x 26 switch.
    const labels = ["New proposal", "Approval", "Unlocked to execute", "Executed", "Position health"];
    for (const [i, id] of EVENTS.entries()) {
      const toggle = page.getByTestId(`s26-event-${id}`);
      await expect(toggle).toHaveAttribute("role", "switch");
      await expect(toggle).toHaveAttribute("aria-checked", "true");
      await expect(toggle).toHaveAttribute("aria-label", labels[i]!);
      const row = await toggle.locator("xpath=ancestor::li[1]").boundingBox();
      expect(row!.height).toBeGreaterThanOrEqual(phone(info) ? tokens.layout.touchTarget + tokens.space[2] : tokens.layout.touchTarget);
      const box = await toggle.boundingBox();
      expect([Math.round(box!.width), Math.round(box!.height)]).toEqual([44, 26]);
    }
    const card = await page.getByTestId("s26-telegram").boundingBox();
    if (phone(info)) expect(Math.round(card!.width)).toBe(tokens.layout.phoneWidth - 2 * tokens.layout.gutterPhone);
    else expect(card!.width).toBeLessThanOrEqual(tokens.layout.readingMax);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    // Push and Webhook channels are not offered on the web.
    await expect(page.getByTestId("s26-push")).toHaveCount(0);
    await expect(page.getByTestId("s26-webhook")).toHaveCount(0);
    await shot(page, `S26-${frame(info)}-day-default`);
  });

  test("hit areas are at least 44 px on a phone", async ({ page }, info) => {
    test.skip(!phone(info));
    await signedIn(page);
    await expect(page.getByTestId("s26-telegram")).toBeVisible();
    expect(await smallTargets(page)).toEqual([]);
  });

  test("a toggle flips at once, keeps its state after a reload, and the whole row is the target", async ({ page }) => {
    await open(page, "/notifications");
    const executed = page.getByTestId("s26-event-executed");
    await executed.click();
    await expect(executed).toHaveAttribute("aria-checked", "false");
    await page.getByTestId("s26-event-health").locator("xpath=ancestor::div[contains(@class,'ob-row')][1]").click({ position: { x: 20, y: 10 } });
    await expect(page.getByTestId("s26-event-health")).toHaveAttribute("aria-checked", "false");
    await page.reload();
    await page.locator("main").waitFor();
    await expect(page.getByTestId("s26-event-executed")).toHaveAttribute("aria-checked", "false");
    await expect(page.getByTestId("s26-event-health")).toHaveAttribute("aria-checked", "false");
    await expect(page.getByTestId("s26-event-new")).toHaveAttribute("aria-checked", "true");
    await page.getByTestId("s26-event-executed").focus();
    await page.keyboard.press("Space");
    await expect(page.getByTestId("s26-event-executed")).toHaveAttribute("aria-checked", "true");
  });

  test("no wallet shows local choices without accessing a previous link", async ({ page }, info) => {
    await open(page, "/notifications", {
      storage: { [LEGACY_PREFS_KEY]: LINKED, [PREFS]: LINKED, [CHANNEL]: "linked" },
      scenario: { notify: "error" },
    });
    await expect(page.getByTestId("s26-telegram-link")).toHaveCount(0);
    await expect(page.getByTestId("s26-telegram-test")).toHaveCount(0);
    await expect(page.getByTestId("s26")).not.toContainText("@ops_crew");
    await expect(page.getByTestId("s26-telegram-connect")).toHaveAttribute("href", "/connect");
    await shot(page, `S26-${frame(info)}-day-no-wallet`);
  });

  test("a watched key cannot access that wallet’s channel", async ({ page }) => {
    await open(page, "/notifications", { storage: { "opensquadron.watch.v1": WALLET_KEY, [PREFS]: LINKED, [CHANNEL]: "linked" } });
    await expect(page.getByTestId("s26-telegram-link")).toHaveCount(0);
    await expect(page.getByTestId("s26-telegram-unlink")).toHaveCount(0);
    await expect(page.getByTestId("s26-telegram-connect")).toBeVisible();
    await expect(page.getByTestId("s26")).not.toContainText("@ops_crew");
  });

  test("a wallet switch keeps both event choices and links separate", async ({ page }) => {
    await signedIn(page, { wallets: ["Phantom", "Solflare"], storage: { [CHANNEL]: "linked" } });
    await expect(page.getByTestId("s26-telegram-state")).toHaveText("Preview linked to @halyard_ops");
    await page.getByTestId("s26-event-new").click();
    await go(page, "/connect");
    await page.getByTestId("s01-switch").click();
    await page.getByTestId("s01-wallet-solflare").click();
    await page.getByTestId("s01-switch").waitFor();
    await go(page, "/notifications");
    await expect(page.getByTestId("s26-telegram-state")).toHaveText("Not linked");
    await expect(page.getByTestId("s26-event-new")).toHaveAttribute("aria-checked", "true");
    await expect(page.getByTestId("s26-telegram-test")).toHaveCount(0);
    await go(page, "/connect");
    await page.getByTestId("s01-switch").click();
    await page.getByTestId("s01-wallet-phantom").click();
    await page.getByTestId("s01-switch").waitFor();
    await go(page, "/notifications");
    await expect(page.getByTestId("s26-telegram-state")).toHaveText("Preview linked to @halyard_ops");
    await expect(page.getByTestId("s26-event-new")).toHaveAttribute("aria-checked", "false");
  });

  test("event choices stay usable while the channel is loading", async ({ page }, info) => {
    await signedIn(page, { scenario: { notify: "never" } });
    const loading = page.getByTestId("s26-loading");
    await expect(loading).toBeVisible();
    await expect(page.getByTestId("s26-telegram")).toHaveCount(0);
    expect((await loading.locator(".ob-row").first().boundingBox())!.height).toBeGreaterThanOrEqual(48);
    await page.getByTestId("s26-event-new").click();
    await expect(page.getByTestId("s26-event-new")).toHaveAttribute("aria-checked", "false");
    await shot(page, `S26-${frame(info)}-day-loading`);
  });

  test("a server without Telegram retains preferences and shows no messaging controls", async ({ page }) => {
    await signedIn(page, { scenario: { notify: "off" }, storage: { [PREFS]: LINKED } });
    await expect(page.getByTestId("s26-off")).toContainText("Telegram unavailable");
    await expect(page.getByTestId("s26-off").getByRole("link", { name: "Server setup" })).toHaveAttribute("href", "/settings?help=server");
    await expect(page.getByTestId("s26-event-new")).toBeEnabled();
    await expect(page.getByTestId("s26-telegram-unlink")).toHaveCount(0);
    await expect(page.getByTestId("s26-telegram-link")).toHaveCount(0);
  });

  test("a failed status can be retried without changing event choices", async ({ page }, info) => {
    await signedIn(page, { scenario: { notify: "error" } });
    const error = page.getByTestId("s26-error");
    await expect(error).toContainText("Couldn’t check your Telegram link.");
    await page.getByTestId("s26-event-new").click();
    await shot(page, `S26-${frame(info)}-day-error`);
    await error.getByRole("button", { name: "Try again" }).click();
    await expect(error).toHaveCount(0);
    await expect(page.getByTestId("s26-telegram-state")).toHaveText("Not linked");
    await expect(page.getByTestId("s26-event-new")).toHaveAttribute("aria-checked", "false");
  });

  test("a stale channel cannot be tested or unlinked", async ({ page }, info) => {
    await signedIn(page, { scenario: { notify: "error" }, storage: { [PREFS]: LINKED } });
    await expect(page.getByTestId("s26-stale")).toHaveText("Last known link @ops_crew");
    await expect(page.getByTestId("s26-telegram-test")).toHaveCount(0);
    await expect(page.getByTestId("s26-telegram-unlink")).toHaveCount(0);
    await expect(page.getByTestId("s26-event-new")).toBeVisible();
    await shot(page, `S26-${frame(info)}-day-stale`);
  });

  test("link: code, steps, waiting, then linked", async ({ page }, info) => {
    await signedIn(page);
    await page.getByTestId("s26-telegram-link").click();
    const sheet = page.getByTestId("s26-link-sheet");
    await expect(sheet).toBeVisible();
    await expect(page.getByTestId("s26-telegram-code")).toContainText("K7Q2-M9XD");
    await expect(sheet).toContainText("Preview only.");
    await expect(page.getByTestId("s26-link-waiting")).toContainText("Waiting for confirmation");
    await expect(page.getByTestId("s26-telegram-open")).toHaveCount(0);
    await expect(sheet.getByRole("link")).toHaveCount(0);
    await page.waitForTimeout(450);
    await shot(page, `S26-${frame(info)}-day-linking`);
    if (phone(info)) expect(await smallTargets(page, '[data-testid="s26-link-sheet"]')).toEqual([]);
    await expect(sheet).toBeHidden({ timeout: 15_000 });
    await expect(page.getByTestId("s26-telegram-state")).toHaveText("Preview linked to @halyard_ops");
    await expect(page.getByTestId("s26-telegram-link")).toHaveCount(0);
    await shot(page, `S26-${frame(info)}-day-linked`);
  });

  test("link: the sheet can be closed while waiting and the screen stays unlinked", async ({ page }) => {
    await signedIn(page);
    await page.getByTestId("s26-telegram-link").click();
    await expect(page.getByTestId("s26-link-sheet")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("s26-link-sheet")).toBeHidden();
    await expect(page.getByTestId("s26-telegram-state")).toHaveText("Not linked");
  });

  test("the simulated test is clearly marked and unlink clears its result", async ({ page }, info) => {
    await signedIn(page, { storage: { [PREFS]: LINKED, [CHANNEL]: "linked" } });
    await expect(page.getByTestId("s26-telegram-state")).toHaveText("Preview linked to @halyard_ops");
    await page.getByTestId("s26-telegram-test").click();
    await expect(page.getByTestId("s26-telegram-result")).toHaveText("Preview test complete.");
    expect(await page.getByTestId("s26-telegram-result").evaluate((el) => getComputedStyle(el).color)).toBe(hexRgb(tokens.day.color.cleared.text));
    await shot(page, `S26-${frame(info)}-day-test-sent`);
    await page.getByTestId("s26-telegram-unlink").click();
    await expect(page.getByTestId("s26-telegram-state")).toHaveText("Not linked");
    await expect(page.getByTestId("s26-telegram-result")).toHaveCount(0);
  });

  test("a failed test is reported without claiming delivery", async ({ page }, info) => {
    await signedIn(page, { scenario: { notify: "refusesTest" }, storage: { [CHANNEL]: "linked" } });
    await page.getByTestId("s26-telegram-test").click();
    await expect(page.getByTestId("s26-telegram-result")).toContainText("Couldn’t confirm the test.");
    await shot(page, `S26-${frame(info)}-day-test-failed`);
  });

  test("an unlink error preserves the channel and explains the failure", async ({ page }) => {
    await signedIn(page, { scenario: { notify: "refusesUnlink" }, storage: { [CHANNEL]: "linked" } });
    await page.getByTestId("s26-telegram-unlink").click();
    await expect(page.getByTestId("s26-unlink-error")).toContainText("Couldn’t unlink Telegram");
    await expect(page.getByTestId("s26-telegram-state")).toHaveText("Preview linked to @halyard_ops");
  });

  test("failed link confirmation offers a new code and can be cancelled", async ({ page }) => {
    await signedIn(page, { scenario: { notify: "brokenLink" } });
    await page.getByTestId("s26-telegram-link").click();
    await expect(page.getByTestId("s26-link-failed")).toContainText("Try again");
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(page.getByTestId("s26-link-waiting")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("s26-telegram-state")).toHaveText("Not linked");
  });

  test("320 px: nothing clips or scrolls sideways", async ({ page }, info) => {
    test.skip(!phone(info));
    await page.setViewportSize({ width: 320, height: 640 });
    await open(page, "/notifications", { storage: { [PREFS]: LINKED } });
    await expect(page.getByTestId("s26-telegram")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    expect(await lines(page, '[data-testid="s26-event-unlocked"] >> xpath=ancestor::li[1] >> .ob-row__name')).toBe(1);
    await shot(page, "S26-320-day-default");
  });
});

test("a late response after disconnect cannot save a handle or enable a channel", async ({ page }) => {
  await signedIn(page, { scenario: { notify: "lateChannel" } });
  await page.waitForFunction(() => !!window.__scenario?.finishChannel);
  await go(page, "/connect");
  await page.getByTestId("s01-disconnect").click();
  await expect(page.getByTestId("s01-wallet-phantom")).toBeVisible();
  await go(page, "/notifications");
  await expect(page.getByTestId("s26-telegram-connect")).toBeVisible();
  await page.evaluate(async () => {
    window.__scenario!.finishChannel!();
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  await expect(page.getByTestId("s26")).not.toContainText("@late_result");
  expect(await page.evaluate((key) => localStorage.getItem(key), PREFS)).toBeNull();
});
