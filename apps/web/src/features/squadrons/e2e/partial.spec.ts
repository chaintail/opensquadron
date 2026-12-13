import { expect, test, type Page } from "@playwright/test";
import { expectReadable } from "../../../../e2e/support/readability.ts";
import { FIXTURE_MULTISIG as first } from "../../../data/fixture/index.ts";
import { go, open } from "../../connect/e2e/harness/open.ts";
import { SECOND_MULTISIG as second } from "../../connect/e2e/harness/scenarios.ts";
import { BOOK_KEY, emptyBook, serializeBook } from "../book.ts";

const scenario = { list: "partial" } as const;
const saved = (page: Page) => page.evaluate(key => localStorage.getItem(key), BOOK_KEY);
const recover = (page: Page) => page.evaluate(() => { window.__scenario!.rosterRecovered = true; });

test("a partial list keeps the verified row and only offers a direct read for the missing address", async ({ page, isMobile }) => {
  await open(page, "/squadrons", { scenario });
  const current = page.getByTestId("s03-list");
  await expect(current).toContainText("Halyard Treasury");
  await expect(current.getByRole("listitem")).toHaveCount(1);
  await expect(page.getByTestId("s03-empty")).toHaveCount(0);
  const issue = page.getByTestId("s03-unavailable");
  await expect(issue).toContainText("Mainnet");
  await expect(issue).toContainText(second);
  await expect(issue).not.toContainText(/Reserve Crew|approvals?|pending|\$|Healthy/i);
  for (const width of isMobile ? [390, 320] : [1280]) {
    await page.setViewportSize({ width, height: 800 });
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await expectReadable(issue);
    }
  }
  const direct = issue.getByRole("link", { name: /Read directly/ });
  await expect(direct).toHaveAttribute("href", "/s/" + second);
  await direct.focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL("/s/" + second);
  await expect(page.getByTestId("s05")).toBeVisible();
  expect(await saved(page)).toBeNull();
});

test("an unavailable saved address appears once and stays archived until restored", async ({ page }) => {
  const raw = serializeBook({ ...emptyBook(), added: [second], names: { [second]: "Rainy day" }, current: second });
  await open(page, "/squadrons", { scenario, storage: { [BOOK_KEY]: raw } });
  const issue = page.getByTestId("s03-unavailable");
  await expect(issue).toContainText("Rainy day");
  await expect(page.getByTestId(`s03-row-${second}`)).toHaveCount(0);
  expect(await saved(page)).toBe(raw);
  await issue.getByRole("button", { name: "More for Rainy day" }).click();
  await page.getByTestId("s03-menu-archive").click();
  await expect(issue).toHaveCount(0);
  await expect(page.getByTestId("s03")).not.toContainText(second);
  await page.getByTestId("s03-archived-toggle").click();
  const archived = page.getByTestId("s03-archived-unavailable");
  await expect(archived).toContainText(second);
  await archived.getByRole("button", { name: "More for Rainy day" }).click();
  await page.getByTestId("s03-menu-restore").click();
  // The native modal retains focus until the sheet finishes closing.
  await expect(page.locator("dialog[open]")).toHaveCount(0);
  await expect(issue).toBeVisible();
  await recover(page);
  const retry = issue.getByRole("button", { name: "Retry list" });
  await retry.focus();
  await expect(retry).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId(`s03-row-${second}`)).toContainText("Rainy day");
  await expect(page.getByTestId(`s03-row-${second}`)).toContainText("$4,210.55");
  await expect(issue).toHaveCount(0);
  expect(await saved(page)).toBe(raw);
});

test("watching and Find with my key share the partial result and a successful retry", async ({ page }) => {
  await open(page, "/connect", { scenario });
  await page.getByTestId("s01-watch").click();
  await page.getByTestId("s01-watch-input").fill(first);
  await page.getByTestId("s01-watch-open").click();
  await expect(page.getByTestId("s01-discovered")).toContainText("Halyard Treasury");
  await expect(page.getByTestId("s01-unavailable")).toContainText(second);
  await expect(page.getByTestId("s01-discovered-empty")).toHaveCount(0);
  await go(page, "/squadrons");
  await page.getByTestId("s03-add").click();
  await page.getByTestId("s03-add-discover").click();
  await expect(page.getByTestId(`s03-discover-${first}-add`)).toBeEnabled();
  const issue = page.getByTestId("s03-discover-unavailable");
  await expect(issue.getByRole("link")).toHaveAttribute("href", "/s/" + second);
  const add = page.getByTestId(`s03-discover-${second}-add`);
  await expect(add).toHaveCount(0);
  await expectReadable(issue);
  await recover(page);
  await issue.getByRole("button", { name: "Retry list" }).click();
  await expect(add).toBeEnabled();
  await expect(issue).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.getByTestId(`s03-row-${second}`)).toContainText("Reserve Crew");
  await expect(page.getByTestId("s03-unavailable")).toHaveCount(0);
  expect(await saved(page)).toBeNull();
});

test("a complete outage never presents an empty or partial list", async ({ page }) => {
  await open(page, "/squadrons", { scenario: { list: "unavailable" } });
  const error = page.getByTestId("s03-error");
  await expect(error).toBeVisible({ timeout: 15_000 });
  for (const id of ["s03-empty", "s03-list", "s03-unavailable"]) await expect(page.getByTestId(id)).toHaveCount(0);
  await recover(page);
  await error.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByTestId("s03-list").getByRole("listitem")).toHaveCount(2);
  await expect(error).toHaveCount(0);
});

test("switching networks clears both sides of a partial roster", async ({ page }) => {
  await open(page, "/squadrons", { scenario });
  await expect(page.getByTestId("s03-unavailable")).toContainText(second);
  await go(page, "/settings");
  await page.getByTestId("s02-network").click();
  await page.getByRole("combobox", { name: "Network" }).selectOption("devnet");
  await page.getByRole("button", { name: "Save connection" }).click();
  await expect(page.getByTestId("s02-network")).toContainText("Devnet");
  await go(page, "/squadrons");
  await expect(page.getByTestId("s03-empty")).toContainText("Devnet");
  await expect(page.getByTestId("s03-unavailable")).toHaveCount(0);
  await expect(page.getByTestId("s03-list")).toHaveCount(0);
});
