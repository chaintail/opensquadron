import { expect, test } from "@playwright/test";
import { tokens } from "@opensquadron/ui-tokens";
import { FIXTURE_MULTISIG } from "../../data/fixture/index.ts";
import { open } from "../../features/connect/e2e/harness/open.ts";
import { STORAGE_KEY } from "../settings.ts";
import { LEGACY_BOOK_KEY, bookKey } from "../../features/squadrons/storedBook.ts";

test("a watched key follows the selected network and never imports a local roster @compact", async ({ page }) => {
  const legacy = JSON.stringify({ version: 1, current: FIXTURE_MULTISIG, names: { [FIXTURE_MULTISIG]: "Earlier name" } });
  await open(page, "/watch", { storage: {
    "opensquadron.watch.v1": FIXTURE_MULTISIG,
    [LEGACY_BOOK_KEY]: legacy,
  } });
  const watch = page.getByRole("region", { name: "Watched squadron" });
  const link = watch.getByRole("link", { name: FIXTURE_MULTISIG, exact: true });
  await expect(watch.getByRole("heading", { name: "Squadron on Mainnet" })).toBeVisible();
  await expect(link).toHaveAttribute("href", "https://solscan.io/account/" + FIXTURE_MULTISIG);
  await page.evaluate(key => {
    localStorage.setItem(key, JSON.stringify({ network: "devnet" }));
    window.dispatchEvent(new StorageEvent("storage", { key }));
  }, STORAGE_KEY);
  await expect(watch.getByRole("heading", { name: "Squadron on Devnet" })).toBeVisible();
  await expect(watch.getByTestId("squadron-threshold")).toHaveText("2 of 3 voters must approve");
  await expect(watch.getByRole("heading", { name: "Members (4)" })).toBeVisible();
  await expect(watch.getByTestId("squadron-members").getByRole("listitem")).toHaveCount(4);
  await expect(link).toHaveAttribute("href", "https://solscan.io/account/" + FIXTURE_MULTISIG + "?cluster=devnet");
  await expect(watch).not.toContainText("Earlier name");
  for (const key of [bookKey("mainnet-beta"), bookKey("devnet")]) {
    expect(await page.evaluate(k => localStorage.getItem(k), key)).toBeNull();
  }
});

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
