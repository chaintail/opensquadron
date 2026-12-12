/**
 * The "Why" panel in S10 at 390 and 1280 px: an agent proposal shows the rule, the numbers and
 * their sources; a human proposal shows no panel; every state the spec lists; the numeric targets.
 */
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { AGENT_PROPOSAL, HUMAN_PROPOSALS, KEYS, PINNED_NOW, SWAP_PROPOSAL, WALLET_NAME, injectWallet, injectWatch, urlFor } from "./support.ts";
import type { Scenario } from "./support.ts";

async function open(page: Page, scenario: Scenario, index: string, who: "member" | "watch" = "member"): Promise<void> {
  await page.route("**/*", route => new URL(route.request().url()).hostname === "localhost" ? route.continue() : route.abort());
  await page.clock.setFixedTime(PINNED_NOW);
  if (who === "watch") await page.addInitScript(injectWatch, KEYS.director);
  else await page.addInitScript(injectWallet, { key: KEYS.controller, name: WALLET_NAME });
  await page.goto(urlFor(scenario, index));
  await expect(page.getByTestId("s10")).toBeVisible();
}

const isDesk = (page: Page) => (page.viewportSize()?.width ?? 0) >= 900;
const height = (page: Page) => page.viewportSize()?.height ?? 1;

async function box(page: Page, testId: string) {
  const b = await page.getByTestId(testId).first().boundingBox();
  if (!b) throw new Error(`${testId} has no box`);
  return b;
}

async function lines(page: Page, testId: string): Promise<number> {
  return page.getByTestId(testId).first().evaluate((el) => {
    const style = getComputedStyle(el);
    const lh = parseFloat(style.lineHeight);
    return Math.round(el.getBoundingClientRect().height / lh);
  });
}

test.describe("Why panel", () => {
  test("an agent proposal shows the rule, the numbers and their sources", async ({ page }) => {
    await open(page, "default", AGENT_PROPOSAL);
    const panel = page.getByTestId("s10-panel-why");
    await expect(panel).toBeVisible();
    await expect(page.getByRole("heading", { name: "Why" })).toBeVisible();
    await expect(page.getByTestId("s10-why-rule")).toHaveText("Hedge band SOL 71.4%, max 50%");
    await expect(panel.getByText("Policy", { exact: true })).toBeVisible();
    const before = page.getByTestId("s10-why-row-before");
    const after = page.getByTestId("s10-why-row-after");
    await expect(before).toContainText("71.4%");
    await expect(after).toContainText("36.4%");
    // Before and after come from the same readings: one line of chips under both.
    await expect(before.locator(".os-src")).toHaveCount(0);
    await expect(after.locator(".os-src")).toHaveCount(2);
    await expect(after).toContainText(/CoinGecko\s39\ss/);
    await expect(after).toContainText(/Chain\s1\ss/);
    await expect(page.getByTestId("s10-why-reason")).toContainText("hedgeBand:SOL is 71.4%");
    await expect(page.getByText("Agent's reason")).toBeVisible();
    const credit = page.getByTestId("s10-why-attribution");
    await expect(credit).toHaveText(/Powered by Coingecko API/);
    await expect(credit).toHaveAttribute("href", "https://www.coingecko.com/en/api/");
    await expect(credit).toHaveAttribute("target", "_blank");
    await expect(page.locator("section.wy time")).toHaveText("10:50");
  });

  test("a human proposal shows no panel and no empty card", async ({ page }) => {
    for (const index of HUMAN_PROPOSALS) {
      await open(page, "default", index);
      await expect(page.getByTestId("s10")).toHaveAttribute("aria-label", `Proposal ${index}`);
      await expect(page.getByTestId("s10-panel-why")).toHaveCount(0);
      await expect(page.getByTestId("s10-why-skeleton")).toHaveCount(0);
      const host = page.locator('[data-panel="why"]');
      await expect(host).toHaveText("");
      expect((await host.boundingBox())?.height ?? 0).toBe(0);
    }
  });

  test("it sits after the venue panel and keeps to its numeric targets", async ({ page }) => {
    await open(page, "default", AGENT_PROPOSAL);
    const venue = await box(page, "s10-panel-venue");
    const why = await box(page, "s10-panel-why");
    expect(why.y).toBeGreaterThan(venue.y + venue.height);
    const h = height(page);
    expect(why.height / h).toBeLessThanOrEqual((isDesk(page) ? 0.4 : 0.5) + 0.02);
    expect(await lines(page, "s10-why-rule")).toBeLessThanOrEqual(isDesk(page) ? 1 : 2);
    expect(await page.locator('[data-testid^="s10-why-row-"]').count()).toBeLessThanOrEqual(4);
    const credit = await box(page, "s10-why-attribution");
    expect(credit.height).toBeGreaterThanOrEqual(44);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });

  test("the reason is the agent's, in the machine colour, and the numbers stay ink", async ({ page }) => {
    await open(page, "default", AGENT_PROPOSAL);
    const colour = (id: string) => page.getByTestId(id).evaluate((el) => getComputedStyle(el).color);
    const probe = (token: string) =>
      page.evaluate((name) => {
        const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
        const d = document.createElement("i");
        d.style.color = value;
        document.body.append(d);
        const c = getComputedStyle(d).color;
        d.remove();
        return c;
      }, token);
    // Onyx sets color.machine.text equal to color.text.primary; verify both match their own tokens
    // and that only the reason follows --color-machine-text while the rule stays on text.primary.
    expect(await colour("s10-why-reason")).toBe(await probe("--color-machine-text"));
    expect(await colour("s10-why-rule")).toBe(await probe("--color-text-primary"));
    const distinct = await page.evaluate(() => {
      const root = document.documentElement;
      const prev = root.style.getPropertyValue("--color-machine-text");
      root.style.setProperty("--color-machine-text", "rgb(1, 2, 3)");
      const reason = getComputedStyle(document.querySelector('[data-testid="s10-why-reason"]')!).color;
      const rule = getComputedStyle(document.querySelector('[data-testid="s10-why-rule"]')!).color;
      if (prev) root.style.setProperty("--color-machine-text", prev);
      else root.style.removeProperty("--color-machine-text");
      return { reason, rule };
    });
    expect(distinct.reason).toBe("rgb(1, 2, 3)");
    expect(distinct.rule).not.toBe("rgb(1, 2, 3)");
  });

  test("a swap run adds the pool impact with its limit", async ({ page }) => {
    await open(page, "swap", SWAP_PROPOSAL);
    await expect(page.getByTestId("s10-why-rule")).toHaveText("Single asset JUP 18%, max 10%");
    await expect(page.getByTestId("s10-why-row-before")).toContainText("18%");
    await expect(page.getByTestId("s10-why-row-after")).toContainText("9.8%");
    const impact = page.getByTestId("s10-why-row-impact");
    await expect(impact).toContainText("0.98%");
    await expect(impact).toContainText(/max\s1\.00%/);
    await expect(impact.locator(".os-src").first()).toContainText(/CoinGecko\s40\ss/);
    expect(await page.locator('[data-testid^="s10-why-row-"]').count()).toBeLessThanOrEqual(4);
  });

  test("a long reason folds to 2 lines and More opens it in place", async ({ page }) => {
    await open(page, "longReason", AGENT_PROPOSAL);
    const reason = page.getByTestId("s10-why-reason");
    const more = page.getByTestId("s10-why-more");
    await expect(more).toHaveText("More");
    await expect(more).toHaveAttribute("aria-expanded", "false");
    const folded = await box(page, "s10-why-reason");
    expect(await lines(page, "s10-why-reason")).toBe(2);
    expect((await more.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect((await more.boundingBox())!.x + (await more.boundingBox())!.width).toBeLessThanOrEqual((await box(page, "s10-panel-why")).x + (await box(page, "s10-panel-why")).width);
    await more.click();
    await expect(more).toHaveAttribute("aria-expanded", "true");
    await expect(reason).toHaveAttribute("data-open", "true");
    expect((await box(page, "s10-why-reason")).height).toBeGreaterThan(folded.height + 8);
    await more.click();
    expect(await lines(page, "s10-why-reason")).toBe(2);
  });

  test("a short reason has no More", async ({ page }) => {
    await open(page, "swap", SWAP_PROPOSAL);
    await expect(page.getByTestId("s10-why-reason")).toBeVisible();
    await expect(page.getByTestId("s10-why-more")).toHaveCount(0);
  });

  test("a stale reading says so on its chip and on the panel", async ({ page }) => {
    await open(page, "stale", AGENT_PROPOSAL);
    await expect(page.getByTestId("s10-why-stale")).toHaveText("Stale");
    const old = page.getByTestId("s10-why-row-after").locator(".os-src--old");
    await expect(old).toHaveCount(1);
    await expect(old).toContainText(/CoinGecko\s39\ss\sold/);
  });

  test("while the run is read, the panel shows its final layout without words", async ({ page }) => {
    await open(page, "loading", AGENT_PROPOSAL);
    const skel = page.getByTestId("s10-why-skeleton");
    await expect(skel).toBeVisible();
    await expect(page.getByTestId("s10-why-rule")).toHaveCount(0);
    const sk = await skel.boundingBox();
    const colour = await skel.locator(".os-t-label").first().evaluate((el) => getComputedStyle(el).color);
    expect(colour).toBe("rgba(0, 0, 0, 0)");
    // The loaded panel of the same proposal is within one row of the skeleton's height.
    await open(page, "default", AGENT_PROPOSAL);
    const done = await box(page, "s10-panel-why");
    expect(Math.abs(done.height - sk!.height)).toBeLessThanOrEqual(isDesk(page) ? 24 : 48);
  });

  test("a failed read says so next to the panel and Try again reads it", async ({ page }) => {
    await open(page, "error", AGENT_PROPOSAL);
    const error = page.getByTestId("s10-why-error");
    await expect(error).toBeVisible({ timeout: 15_000 });
    await expect(error).toContainText("Could not read this run.");
    const retry = page.getByTestId("s10-why-retry");
    await expect(retry).toHaveText("Try again");
    await page.evaluate(() => {
      (window as unknown as { runsReadable?: boolean }).runsReadable = true;
    });
    await retry.click();
    await expect(page.getByTestId("s10-why-rule")).toHaveText("Hedge band SOL 71.4%, max 50%");
    await expect(error).toHaveCount(0);
  });

  test("a run with nothing to show leaves no panel", async ({ page }) => {
    await open(page, "empty", AGENT_PROPOSAL);
    await expect(page.getByTestId("s10-panel-venue")).toBeVisible();
    await expect(page.getByTestId("s10-panel-why")).toHaveCount(0);
    await expect(page.getByTestId("s10-why-skeleton")).toHaveCount(0);
  });

  test("watch-only reads the same panel", async ({ page }) => {
    await open(page, "default", AGENT_PROPOSAL, "watch");
    await expect(page.getByTestId("s10-why-rule")).toHaveText("Hedge band SOL 71.4%, max 50%");
    await expect(page.getByTestId("s10-why-row-after")).toContainText("36.4%");
    // Nothing here changes a proposal: the only control is the reason's own More.
    const buttons = await page.getByTestId("s10-panel-why").getByRole("button").allTextContents();
    expect(buttons.filter((b) => b !== "More")).toEqual([]);
  });

  test("Full run is offered only where the run screen is part of the build", async ({ page }) => {
    await open(page, "default", AGENT_PROPOSAL);
    await expect(page.getByTestId("s10-panel-why")).toBeVisible();
    // S24 registers by folder (WEB-19); until it does the link is absent rather than dead.
    const registered = await page.evaluate(async () => {
      const res = await fetch("/src/features/agents/route.tsx");
      return res.ok && !(res.headers.get("content-type") ?? "").includes("html");
    });
    await expect(page.getByTestId("s10-why-full")).toHaveCount(registered ? 1 : 0);
  });

  test("320 px: nothing scrolls sideways", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await open(page, "swap", SWAP_PROPOSAL);
    await expect(page.getByTestId("s10-panel-why")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
});
