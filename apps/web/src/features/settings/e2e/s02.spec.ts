/** S02 Settings at 1280 and 390 px: endpoints and their test, network, notifications summary. */
import { expect, test } from "@playwright/test";
import type { Page, TestInfo } from "@playwright/test";
import { fraction, lines, open, shot, smallTargets } from "../../connect/e2e/harness/open.ts";

const phone = (info: TestInfo) => info.project.name === "phone";
const frame = (info: TestInfo) => (phone(info) ? "390" : "1280");
const SETTINGS = "opensquadron.settings.v1";
const settings = (s: object) => JSON.stringify({ version: 1, network: "mainnet-beta", serverUrl: "", rpcPrimary: null, rpcSecondary: null, explorer: "solscan", ...s });
const ONE = "api.mainnet-beta.solana.com";
const TWO = "solana-rpc.publicnode.com";
const pair = { storage: { [SETTINGS]: settings({ rpcSecondary: `https://${TWO}` }) } };
const chipWidth = async (page: Page, n: 1 | 2) => Math.round((await page.getByTestId(`s02-rpc-${n}-latency`).boundingBox())!.width);

test.describe("S02 settings", () => {
  test("default: groups in order, endpoints first, rows at least 48 px", async ({ page }, info) => {
    await open(page, "/settings", pair);
    await expect(page.getByRole("heading", { name: "Settings", level: 1 })).toBeVisible();
    // Group order: Endpoints, Network, Notifications (Device and Address book are absent; see the pull request).
    const heads = await page.locator("main h2").allInnerTexts();
    expect(heads.map((h) => h.toLowerCase())).toEqual(["endpoints", "network", "notifications"]);
    // The endpoints group starts no lower than 0.20 (phone) or 0.22 (desktop) of the window height.
    const top = (await page.locator("main h2").first().boundingBox())!.y / page.viewportSize()!.height;
    expect(top).toBeLessThanOrEqual(phone(info) ? 0.2 : 0.22);
    // The column is at most 520 px (desktop) and fills the phone.
    const card = await page.getByTestId("s02-rpc-1").locator("xpath=ancestor::ul[1]").boundingBox();
    if (phone(info)) expect(Math.round(card!.width)).toBe(390 - 32);
    else expect(card!.width).toBeLessThanOrEqual(520);
    for (const id of ["s02-rpc-1", "s02-rpc-2", "s02-server", "s02-network", "s02-explorer", "s02-notifications"]) {
      expect((await page.getByTestId(id).boundingBox())!.height).toBeGreaterThanOrEqual(48);
    }
    // Hosts are mono, one line, no cut at this width.
    await expect(page.getByTestId("s02-rpc-1")).toContainText(ONE);
    await expect(page.getByTestId("s02-rpc-2")).toContainText(TWO);
    expect(await lines(page, '[data-testid="s02-rpc-1"] .ob-row__name')).toBe(1);
    // Group gap: 24 px (phone) or 32 px (desktop) between one card and the next placard.
    const first = await page.locator("main ul").first().boundingBox();
    const next = await page.locator("main h2").nth(1).boundingBox();
    const gap = next!.y - (first!.y + first!.height);
    expect(gap).toBeGreaterThanOrEqual(24);
    await expect(page.getByTestId("s02-rpc-test")).toHaveText("Test endpoints");
    await expect(page.getByTestId("s02-server")).toContainText("None");
    await expect(page.getByTestId("s02-network")).toContainText("Mainnet");
    await expect(page.getByTestId("s02-explorer")).toContainText("Solscan");
    await expect(page.getByTestId("s02-notifications-summary")).toHaveText("Not linked");
    await expect(page.getByTestId("s02-app-lock")).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await shot(page, `S02-${frame(info)}-day-default`);
  });

  test("hit areas are at least 44 px on a phone", async ({ page }, info) => {
    test.skip(!phone(info));
    await open(page, "/settings", pair);
    await expect(page.getByTestId("s02-rpc-1")).toBeVisible();
    expect(await smallTargets(page)).toEqual([]);
  });

  test("test: both answer and agree at one slot; the latency chip never changes width", async ({ page }, info) => {
    await open(page, "/settings", { ...pair, rpc: { [ONE]: { slot: 318204551, delayMs: 300 }, [TWO]: { slot: 318204549, delayMs: 300 } } });
    const idle = [await chipWidth(page, 1), await chipWidth(page, 2)];
    await page.getByTestId("s02-rpc-test").click();
    await expect(page.getByTestId("s02-rpc-1-latency")).toHaveText("Testing");
    await expect(page.getByTestId("s02-rpc-test")).toBeDisabled();
    await expect(page.getByTestId("s02-rpc-test")).toContainText("Testing");
    const during = [await chipWidth(page, 1), await chipWidth(page, 2)];
    await shot(page, `S02-${frame(info)}-day-testing`);
    await expect(page.getByTestId("s02-rpc-result")).toHaveText("Both endpoints answer and agree at slot 318,204,551.");
    await expect(page.getByTestId("s02-rpc-1-latency")).toHaveText(/^\d+ ms$/);
    const after = [await chipWidth(page, 1), await chipWidth(page, 2)];
    expect(during).toEqual(idle);
    expect(after).toEqual(idle);
    await expect(page.getByTestId("s02-rpc-1-dot")).toHaveAttribute("aria-label", "Healthy");
    expect(await page.getByTestId("s02-rpc-result").evaluate((el) => getComputedStyle(el).color)).toBe("rgb(21, 120, 74)");
    await shot(page, `S02-${frame(info)}-day-pass`);
  });

  test("test: one endpoint does not answer", async ({ page }, info) => {
    await open(page, "/settings", { ...pair, rpc: { [ONE]: { slot: 318204551 }, [TWO]: { slot: 0, fail: true } } });
    await page.getByTestId("s02-rpc-test").click();
    await expect(page.getByTestId("s02-rpc-result")).toHaveText("Endpoint 2 did not answer.");
    await expect(page.getByTestId("s02-rpc-2-dot")).toHaveAttribute("aria-label", "Stopped");
    await expect(page.getByTestId("s02-rpc-1-dot")).toHaveAttribute("aria-label", "Healthy");
    await shot(page, `S02-${frame(info)}-day-failing`);
  });

  test("test: two endpoints that disagree are a stop", async ({ page }) => {
    await open(page, "/settings", { ...pair, rpc: { [ONE]: { slot: 318204551, data: "AQ==" }, [TWO]: { slot: 318204551, data: "Ag==" } } });
    await page.getByTestId("s02-rpc-test").click();
    await expect(page.getByTestId("s02-rpc-result")).toHaveText("Endpoints disagree. Nothing to sign.");
  });

  test("no second endpoint: Endpoint 2 says None and the test says it did not answer", async ({ page }) => {
    await open(page, "/settings", { rpc: { [ONE]: { slot: 318204551 } } });
    await expect(page.getByTestId("s02-rpc-2")).toContainText("None");
    await page.getByTestId("s02-rpc-test").click();
    await expect(page.getByTestId("s02-rpc-result")).toHaveText("Endpoint 2 did not answer.");
  });

  test("two hosts of one provider are refused: a stored pair keeps only Endpoint 1", async ({ page }) => {
    // One registrable domain is one operator; the signing read refuses such a pair, so Settings never holds one.
    await open(page, "/settings", { storage: { [SETTINGS]: settings({ rpcPrimary: "https://a.rpcpool.com", rpcSecondary: "https://b.rpcpool.com" }) } });
    await expect(page.getByTestId("s02-rpc-1")).toContainText("a.rpcpool.com");
    await expect(page.getByTestId("s02-rpc-2")).toContainText("None");
    await expect(page.getByTestId("s02-rpc-result")).toHaveCount(0);
  });

  test("two hosts of one provider are refused: Save says to use two providers", async ({ page }, info) => {
    await open(page, "/settings", { storage: { [SETTINGS]: settings({ rpcPrimary: "https://a.rpcpool.com" }) }, rpc: { "b.rpcpool.com": { slot: 318204551 } } });
    await page.getByTestId("s02-rpc-2").click();
    const url = page.getByTestId("s02-edit-url");
    await url.fill("https://b.rpcpool.com");
    await page.getByTestId("s02-edit-test").click();
    await expect(page.getByTestId("s02-edit-result")).toHaveText(/^\d+ ms$/);
    await page.getByTestId("s02-edit-save").click();
    await expect(page.getByTestId("s02-edit-error")).toHaveText("Both endpoints are the same provider. Use two providers.");
    await expect(page.getByTestId("s02-edit")).toBeVisible();
    await page.waitForTimeout(450);
    await shot(page, `S02-${frame(info)}-day-same-provider`);
  });

  test("edit endpoint: invalid URL, a test that must answer, then Save", async ({ page }, info) => {
    await open(page, "/settings", { ...pair, rpc: { "rpc.example-two.test": { slot: 318204551 } } });
    await page.getByTestId("s02-rpc-1").click();
    const url = page.getByTestId("s02-edit-url");
    await expect(page.getByTestId("s02-edit")).toContainText("Edit endpoint");
    await expect(url).toHaveValue(`https://${ONE}`);
    expect(await url.evaluate((el) => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(16);
    await url.fill("http://example.org");
    await expect(page.getByTestId("s02-edit-error")).toHaveText("That is not an https URL.");
    await expect(page.getByTestId("s02-edit-save")).toBeDisabled();
    await page.waitForTimeout(450);
    await shot(page, `S02-${frame(info)}-day-edit`);
    // Save stays off until the test answers.
    await url.fill("https://rpc.example-two.test");
    await expect(page.getByTestId("s02-edit-error")).toHaveCount(0);
    await expect(page.getByTestId("s02-edit-save")).toBeDisabled();
    await page.getByTestId("s02-edit-test").click();
    await expect(page.getByTestId("s02-edit-result")).toHaveText(/^\d+ ms$/);
    await expect(page.getByTestId("s02-edit-save")).toBeEnabled();
    // Changing the URL after the test turns Save off again.
    await url.fill("https://rpc.example-two.test/x");
    await expect(page.getByTestId("s02-edit-save")).toBeDisabled();
    await url.fill("https://rpc.example-two.test");
    await page.getByTestId("s02-edit-test").click();
    await page.getByTestId("s02-edit-save").click();
    await expect(page.getByTestId("s02-edit")).toBeHidden();
    await expect(page.getByTestId("s02-rpc-1")).toContainText("rpc.example-two.test");
    expect(JSON.parse(await page.evaluate((k) => localStorage.getItem(k) ?? "{}", SETTINGS)).rpcPrimary).toBe("https://rpc.example-two.test");
  });

  test("edit endpoint: the same provider as the other one cannot be saved", async ({ page }) => {
    await open(page, "/settings", { ...pair, rpc: { "other.publicnode.com": { slot: 318204551 } } });
    await page.getByTestId("s02-rpc-1").click();
    await page.getByTestId("s02-edit-url").fill("https://other.publicnode.com");
    await page.getByTestId("s02-edit-test").click();
    await expect(page.getByTestId("s02-edit-save")).toBeEnabled();
    await page.getByTestId("s02-edit-save").click();
    await expect(page.getByTestId("s02-edit-error")).toHaveText("Both endpoints are the same provider. Use two providers.");
  });

  test("edit endpoint: a test that gets no answer says which endpoint", async ({ page }) => {
    await open(page, "/settings", { ...pair, rpc: { "down.example.test": { slot: 0, fail: true } } });
    await page.getByTestId("s02-rpc-2").click();
    await page.getByTestId("s02-edit-url").fill("https://down.example.test");
    await page.getByTestId("s02-edit-test").click();
    await expect(page.getByTestId("s02-edit-result")).toHaveText("Endpoint 2 did not answer.");
    await expect(page.getByTestId("s02-edit-save")).toBeDisabled();
  });

  test("server: no server, a bad URL, then a server", async ({ page }) => {
    await open(page, "/settings", pair);
    await page.getByTestId("s02-server").click();
    await page.getByTestId("s02-server-url").fill("https://api.example.org/v1");
    await page.getByTestId("s02-server-save").click();
    await expect(page.getByTestId("s02-server-error")).toHaveText("That is not an https URL.");
    await page.getByTestId("s02-server-url").fill("https://api.example.org");
    await page.getByTestId("s02-server-save").click();
    await expect(page.getByTestId("s02-server")).toContainText("api.example.org");
    // Clearing it goes back to None.
    await page.getByTestId("s02-server").click();
    await page.getByTestId("s02-server-url").fill("");
    await page.getByTestId("s02-server-save").click();
    await expect(page.getByTestId("s02-server")).toContainText("None");
  });

  test("explorer: choose one of three", async ({ page }) => {
    await open(page, "/settings", pair);
    await page.getByTestId("s02-explorer").click();
    await expect(page.getByTestId("s02-explorer-sheet").getByRole("button")).toHaveCount(4); // three choices and Close
    await page.getByTestId("s02-explorer-solanafm").click();
    await expect(page.getByTestId("s02-explorer")).toContainText("SolanaFM");
  });

  test("notifications row reads this screen's state and opens it", async ({ page }) => {
    await open(page, "/settings", {
      ...pair,
      storage: { ...pair.storage, "opensquadron.notifications.v1": JSON.stringify({ version: 1, telegram: { linked: true, handle: "@ops_crew" }, events: {}, test: null }) },
    });
    await expect(page.getByTestId("s02-notifications-summary")).toHaveText("Telegram on");
    await page.getByTestId("s02-notifications").click();
    await expect(page).toHaveURL(/\/notifications$/);
  });

  test("320 px: nothing clips or scrolls sideways", async ({ page }, info) => {
    test.skip(!phone(info));
    await page.setViewportSize({ width: 320, height: 640 });
    await open(page, "/settings", { storage: { [SETTINGS]: settings({ rpcPrimary: "https://a-very-long-subdomain-name.provider-example.com", rpcSecondary: "https://solana-rpc.publicnode.com" }) } });
    await expect(page.getByTestId("s02-rpc-1")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    expect(await lines(page, '[data-testid="s02-rpc-1"] .ob-row__name')).toBe(1);
    await shot(page, "S02-320-day-default");
  });
});
