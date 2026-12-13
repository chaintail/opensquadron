import { expect, test, type Locator, type Page } from "@playwright/test";
import { expectReadable } from "../../../../e2e/support/readability.ts";
import { createFixtureData, FIXTURE_MULTISIG as first } from "../../../data/fixture/index.ts";
import { go, open } from "../../connect/e2e/harness/open.ts";
import { SECOND_MULTISIG as second } from "../../connect/e2e/harness/scenarios.ts";
import { BOOK_KEY, emptyBook, serializeBook } from "../book.ts";

const row = (page: Page, key: string) => page.getByTestId(`s03-row-${key}`);
const saved = (key: string) => ({ [BOOK_KEY]: serializeBook({ ...emptyBook(), added: [key] }) });

async function limited(item: Locator, statement: string, status: string) {
  await expect(item.getByText(statement, { exact: true })).toBeVisible();
  await expect(item.getByRole("link")).toHaveAccessibleName(new RegExp(statement));
  await expect(item.getByRole("img", { name: status })).toBeVisible();
  await expect(item.locator('[aria-label="Healthy"], [data-testid$="-pending"]')).toHaveCount(0);
}

test("watch-only discovery and roster qualify both empty and positive windows without losing warnings", async ({ page, isMobile }) => {
  await open(page, "/connect", { scenario: { recent: true } });
  await page.getByTestId("s01-watch").click();
  await page.getByTestId("s01-watch-input").fill(first);
  await page.getByTestId("s01-watch-open").click();
  await expect(page.getByTestId("s01-discovered")).toBeVisible();
  for (const path of ["/connect", "/squadrons"]) {
    if (path === "/squadrons") await go(page, path);
    await limited(row(page, first), "None pending in the last 50 transactions", "Unknown");
    await limited(row(page, second), "1 pending in the last 50 transactions", "Look twice");
    for (const width of isMobile ? [390, 320] : [1280]) {
      await page.setViewportSize({ width, height: 800 });
      for (const colorScheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme });
        await expectReadable(row(page, first));
        await expectReadable(row(page, second));
      }
    }
  }
  const openSecond = row(page, second).getByRole("link");
  await openSecond.focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(`/s/${second}`);
  await expect(page.getByTestId("s05")).toBeVisible();
});

test("a saved address keeps a known stop when only recent transactions could be read", async ({ page }) => {
  await open(page, "/squadrons", { scenario: { list: "empty", recent: true, health: "stop" }, storage: saved(second) });
  await limited(row(page, second), "1 pending in the last 50 transactions", "Stopped");
  await expect(row(page, second)).toContainText("$4,210.55");
});

test("an archived extra row with no recent decisions cannot claim full health", async ({ page }) => {
  const book = serializeBook({ ...emptyBook(), added: [first], archived: [first] });
  await open(page, "/squadrons", { scenario: { list: "empty", recent: true, health: "pass" }, storage: { [BOOK_KEY]: book } });
  await page.getByTestId("s03-archived-toggle").click();
  const item = row(page, first);
  await expect(item).toHaveAttribute("data-archived", "");
  await limited(item, "None pending in the last 50 transactions", "Unknown");
  await expectReadable(item);
});

test("an absent overview keeps an independent stop and the direct link without any balance or count", async ({ page }) => {
  const key = createFixtureData().snapshot.vaults[0]!.address;
  await open(page, "/squadrons", { scenario: { list: "empty", health: "stop" }, storage: saved(key) });
  const item = row(page, key);
  await expect(item).toContainText("Overview unavailable", { timeout: 15_000 });
  await expect(item.getByRole("link")).toHaveAttribute("href", `/s/${key}`);
  await expect(item.getByRole("img", { name: "Stopped" })).toBeVisible();
  await expect(item).not.toContainText(/pending|last 50|\$/i);
});

test("a failed health check cannot erase a complete pending count or imply good health", async ({ page }) => {
  await open(page, "/squadrons", { scenario: { list: "empty", health: "error" }, storage: saved(second) });
  const item = row(page, second);
  await expect(item.getByText("Health unavailable")).toBeVisible({ timeout: 15_000 });
  await expect(item.getByRole("img", { name: "Unknown" })).toBeVisible();
  await expect(item.getByRole("link")).toHaveAccessibleName(/Health unavailable/);
  await expect(page.getByTestId(`s03-row-${second}-pending`)).toHaveAttribute("aria-label", "1 pending");
  await expect(item).not.toContainText("last 50");
  await expectReadable(item);
});

test("a failed refresh removes current counts and healthy labels for listed and saved rows", async ({ page }) => {
  await open(page, "/squadrons", { scenario: { list: "one", health: "pass" }, storage: saved(second), clock: true });
  await page.clock.runFor(2_000);
  const list = page.getByTestId("s03-list");
  await expect(list.getByRole("img", { name: "Healthy" })).toHaveCount(2);
  const badge = page.getByTestId(`s03-row-${second}-pending`);
  await expect(badge).toHaveAttribute("aria-label", "1 pending");
  await page.evaluate(() => { window.__scenario!.failReads = true; });
  await page.clock.fastForward(20_000);
  await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
  await page.clock.runFor(10_000);
  await expect(page.getByTestId("s03-stale")).toBeVisible();
  await expect(list.getByText("Stale", { exact: true })).toHaveCount(2);
  await expect(row(page, second)).toContainText("Health check stale");
  await expect(row(page, second)).toContainText("$4,210.55");
  await expect(list.getByRole("img", { name: "Unknown" })).toHaveCount(2);
  await expect(list.locator('[aria-label="Healthy"], [data-testid$="-pending"]')).toHaveCount(0);
  await page.evaluate(() => { window.__scenario!.failReads = false; });
  await page.clock.fastForward(20_000);
  await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
  await page.clock.runFor(2_000);
  await expect(list.getByRole("img", { name: "Healthy" })).toHaveCount(2);
  await expect(badge).toBeVisible();
  await expect(list).not.toContainText(/stale|last 50/i);
});
