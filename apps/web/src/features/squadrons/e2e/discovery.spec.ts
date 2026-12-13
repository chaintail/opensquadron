import { expect, test, type Page } from "@playwright/test";
import { expectReadable } from "../../../../e2e/support/readability.ts";
import { FIXTURE_MULTISIG as first } from "../../../data/fixture/index.ts";
import { connectWallet, go, open, smallTargets } from "../../connect/e2e/harness/open.ts";
import { SECOND_MULTISIG as second } from "../../connect/e2e/harness/scenarios.ts";
import { NEXT_KEY, WALLET_KEY } from "../../connect/e2e/harness/wallet.ts";
import { BOOK_KEY, emptyBook, serializeBook } from "../book.ts";

const watching = { "opensquadron.watch.v1": first };
const pages = (page: Page) => page.evaluate(() => window.__scenario?.pages);

test("a denied address lookup offers recovery instead of declaring the watched key empty", async ({ page }) => {
  await open(page, "/connect", { storage: watching, scenario: { coverage: "self" } });
  const search = page.getByTestId("s01-search");
  await expect(search).toContainText("watched address");
  await expect(search).toContainText("first 10 member positions");
  await expect(page.getByTestId("s01-squadrons")).not.toContainText(/No squadrons|No matches|private message/);
  const action = search.getByRole("button", { name: "Retry address check" });
  await action.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("s01-discovered")).toContainText("Halyard Treasury");
  await expect(search).not.toContainText("watched address");
  expect(await pages(page)).toEqual(["initial", "retry"]);
});

test("a wallet can continue an empty first page by keyboard and return to the initial scope", async ({ page }) => {
  await open(page, "/connect", { wallets: ["Phantom"], scenario: { coverage: "empty" } });
  await connectWallet(page);
  const search = page.getByTestId("s01-search");
  await expect(search).toContainText("No matches in the first 10 member positions.");
  await expect(search).toContainText("farther down");
  const next = search.getByRole("button", { name: "Check next 10 positions" });
  await next.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("s01-discovered")).toContainText("Reserve Crew");
  await expect(search).toContainText("Checked the first 20 member positions");
  await expectReadable(search);
  await search.getByRole("button", { name: "Start over" }).click();
  await expect(search).toContainText("No matches in the first 10");
  await expect(page.getByTestId("s01-discovered")).toHaveCount(0);
  expect(await pages(page)).toEqual(["initial", "next", "initial"]);
  expect(await page.evaluate(key => localStorage.getItem(key), BOOK_KEY)).toBeNull();
});

test("a valid watch and interrupted membership search share one precise retry with Find with my key", async ({ page }) => {
  await open(page, "/squadrons", { storage: watching, scenario: { coverage: "member" } });
  const search = page.getByTestId("s03-search");
  await expect(page.getByTestId("s03-list")).toContainText("Halyard Treasury");
  await expect(search).toContainText("Member search interrupted.");
  await expect(search).toContainText("Checked the first member position.");
  await expect(search).not.toContainText(/private message|first 2 member positions/);
  await page.getByTestId("s03-add").click();
  await page.getByTestId("s03-add-discover").click();
  const sheet = page.getByTestId("s03-discover-search");
  await expect(sheet).toContainText("Member search interrupted.");
  await expectReadable(sheet);
  const retry = sheet.getByRole("button", { name: "Retry member search" });
  await retry.focus();
  await page.keyboard.press("Enter");
  for (const key of [first, second]) await expect(page.getByTestId(`s03-discover-${key}-add`)).toBeEnabled();
  await expect(sheet).toContainText("first 10 member positions");
  await page.keyboard.press("Escape");
  await expect(search).not.toContainText("interrupted");
  await expect(page.getByTestId("s03-list").getByRole("listitem")).toHaveCount(2);
  expect(await pages(page)).toEqual(["initial", "retry"]);
});

test("later layout failures retain the earlier roster and resume at the first missed lookup", async ({ page, isMobile }) => {
  await open(page, "/squadrons", { storage: watching, scenario: { coverage: "interrupt" } });
  const search = page.getByTestId("s03-search");
  const list = page.getByTestId("s03-list");
  await search.getByRole("button", { name: "Check next 10 positions" }).click();
  await expect(list).toContainText("Halyard Treasury");
  await expect(search).toContainText("Member search interrupted.");
  await expect(search).toContainText("first 11 member positions");
  await expect(search).not.toContainText("first 12");
  for (const width of isMobile ? [390, 320] : [1280]) {
    await page.setViewportSize({ width, height: 820 });
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await expectReadable(search);
      expect(await smallTargets(page, '[data-testid="s03-search"]')).toEqual([]);
    }
  }
  await search.getByRole("button", { name: "Retry member search" }).click();
  await expect(list.getByRole("listitem")).toHaveCount(2);
  await expect(search).toContainText("first 20 member positions");
  expect(await pages(page)).toEqual(["initial", "next", "retry"]);
});

test("a manual step reports progress and stops independently of saved addresses", async ({ page }) => {
  const saved = serializeBook({ ...emptyBook(), added: [second] });
  const storage = { ...watching, [BOOK_KEY]: saved };
  await open(page, "/squadrons", { scenario: { coverage: "hold" }, storage });
  const search = page.getByTestId("s03-search");
  const rows = page.getByTestId("s03-list");
  await expect(page.getByTestId(`s03-row-${second}`)).toContainText("$4,210.55");
  await expect(page.getByRole("button", { name: "Stop search" })).toHaveCount(0);
  await search.getByRole("button", { name: "Check next 10 positions" }).click();
  await expect(search).toContainText("2 of 20 lookups complete");
  await expect(rows.getByRole("button", { name: /Stop/ })).toHaveCount(0);
  await search.getByRole("button", { name: "Stop search" }).click();
  await page.waitForFunction(() => window.__scenario?.stopped);
  await expect(search).toContainText("first 10 member positions");
  await expect(page.getByTestId(`s03-row-${second}`)).toContainText("$4,210.55");
  await expect(rows).toContainText("Halyard Treasury");
  expect(await pages(page)).toEqual(["initial", "next"]);
  expect(await page.evaluate(key => localStorage.getItem(key), BOOK_KEY)).toBe(saved);
});

test("a shorter endpoint plan offers only its remaining positions", async ({ page }) => {
  await open(page, "/squadrons", { storage: { "opensquadron.watch.v1": WALLET_KEY }, scenario: { coverage: "bounded" } });
  const search = page.getByTestId("s03-search");
  await expect(search).toContainText("first 3 member positions");
  await expect(page.getByTestId("s03")).not.toContainText("No squadrons");
  await search.getByRole("button", { name: "Check next 2 positions" }).click();
  await expect(search).toContainText("first 5 member positions");
  await expect(search).toContainText("Search limit reached.");
  await expect(search.getByRole("button", { name: /Check next/ })).toHaveCount(0);
  expect(await pages(page)).toEqual(["initial", "next"]);
});

test("a new wallet cannot receive a late page from the old member search", async ({ page }) => {
  await open(page, "/connect", { wallets: ["Phantom", "Solflare"], scenario: { coverage: "hold" } });
  await connectWallet(page);
  const search = page.getByTestId("s01-search");
  await search.getByRole("button", { name: "Check next 10 positions" }).click();
  await expect(search).toContainText("2 of 20 lookups complete");
  await page.getByTestId("s01-switch").click();
  await page.getByTestId("s01-wallet-solflare").click();
  await expect(page.getByTestId("s01-key")).toContainText(NEXT_KEY.slice(-4));
  await page.waitForFunction(() => window.__scenario?.stopped);
  await page.evaluate(() => window.__scenario!.release?.());
  await expect(search).toContainText("first 10 member positions");
  await expect(page.getByTestId("s01-discovered")).not.toContainText("Reserve Crew");
});

test("a denied lookup leaves the independent paste, verify, add and open path usable", async ({ page }) => {
  await open(page, "/connect", { storage: watching, scenario: { coverage: "self" } });
  await expect(page.getByTestId("s01-search")).toContainText("watched address");
  await go(page, "/squadrons");
  await expect(page.getByTestId("s03-empty")).toHaveCount(0);
  await page.getByTestId("s03-add").click();
  await page.getByTestId("s03-add-discover").click();
  await expect(page.getByTestId("s03-discover-search")).toContainText("watched address");
  await page.getByTestId("s03-discover-paste").click();
  await page.getByTestId("s03-input").fill(second);
  await expect(page.getByTestId("s03-preview")).toContainText("Read from 2 endpoints");
  await page.getByTestId("s03-preview-add").click();
  const row = page.getByTestId(`s03-row-${second}`);
  await expect(row).toContainText("$4,210.55");
  await expect(page.getByTestId("s03-search")).toContainText("watched address");
  await row.getByRole("link").click();
  await expect(page).toHaveURL("/s/" + second);
  await expect(page.getByTestId("s05")).toBeVisible();
});
