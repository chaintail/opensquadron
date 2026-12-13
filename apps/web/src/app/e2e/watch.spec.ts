import { expect, test } from "@playwright/test";
import { tokens } from "@opensquadron/ui-tokens";
import { FIXTURE_MULTISIG } from "../../data/fixture/index.ts";
import { open } from "../../features/connect/e2e/harness/open.ts";

test("watched addresses have full size explorer targets and wrap within their rows @compact", async ({ page }) => {
  await open(page, "/watch");
  await page.getByTestId("identity-button").click();
  await page.getByLabel("Watch an address", { exact: true }).fill(FIXTURE_MULTISIG);
  await page.getByRole("button", { name: "Watch", exact: true }).click();
  const watch = page.getByRole("region", { name: "Watched squadron" });
  await expect(watch.getByTestId("squadron-members")).toBeVisible();
  const links = watch.getByRole("link");
  expect(await links.count()).toBeGreaterThan(1);
  await expect(links.first()).toHaveAccessibleName(FIXTURE_MULTISIG);
  let bottom = 0;
  for (const link of await links.all()) {
    const name = await link.innerText();
    await expect(link).toHaveAccessibleName(name);
    await expect(link).toHaveAttribute("href", "https://solscan.io/account/" + name);
    const rect = await link.boundingBox();
    expect(rect!.width).toBeGreaterThanOrEqual(tokens.layout.touchTarget);
    expect(rect!.height).toBeGreaterThanOrEqual(tokens.layout.touchTarget);
    expect(rect!.y).toBeGreaterThanOrEqual(bottom);
    bottom = rect!.y + rect!.height;
    expect(await link.evaluate(el => {
      const box = el.getBoundingClientRect();
      const parent = el.parentElement!.getBoundingClientRect();
      return box.left >= parent.left && box.right <= parent.right && box.right <= innerWidth && el.scrollWidth <= el.clientWidth;
    })).toBe(true);
  }
  await links.first().focus();
  await page.keyboard.press("Tab");
  await expect(links.nth(1)).toBeFocused();
});
