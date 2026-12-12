/** S02 Settings at 1280 and 390 px: endpoints and their test, network, notifications summary. */
import { expect, test } from "@playwright/test";
import type { Page, TestInfo } from "@playwright/test";
import { tokens } from "@opensquadron/ui-tokens";
import { lines, open, shot, smallTargets } from "../../connect/e2e/harness/open.ts";

const phone = (info: TestInfo) => info.project.name === "phone";
const frame = (info: TestInfo) => (phone(info) ? "390" : "1280");
const hexRgb = (hex: string) => {
  const n = Number.parseInt(hex.slice(1), 16);
  return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
};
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
    const heads = await page.locator("main h2:visible").allInnerTexts();
    expect(heads.map((h) => h.toLowerCase())).toEqual(["rpc endpoints", "connection", "preferences"]);
    // The endpoints group starts no lower than 0.20 (phone) or 0.22 (desktop) of the window height.
    const top = (await page.locator("main h2:visible").first().boundingBox())!.y / page.viewportSize()!.height;
    expect(top).toBeLessThanOrEqual(phone(info) ? 0.2 : 0.22);
    // The column is at most layout.readingMax (desktop) and fills the phone inside layout.gutterPhone.
    const card = await page.getByTestId("s02-rpc-1").locator("xpath=ancestor::ul[1]").boundingBox();
    if (phone(info)) expect(Math.round(card!.width)).toBe(tokens.layout.phoneWidth - 2 * tokens.layout.gutterPhone);
    else expect(card!.width).toBeLessThanOrEqual(tokens.layout.readingMax);
    for (const id of ["s02-rpc-1", "s02-rpc-2", "s02-server", "s02-network", "s02-explorer", "s02-notifications"]) {
      expect((await page.getByTestId(id).boundingBox())!.height).toBeGreaterThanOrEqual(tokens.layout.touchTarget);
    }
    if (!phone(info)) await expect(page.getByTestId("s02-theme")).toBeInViewport({ ratio: 1 });
    // Hosts are mono, one line, no cut at this width.
    await expect(page.getByTestId("s02-rpc-1")).toContainText(ONE);
    await expect(page.getByTestId("s02-rpc-2")).toContainText(TWO);
    expect(await lines(page, '[data-testid="s02-rpc-1"] .ob-row__name')).toBe(1);
    // Group gap: 24 px (phone) or 32 px (desktop) between one card and the next placard.
    const first = await page.locator("main ul").first().boundingBox();
    const next = await page.locator("main h2:visible").nth(1).boundingBox();
    const gap = next!.y - (first!.y + first!.height);
    expect(gap).toBeGreaterThanOrEqual(24);
    await expect(page.getByTestId("s02-rpc-test")).toHaveText("Test endpoints");
    await expect(page.getByTestId("s02-server")).toContainText("None");
    await expect(page.getByTestId("s02-network")).toContainText("Mainnet");
    await expect(page.getByTestId("s02-explorer")).toContainText("Solscan");
    await expect(page.getByTestId("s02-notifications-summary")).toHaveText("5 of 5 selected");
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

  test("test: both answer with matching bytes at nearby slots, the latency chip never changes width", async ({ page }, info) => {
    await open(page, "/settings", { ...pair, rpc: { [ONE]: { slot: 318204551, delayMs: 300 }, [TWO]: { slot: 318204549, delayMs: 300 } } });
    const idle = [await chipWidth(page, 1), await chipWidth(page, 2)];
    await page.getByTestId("s02-rpc-test").click();
    await expect(page.getByTestId("s02-rpc-1-latency")).toHaveText("Testing");
    await expect(page.getByTestId("s02-rpc-test")).toBeDisabled();
    await expect(page.getByTestId("s02-rpc-test")).toContainText("Testing");
    const during = [await chipWidth(page, 1), await chipWidth(page, 2)];
    await shot(page, `S02-${frame(info)}-day-testing`);
    await expect(page.getByTestId("s02-rpc-result")).toHaveText("Both providers returned matching account data. Latest slot 318,204,551.");
    await expect(page.getByTestId("s02-rpc-1-latency")).toHaveText(/^\d+ ms$/);
    const after = [await chipWidth(page, 1), await chipWidth(page, 2)];
    expect(during).toEqual(idle);
    expect(after).toEqual(idle);
    await expect(page.getByTestId("s02-rpc-1-dot")).toHaveAttribute("aria-label", "Healthy");
    expect(await page.getByTestId("s02-rpc-result").evaluate((el) => getComputedStyle(el).color)).toBe(hexRgb(tokens.day.color.cleared.text));
    await shot(page, `S02-${frame(info)}-day-pass`);
  });

  test("test: one endpoint does not answer", async ({ page }, info) => {
    await open(page, "/settings", { ...pair, rpc: { [ONE]: { slot: 318204551 }, [TWO]: { slot: 0, fail: true } } });
    await page.getByTestId("s02-rpc-test").click();
    await expect(page.getByTestId("s02-rpc-result")).toHaveText("Endpoint 2 didn’t return account data. Check the URL and your connection.");
    await expect(page.getByTestId("s02-rpc-2-dot")).toHaveAttribute("aria-label", "Stopped");
    await expect(page.getByTestId("s02-rpc-1-dot")).toHaveAttribute("aria-label", "Healthy");
    await shot(page, `S02-${frame(info)}-day-failing`);
  });

  test("test: two endpoints that disagree are a stop", async ({ page }) => {
    await open(page, "/settings", { ...pair, rpc: { [ONE]: { slot: 318204551, data: "AQ==" }, [TWO]: { slot: 318204551, data: "Ag==" } } });
    await page.getByTestId("s02-rpc-test").click();
    await expect(page.getByTestId("s02-rpc-result")).toHaveText("The providers disagree. Check that both use the same network.");
  });

  test("a missing second endpoint offers a working setup path without testing a missing URL", async ({ page }) => {
    await open(page, "/settings", { rpc: { [TWO]: { slot: 318204551 } } });
    await expect(page.getByTestId("s02-rpc-2")).toContainText("Not set");
    await expect(page.getByTestId("s02-rpc-test")).toHaveCount(0);
    await expect(page.getByTestId("s02-rpc-result")).toContainText("Add a second provider");
    await page.getByTestId("s02-rpc-setup").click();
    await page.getByTestId("s02-public").click();
    await expect(page.getByTestId("s02-edit-url")).toHaveValue(`https://${TWO}`);
    await page.getByTestId("s02-edit-test").click();
    await page.getByTestId("s02-edit-save").click();
    await expect(page.getByTestId("s02-rpc-test")).toBeEnabled();
    await page.getByTestId("s02-rpc-2").click();
    await page.getByTestId("s02-default").click();
    await expect(page.getByTestId("s02-edit")).toContainText("stops verified reads");
    await page.getByTestId("s02-edit-save").click();
    await expect(page.getByTestId("s02-rpc-setup")).toBeVisible();
  });

  test("two hosts of one provider: a stored pair is refused and keeps only Endpoint 1", async ({ page }) => {
    // One registrable domain is one operator; the signing read refuses such a pair, so Settings never holds one.
    await open(page, "/settings", { storage: { [SETTINGS]: settings({ rpcPrimary: "https://a.rpcpool.com", rpcSecondary: "https://b.rpcpool.com" }) } });
    await expect(page.getByTestId("s02-rpc-1")).toContainText("a.rpcpool.com");
    await expect(page.getByTestId("s02-rpc-2")).toContainText("Not set");
    await expect(page.getByTestId("s02-rpc-result")).toContainText("Add a second provider");
  });

  test("edit endpoint: invalid URL, a test that must answer, then Save", async ({ page }, info) => {
    await open(page, "/settings", { ...pair, rpc: { "rpc.example-two.test": { slot: 318204551 } } });
    await page.getByTestId("s02-rpc-1").click();
    const url = page.getByTestId("s02-edit-url");
    await expect(page.getByTestId("s02-edit")).toContainText("Edit endpoint");
    await expect(url).toHaveValue(`https://${ONE}`);
    expect(await url.evaluate((el) => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(16);
    await url.fill("http://example.org");
    await expect(page.getByTestId("s02-edit-error")).toHaveText("Enter an HTTPS URL. HTTP is available only on this device.");
    await expect(page.getByTestId("s02-edit-save")).toBeDisabled();
    await page.waitForTimeout(450);
    await shot(page, `S02-${frame(info)}-day-edit`);
    // Save stays off until the test answers.
    await url.fill("https://rpc.example-two.test");
    await expect(page.getByTestId("s02-edit-error")).toHaveCount(0);
    await expect(page.getByTestId("s02-edit-save")).toBeDisabled();
    await page.getByTestId("s02-edit-test").click();
    await expect(page.getByTestId("s02-edit-result")).toHaveText(/^Received account data in \d+ ms\.$/);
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

  test("edit endpoint: the same provider as the other one cannot be saved", async ({ page }, info) => {
    await open(page, "/settings", { ...pair, rpc: { "other.publicnode.com": { slot: 318204551 } } });
    await page.getByTestId("s02-rpc-1").click();
    await page.getByTestId("s02-edit-url").fill("https://other.publicnode.com");
    await expect(page.getByTestId("s02-edit-test")).toBeDisabled();
    await expect(page.getByTestId("s02-edit-save")).toBeDisabled();
    await expect(page.getByTestId("s02-edit-error")).toContainText("Choose a different RPC provider");
    await page.waitForTimeout(450);
    await shot(page, `S02-${frame(info)}-day-same-provider`);
  });

  test("edit endpoint: a test that gets no answer says which endpoint", async ({ page }) => {
    await open(page, "/settings", { ...pair, rpc: { "down.example.test": { slot: 0, fail: true } } });
    await page.getByTestId("s02-rpc-2").click();
    await page.getByTestId("s02-edit-url").fill("https://down.example.test");
    await page.getByTestId("s02-edit-test").click();
    await expect(page.getByTestId("s02-edit-result")).toHaveText("Endpoint 2 didn’t return account data. Check the URL and your connection.");
    await expect(page.getByTestId("s02-edit-save")).toBeDisabled();
  });

  test("server: no server, a bad URL, then a server", async ({ page }) => {
    await open(page, "/settings", pair);
    await page.getByTestId("s02-server").click();
    await page.getByTestId("s02-server-url").fill("https://api.example.org/v1");
    await expect(page.getByTestId("s02-server-save")).toBeDisabled();
    await expect(page.getByTestId("s02-server-error")).toContainText("without a path");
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
      storage: { ...pair.storage, "opensquadron.notifications.v1": JSON.stringify({ version: 1, telegram: { linked: true, handle: "@ops_crew" }, events: { health: false }, test: null }) },
    });
    await expect(page.getByTestId("s02-notifications-summary")).toHaveText("4 of 5 selected");
    await page.getByTestId("s02-notifications").click();
    await expect(page).toHaveURL(/\/notifications$/);
  });

  test("relative proxy paths are tested at the configured server and kept off the summary", async ({ page }) => {
    const requests: string[] = [];
    page.on("request", (request) => { if (request.method() === "POST") requests.push(request.url()); });
    await open(page, "/settings", {
      storage: { [SETTINGS]: settings({ serverUrl: "https://api.example.org" }) },
      rpc: { "api.example.org": { slot: 101 } },
    });
    await page.getByTestId("s02-rpc-1").click();
    await page.getByTestId("s02-edit-url").fill("/v1/rpc?key=private-example");
    await page.getByTestId("s02-edit-test").click();
    await page.getByTestId("s02-edit-save").click();
    expect(requests).toContain("https://api.example.org/v1/rpc?key=private-example");
    await expect(page.getByTestId("s02-rpc-1")).toContainText("api.example.org");
    await expect(page.getByTestId("s02-rpc-1").locator("[title]")).toHaveCount(0);
    await expect(page.getByTestId("s02-rpc-1")).not.toContainText("private-example");
  });

  test("a late test for an old URL cannot replace a newer result", async ({ page }) => {
    await open(page, "/settings", { ...pair, rpc: {
      "slow.example.test": { slot: 20, delayMs: 700, fail: true },
      "new.example.test": { slot: 100 },
    } });
    await page.getByTestId("s02-rpc-2").click();
    const field = page.getByTestId("s02-edit-url");
    await field.fill("https://slow.example.test");
    await page.getByTestId("s02-edit-test").click();
    await expect(page.getByTestId("s02-edit-test")).toBeDisabled();
    await field.fill("https://new.example.test");
    await page.getByTestId("s02-edit-test").click();
    await expect(page.getByTestId("s02-edit-save")).toBeEnabled();
    await page.waitForTimeout(800);
    await expect(page.getByTestId("s02-edit-result")).toContainText("Received account data");
    await page.getByTestId("s02-edit-save").click();
    await expect(page.getByTestId("s02-rpc-2")).toContainText("new.example.test");
  });

  test("appearance is keyboard accessible and persists", async ({ page }) => {
    await open(page, "/settings", pair);
    const night = page.getByTestId("s02-theme").getByRole("radio", { name: "Night" });
    await night.focus();
    await page.keyboard.press("Space");
    await expect(night).toHaveAttribute("aria-checked", "true");
    await page.reload();
    await page.locator("main").waitFor();
    await expect(night).toHaveAttribute("aria-checked", "true");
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
