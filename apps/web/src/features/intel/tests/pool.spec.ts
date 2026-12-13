import { expect, test, type Page } from "@playwright/test";
import { KEYS, MULTISIG, PINNED_NOW, injectWatch } from "../../proposals/tests/support.ts";
import { openFixture } from "../../members/tests/openFixture.ts";
import type { Scenario } from "./data.ts";

const proposal = `/s/${MULTISIG}/proposals/9`;
const checks = proposal + "/checks";
async function open(page: Page, scenario: Scenario, path = checks) {
  await page.clock.setFixedTime(PINNED_NOW);
  await page.addInitScript(injectWatch, KEYS.director);
  await page.route(/^https?:\/\/(?!127\.0\.0\.1:)/, route => route.abort());
  await openFixture(page, `/src/features/intel/tests/harness.html?scenario=${scenario}&at=${encodeURIComponent(path)}`, path === checks ? "s18" : "s10");
}
for (const scenario of ["depth-first", "depth"] as const) {
  test(scenario + " · displayed depth matches the reserve's own reading", async ({ page }) => {
    await open(page, scenario);
    const block = page.getByTestId("s18-check-market.poolDepth");
    await expect(page.getByTestId("s18-verdict")).toContainText("Stop");
    await expect(block).toHaveAttribute("data-verdict", "pass");
    const reserve = block.getByRole("row").filter({ hasText: "$100,000.00" });
    await expect(reserve).toContainText("Coingecko");
    await expect(reserve).toContainText("19 s");
    await expect(block.getByRole("row").filter({ hasText: "Trade at reference price" })).toContainText("$130.00");
    await expect(block.getByRole("row").filter({ hasText: "Sell amount" })).toContainText("decoded");
  });
}
