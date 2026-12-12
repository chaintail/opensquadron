/** A single first-run path across screens. Data, providers and wallet all live in this fixture. */
import { expect, test } from "@playwright/test";
import { open, shot } from "./harness/open.ts";
import { SECOND_MULTISIG } from "./harness/scenarios.ts";

test("add from a link during limited discovery and reopen the saved address after a reload", async ({ page }, info) => {
  const phone = info.project.name === "phone";
  await open(page, "/connect", { wallets: ["Phantom", "Solflare"], scenario: { list: "limited" } });
  await expect(page.getByTestId("s01-wallet-phantom")).toBeVisible();
  if (phone) await shot(page, "01-connect-phone");
  await page.getByTestId("s01-open").click();
  await expect(page.getByTestId("s03-error")).toBeVisible();
  await page.getByTestId("s03-add").click();
  await page.getByTestId("s03-add-link").click();
  await page.getByTestId("s03-input").fill(`https://example.test/s/${SECOND_MULTISIG}`);
  await expect(page.getByTestId("s03-preview")).toContainText(SECOND_MULTISIG);
  if (!phone) await shot(page, "02-preview-desktop");
  await page.getByTestId("s03-preview-add").click();
  const row = page.getByTestId(`s03-row-${SECOND_MULTISIG}`);
  await expect(row).toBeVisible();
  await page.reload();
  await page.locator("main").waitFor();
  await expect(row).toBeVisible();
  await row.getByRole("link").press("Enter");
  await expect(page).toHaveURL(new RegExp(`/s/${SECOND_MULTISIG}$`));
});

test("review settings and local event choices without a wallet in night mode", async ({ page }, info) => {
  const phone = info.project.name === "phone";
  await page.emulateMedia({ colorScheme: "dark" });
  await open(page, "/settings");
  await expect(page.getByTestId("s02-rpc-setup")).toBeVisible();
  if (!phone) await shot(page, "03-settings-desktop");
  await page.getByTestId("s02-notifications").click();
  await expect(page.getByTestId("s26-telegram-connect")).toBeVisible();
  await page.getByTestId("s26-event-health").click();
  await expect(page.getByTestId("s26-event-health")).toHaveAttribute("aria-checked", "false");
  if (phone) await shot(page, "04-events-phone");
  await page.goBack();
  await expect(page.getByTestId("s02-notifications-summary")).toContainText("4 of 5");
});
