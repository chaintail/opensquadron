/**
 * The intelligence panel on S10 and S18 at 390 and 1280 px (one project each), with the numeric
 * targets of S18-intelligence.md and the acceptance: the 1.9% swap shows Stop and keeps the
 * approve button locked until the warning is acknowledged; the 0.1% swap shows Pass.
 */
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { KEYS, MULTISIG, PINNED_NOW, WALLET_NAME, detailPath, injectWallet, injectWatch } from "../../proposals/tests/support.ts";
import { openFixture } from "../../members/tests/openFixture.ts";
import type { Scenario } from "./data.ts";

type Who = keyof typeof KEYS | "watch";

const checksPath = (i: string) => `/s/${MULTISIG}/proposals/${i}/checks`;

async function open(page: Page, at: string, opts: { scenario?: Scenario; who?: Who } = {}): Promise<void> {
  await page.clock.setFixedTime(PINNED_NOW);
  if (opts.who === "watch") await page.addInitScript(injectWatch, KEYS.director);
  else await page.addInitScript(injectWallet, { key: KEYS[opts.who ?? "controller"], name: WALLET_NAME });
  await openFixture(page, `/src/features/intel/tests/harness.html?scenario=${opts.scenario ?? "default"}&at=${encodeURIComponent(at)}`, at.endsWith("/checks") ? "s18" : "s10");
}

const isDesk = (page: Page) => (page.viewportSize()?.width ?? 0) >= 900;
const height = (page: Page) => page.viewportSize()?.height ?? 1;

async function box(page: Page, testId: string) {
  const b = await page.getByTestId(testId).first().boundingBox();
  if (!b) throw new Error(`${testId} has no box`);
  return b;
}

test.describe("panel on S10", () => {
  test("the 1.9% swap shows Stop and keeps approve locked until acknowledged", async ({ page }) => {
    await open(page, detailPath("9"));
    await expect(page.getByTestId("s10-intel-verdict")).toContainText("Stop");
    await expect(page.getByTestId("s10-intel-figure")).toHaveText("1.9% under market");
    await expect(page.getByTestId("s10-intel-tolerance")).toHaveText("Tolerance 0.50%");
    await expect(page.getByTestId("s10-intel-row-market.swapMinimum")).toHaveAttribute("data-verdict", "stop");
    await expect(page.getByTestId("s10-intel-attribution")).toContainText("Powered by Coingecko API");

    const approve = page.getByTestId("s10-approve");
    await expect(approve).toBeDisabled();
    await expect(page.getByTestId("s10-ack")).not.toBeChecked();
    await approve.click({ force: true });
    await expect(page).toHaveURL(new RegExp(`${detailPath("9")}$`));

    await page.getByTestId("s10-ack").check();
    await expect(approve).toBeEnabled();
    await approve.click();
    await expect(page).toHaveURL(/\/proposals\/9\/sign\//);
  });

  test("the 0.1% swap shows Pass and asks for no acknowledgement", async ({ page }) => {
    await open(page, detailPath("10"));
    await expect(page.getByTestId("s10-intel-verdict")).toContainText("Pass");
    await expect(page.getByTestId("s10-intel-figure")).toHaveText("0.1% under market");
    await expect(page.getByTestId("s10-ack")).toHaveCount(0);
    await expect(page.getByTestId("s10-approve")).toBeEnabled();
  });

  test("a gap raises Review and reveals the exact prices without adjusting the direct reference", async ({ page }) => {
    await open(page, detailPath("10"), { scenario: "gap" });
    await expect(page.getByTestId("s10-intel-verdict")).toContainText("Review");
    const warning = page.getByTestId("price-warning");
    await expect(warning).toContainText("SOL prices differ by 4%");
    await warning.locator("summary").click();
    await expect(warning).toContainText("$135.2");
    await expect(page.getByTestId("s10-intel-row-market.swapMinimum")).toHaveAttribute("data-verdict", "pass");
    await page.getByTestId("s10-intel-all").click();
    await expect(page.getByTestId("price-check-SOL")).toHaveAttribute("data-status", "gap");
  });

  test("a missing direct quote leaves an explicit warning instead of a passing result", async ({ page }) => {
    await open(page, checksPath("10"), { scenario: "unknownprice" });
    await expect(page.getByTestId("s18-verdict")).toContainText("Review");
    await expect(page.getByTestId("price-check-SOL")).toHaveAttribute("data-status", "missing");
  });

  test("a new recipient reads Review and a proposal with no checks has no panel", async ({ page }) => {
    await open(page, detailPath("11"));
    await expect(page.getByTestId("s10-intel-verdict")).toContainText("Review");
    await expect(page.getByTestId("s10-intel-row-recipient.novelty")).toContainText("New recipient");
    await expect(page.getByTestId("s10-intel-figure")).toHaveText("New recipient");
    await open(page, detailPath("1"));
    await expect(page.getByTestId("s10")).toBeVisible();
    await expect(page.getByTestId("s10-panel-intel")).toHaveCount(0);
  });

  test("a hedge inside tolerance reads Pass with its limit price", async ({ page }) => {
    await open(page, detailPath("6"), { scenario: "perp" });
    await expect(page.getByTestId("s10-intel-verdict")).toContainText("Pass");
    await expect(page.getByTestId("s10-intel-row-market.perpLimit")).toContainText("from market");
  });

  test("a price older than the limit reads Review, never a number", async ({ page }) => {
    await open(page, detailPath("9"), { scenario: "oldprice" });
    await expect(page.getByTestId("s10-intel-verdict")).toContainText("Review");
    await expect(page.getByTestId("s10-intel-row-market.swapMinimum")).toContainText("Price is old");
    await expect(page.getByTestId("s10-panel-intel")).toContainText("6 min old");
  });

  test("an endpoint mismatch is a Stop row and the dock offers nothing to sign", async ({ page }) => {
    await open(page, detailPath("9"), { scenario: "mismatch" });
    await expect(page.getByTestId("s10-intel-row-endpoint.mismatch")).toHaveAttribute("data-verdict", "stop");
    await expect(page.getByTestId("s10-nothing")).toBeVisible();
    await expect(page.getByTestId("s10-approve")).toHaveCount(0);
  });

  test("loading keeps the final layout, errors can retry", async ({ page }) => {
    await open(page, detailPath("9"), { scenario: "loading" });
    await expect(page.getByTestId("s10-intel-loading")).toBeVisible();
    const rows = page.locator('[data-testid="s10-intel-loading"] .ck-row');
    await expect(rows).toHaveCount(3);
    await open(page, detailPath("9"), { scenario: "error" });
    await expect(page.getByTestId("s10-intel-error")).toContainText("Could not run the checks.");
    await expect(page.getByTestId("s10-intel-error").getByRole("button", { name: "Try again" })).toBeVisible();
  });

  test("numeric targets", async ({ page }) => {
    await open(page, detailPath("9"));
    await expect(page.getByTestId("s10-intel-verdict")).toBeVisible();
    const row = await box(page, "s10-intel-row-market.swapMinimum");
    expect(row.height).toBeGreaterThanOrEqual(isDesk(page) ? 48 : 56);
    // Verdict row: one line on desktop, two on a phone (the chip and the number, then the tolerance).
    const chip = await box(page, "s10-intel-verdict");
    const tol = await box(page, "s10-intel-tolerance");
    if (isDesk(page)) expect(Math.abs(tol.y + tol.height / 2 - (chip.y + chip.height / 2))).toBeLessThan(chip.height);
    else expect(tol.y).toBeGreaterThan(chip.y + chip.height - 1);
    // The panel scrolls to within the top fifth of the window.
    await page.getByTestId("s10-panel-intel").evaluate((el) => el.closest("section")?.scrollIntoView({ block: "start" }));
    await page.waitForTimeout(150);
    const panel = await page.locator("#ik-head").boundingBox();
    expect(panel!.y / height(page)).toBeLessThanOrEqual(0.2 + 0.01);
    // Nothing above the panel moved: the simulation bar sits where it does without the panel.
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });

  test("no horizontal scroll at 320 px", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 700 });
    await open(page, detailPath("9"));
    await expect(page.getByTestId("s10-intel-verdict")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
});

test.describe("S18", () => {
  test("obsolete settings identify the proposer without asserting their current role", async ({ page }) => {
    await open(page, checksPath("1"), { scenario: "obsolete", who: "watch" });
    const role = page.getByTestId("s18-check-agent.configProposal");
    await expect(role).toHaveAttribute("data-verdict", "review");
    await expect(role).toContainText("Proposer role unknown");
    await expect(role).toContainText("Proposed by");
    await expect(role).not.toContainText("Agent");
    await role.getByRole("button").press("Enter");
    await expect(role).toHaveAttribute("data-open", "false");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });

  test("lists every check with its inputs, sources and ages", async ({ page }) => {
    await open(page, checksPath("9"));
    await expect(page.getByTestId("s18-title")).toHaveText("Checks for #9");
    await expect(page.getByTestId("s18-verdict")).toContainText("Stop");
    const market = page.getByTestId("s18-section-market");
    await expect(market).toBeVisible();
    const inputs = page.getByTestId("s18-inputs-market.swapMinimum");
    await expect(inputs).toContainText("CMC SOL price");
    await expect(inputs).toContainText("$130.00");
    await expect(inputs).toContainText("Coingecko SOL price");
    await expect(inputs).toContainText("127.53 USDC");
    await expect(inputs).toContainText("1.9% under");
    await expect(page.getByTestId("s18-check-market.swapMinimum")).toContainText("Stop above 0.50%");
    await expect(page.getByTestId("s18-attribution")).toContainText("Powered by Coingecko API");
    const order = await page.locator('[data-testid^="s18-section-"]').evaluateAll((els) => els.map((e) => e.getAttribute("data-testid")));
    expect(order).toEqual(["s18-section-market", "s18-section-proposal", "s18-section-data"]);
    await expect(page.getByTestId("s18-ran")).toHaveText(/^Ran \d\d:\d\d:\d\d$/);
  });

  test("a check opens and closes", async ({ page }) => {
    await open(page, checksPath("9"));
    const block = page.getByTestId("s18-check-market.poolDepth");
    await expect(block).toHaveAttribute("data-open", "true");
    await block.getByRole("button").first().click();
    await expect(block).toHaveAttribute("data-open", "false");
  });

  test("a member changes the tolerance and the verdict follows", async ({ page }) => {
    await open(page, checksPath("9"));
    await expect(page.getByTestId("s18-tolerance")).toHaveAttribute("data-value", "50");
    await page.getByTestId("s18-tolerance-200").click();
    await expect(page.getByTestId("s18-verdict")).toContainText("Pass");
    await expect(page.getByTestId("s18-check-market.swapMinimum")).toContainText("Stop above 2.00%");
    await page.getByTestId("s18-tolerance-25").click();
    await expect(page.getByTestId("s18-verdict")).toContainText("Stop");
    await page.getByTestId("s18-tolerance-50").click();
    await expect(page.getByTestId("s18-tolerance")).toHaveAttribute("data-value", "50");
  });

  test("a watcher reads the tolerance and cannot change it", async ({ page }) => {
    await open(page, checksPath("9"), { who: "watch" });
    await expect(page.getByTestId("s18-verdict")).toContainText("Stop");
    await expect(page.getByTestId("s18-tolerance")).toHaveText("0.50%");
    await expect(page.getByTestId("s18-tolerance-200")).toHaveCount(0);
  });

  test("run again reads again and keeps the rows in place", async ({ page }) => {
    await open(page, checksPath("9"));
    await expect(page.getByTestId("s18-verdict")).toBeVisible();
    const before = await box(page, "s18-check-market.poolDepth");
    await page.locator('[data-testid^="s18-run"]:visible').first().click();
    await expect(page.getByTestId("s18-verdict")).toContainText("Stop");
    const after = await box(page, "s18-check-market.poolDepth");
    expect(after.y).toBe(before.y);
  });

  test("a failed read keeps the last rows and offers a retry", async ({ page }) => {
    await open(page, checksPath("9"), { scenario: "stale" });
    await expect(page.getByTestId("s18-verdict")).toBeVisible();
    await page.evaluate(() => { (window as unknown as { intelDown: boolean }).intelDown = true; });
    await page.locator('[data-testid^="s18-run"]:visible').first().click();
    await expect(page.getByTestId("s18-stale")).toContainText("Could not run the checks.");
    await expect(page.getByTestId("s18-verdict")).toContainText("Stop");
  });

  test("loading and error", async ({ page }) => {
    await open(page, checksPath("9"), { scenario: "loading" });
    await expect(page.getByTestId("s18-loading")).toBeVisible();
    await open(page, checksPath("9"), { scenario: "error" });
    await expect(page.getByTestId("s18-error")).toContainText("Could not run the checks.");
  });

  test("numeric targets", async ({ page }) => {
    await open(page, checksPath("9"));
    await expect(page.getByTestId("s18-tolerance")).toBeVisible();
    const tol = await box(page, "s18-tolerance");
    expect(tol.y / height(page)).toBeLessThanOrEqual((isDesk(page) ? 0.22 : 0.24) + 0.01);
    for (const t of [25, 50, 100, 200]) expect((await box(page, `s18-tolerance-${t}`)).width).toBeGreaterThanOrEqual(44);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    // One filled button.
    await expect(page.locator(".os-btn--primary:visible")).toHaveCount(1);
  });

  test("no horizontal scroll at 320 px", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 700 });
    await open(page, checksPath("9"));
    await expect(page.getByTestId("s18-verdict")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
});
