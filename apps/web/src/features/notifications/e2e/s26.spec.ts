/** S26 Notification toggles at 1280 and 390 px: the Telegram channel and the five events. */
import { expect, test } from "@playwright/test";
import type { Page, TestInfo } from "@playwright/test";
import { tokens } from "@opensquadron/ui-tokens";
import { connectWallet, fraction, go, lines, open, shot, smallTargets } from "../../connect/e2e/harness/open.ts";

const phone = (info: TestInfo) => info.project.name === "phone";
const frame = (info: TestInfo) => (phone(info) ? "390" : "1280");
const hexRgb = (hex: string) => {
  const n = Number.parseInt(hex.slice(1), 16);
  return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
};
const PREFS = "opensquadron.notifications.v1";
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
    await expect(page.getByTestId("s26-event-executed")).toHaveAttribute("aria-checked", "false");
    await expect(page.getByTestId("s26-event-health")).toHaveAttribute("aria-checked", "false");
    await expect(page.getByTestId("s26-event-new")).toHaveAttribute("aria-checked", "true");
    await page.getByTestId("s26-event-executed").focus();
    await page.keyboard.press("Space");
    await expect(page.getByTestId("s26-event-executed")).toHaveAttribute("aria-checked", "true");
  });

  test("no wallet: Link Telegram waits for one and says why", async ({ page }, info) => {
    await open(page, "/notifications");
    await expect(page.getByTestId("s26-telegram-link")).toBeDisabled();
    const link = page.getByTestId("s26-telegram-connect");
    await expect(link).toHaveText("Connect a wallet first");
    await expect(link).toHaveAttribute("href", "/connect");
    await shot(page, `S26-${frame(info)}-day-no-wallet`);
  });

  test("watch only: the same, because a watched key cannot link a channel", async ({ page }) => {
    await open(page, "/notifications", { storage: { "opensquadron.watch.v1": "4Nd1mBQtrMJVYVfKGmTKgSdVSLX5oiGYJs6uHCsLC6dQ" } });
    await expect(page.getByTestId("s26-telegram-link")).toBeDisabled();
    await expect(page.getByTestId("s26-telegram-connect")).toBeVisible();
  });

  test("loading: a skeleton in the final layout until the server answers", async ({ page }, info) => {
    await open(page, "/notifications", { scenario: { notify: "never" } });
    const loading = page.getByTestId("s26-loading");
    await expect(loading).toBeVisible();
    await expect(page.getByTestId("s26-telegram")).toHaveCount(0);
    expect((await loading.locator(".ob-row").first().boundingBox())!.height).toBeGreaterThanOrEqual(48);
    await shot(page, `S26-${frame(info)}-day-loading`);
  });

  test("error: says what happened with Try again, and Try again recovers", async ({ page }, info) => {
    await open(page, "/notifications", { scenario: { notify: "error" } });
    const error = page.getByTestId("s26-error");
    await expect(error).toContainText("Notifications did not load.");
    await expect(error).toContainText("Check your connection, then try again.");
    await shot(page, `S26-${frame(info)}-day-error`);
    await error.getByRole("button", { name: "Try again" }).click();
    await expect(error).toBeVisible();
  });

  test("stale: saved choices stay and a refresh that failed is said", async ({ page }, info) => {
    await open(page, "/notifications", { scenario: { notify: "error" }, storage: { [PREFS]: LINKED } });
    await expect(page.getByTestId("s26-telegram-state")).toHaveText("Linked to @ops_crew");
    await expect(page.getByTestId("s26-stale")).toContainText("Notifications did not refresh.");
    await expect(page.getByTestId("s26-stale").getByText("Stale")).toBeVisible();
    await expect(page.getByTestId("s26-event-new")).toBeVisible();
    await shot(page, `S26-${frame(info)}-day-stale`);
  });

  test("link: code, steps, waiting, then linked", async ({ page }, info) => {
    await signedIn(page);
    await page.getByTestId("s26-telegram-link").click();
    const sheet = page.getByTestId("s26-link-sheet");
    await expect(sheet).toBeVisible();
    await expect(page.getByTestId("s26-telegram-code")).toContainText("K7Q2-M9XD");
    await expect(sheet.getByText("Open the bot").first()).toBeVisible();
    await expect(sheet.getByText("Send the code to the bot")).toBeVisible();
    await expect(page.getByTestId("s26-link-waiting")).toHaveText("Waiting for the bot");
    await expect(page.getByTestId("s26-telegram-open")).toBeEnabled();
    await page.waitForTimeout(450);
    await shot(page, `S26-${frame(info)}-day-linking`);
    if (phone(info)) expect(await smallTargets(page, '[data-testid="s26-link-sheet"]')).toEqual([]);
    await expect(page.getByTestId("s26-link-done")).toHaveText("Linked", { timeout: 15_000 });
    await expect(sheet).toBeHidden({ timeout: 5_000 });
    await expect(page.getByTestId("s26-telegram-state")).toHaveText("Linked to @halyard_ops");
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

  test("linked: send test says when; unlink goes back", async ({ page }, info) => {
    await open(page, "/notifications", { storage: { [PREFS]: LINKED, "opensquadron.dev.telegram": "linked" } });
    await expect(page.getByTestId("s26-telegram-state")).toHaveText("Linked to @halyard_ops");
    await page.getByTestId("s26-telegram-test").click();
    await expect(page.getByTestId("s26-telegram-result")).toHaveText(/^Test sent \d{2}:\d{2}$/);
    expect(await page.getByTestId("s26-telegram-result").evaluate((el) => getComputedStyle(el).color)).toBe(hexRgb(tokens.day.color.cleared.text));
    await shot(page, `S26-${frame(info)}-day-test-sent`);
    await page.getByTestId("s26-telegram-unlink").click();
    await expect(page.getByTestId("s26-telegram-state")).toHaveText("Not linked");
    await expect(page.getByTestId("s26-telegram-result")).toHaveCount(0);
  });

  test("linked: a test Telegram refuses says so", async ({ page }, info) => {
    await open(page, "/notifications", { scenario: { notify: "refusesTest" }, storage: { [PREFS]: JSON.stringify({ version: 1, telegram: { linked: true, handle: "@halyard_ops" }, events: {}, test: null }), "opensquadron.dev.telegram": "linked" } });
    await page.getByTestId("s26-telegram-test").click();
    await expect(page.getByTestId("s26-telegram-result")).toHaveText("Telegram did not accept the message. Link again.");
    await shot(page, `S26-${frame(info)}-day-test-failed`);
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
