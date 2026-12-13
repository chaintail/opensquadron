import { expect, test, type Page } from "@playwright/test";
import { expectReadable } from "../../../../e2e/support/readability.ts";
import { STORAGE_KEY, type Network } from "../../../app/settings.ts";
import { FIXTURE_MULTISIG as first } from "../../../data/fixture/index.ts";
import { go, open } from "../../connect/e2e/harness/open.ts";
import { SECOND_MULTISIG as second } from "../../connect/e2e/harness/scenarios.ts";
import { bookKey, emptyBook, LEGACY_BOOK_KEY, parseBook } from "../book.ts";

const main = bookKey("mainnet-beta");
const dev = bookKey("devnet");
const raw = JSON.stringify({
  ...emptyBook(), seeded: true, added: [first, second], archived: [second],
  names: { [first]: "Shared reserve", [second]: "Old operations" }, current: first,
  pending: { [first]: { signature: "2".repeat(64), createdAt: Date.now() } },
});
const saved = (page: Page, key: string) => page.evaluate(k => localStorage.getItem(k), key);
const row = (page: Page, key: string) => page.getByTestId(`s03-row-${key}`);
const showEarlier = (page: Page) => page.getByTestId("s03-earlier").click();
const selectEarlier = (page: Page, key: string) => page.getByTestId(`s03-check-${key}`).click();

async function switchNetwork(page: Page, network: Network) {
  await go(page, "/settings");
  await page.getByTestId("s02-network").click();
  await page.getByRole("combobox", { name: "Network" }).selectOption(network);
  await page.getByRole("button", { name: "Save connection" }).click();
  await expect(page.getByTestId("s02-network")).toContainText(network === "devnet" ? "Devnet" : "Mainnet");
  await go(page, "/squadrons");
  await expect(page.getByTestId("s03")).toBeVisible();
}

test("leaving a running member search for another network cancels it and starts at the first position", async ({ page }) => {
  await open(page, "/squadrons", { storage: { "opensquadron.watch.v1": first }, scenario: { coverage: "hold" } });
  const search = page.getByTestId("s03-search");
  await search.getByRole("button", { name: "Check next 10 positions" }).click();
  await expect(search).toContainText("2 of 20 lookups complete");
  await switchNetwork(page, "devnet");
  await page.waitForFunction(() => window.__scenario?.stopped);
  await page.evaluate(() => window.__scenario!.release?.());
  await expect(search).toContainText("first 10 member positions");
  await expect(search.getByRole("button", { name: "Stop search" })).toHaveCount(0);
  await expect(row(page, second)).toHaveCount(0);
  expect(await saved(page, dev)).toBeNull();
});

test("the real network switch keeps aliases, archives and the last squadron separate", async ({ page }) => {
  await open(page, "/squadrons", { storage: { [main]: JSON.stringify({
    ...emptyBook(), added: [first, second], archived: [second], names: { [first]: "Live reserve" }, current: first,
  }) } });
  await expect(row(page, first)).toContainText("Live reserve");
  await expect(row(page, first)).toContainText("Current");
  await expect(row(page, second)).toHaveCount(0);
  const before = await saved(page, main);

  await switchNetwork(page, "devnet");
  await expect(row(page, first)).toContainText("Halyard Treasury");
  await expect(row(page, first)).not.toContainText("Current");
  await expect(row(page, second)).toBeVisible();
  await expect(page.getByTestId("s03-archived")).toHaveCount(0);
  expect(await saved(page, dev)).toBeNull();
  await page.getByTestId(`s03-row-${first}-more`).click();
  await page.getByTestId("s03-menu-rename").click();
  await page.getByTestId("s03-rename-input").fill("Practice reserve");
  await page.getByTestId("s03-rename-save").click();
  await expect(row(page, first)).toContainText("Practice reserve");
  await page.getByTestId(`s03-row-${first}-more`).click();
  await page.getByTestId("s03-menu-archive").click();
  await expect(row(page, first)).toHaveCount(0);
  await row(page, second).getByRole("link").click();
  await expect(page).toHaveURL("/s/" + second);
  expect(parseBook(await saved(page, dev))).toMatchObject({ names: { [first]: "Practice reserve" }, current: second, archived: [first] });
  expect(await saved(page, main)).toBe(before);
  expect(await saved(page, LEGACY_BOOK_KEY)).toBeNull();

  await switchNetwork(page, "mainnet-beta");
  await expect(row(page, first)).toContainText("Live reserve");
  await expect(row(page, first)).toContainText("Current");
  await expect(row(page, second)).toHaveCount(0);
  await switchNetwork(page, "devnet");
  await page.reload();
  await expect(row(page, second)).toContainText("Current");
  await page.getByTestId("s03-archived-toggle").click();
  await expect(row(page, first)).toContainText("Practice reserve");
});

test("review an earlier list one address at a time without inheriting selection or submission state", async ({ page, isMobile }) => {
  await open(page, "/squadrons", { scenario: { list: "empty" }, storage: { [LEGACY_BOOK_KEY]: raw } });
  await expect(page.getByTestId("s03-empty")).toBeVisible();
  await expect(page.getByTestId("s03")).not.toContainText("Shared reserve");
  await expect(page.getByTestId("s03-earlier")).toContainText("Mainnet");
  const invite = page.getByTestId("s03-earlier");
  await invite.focus();
  await page.keyboard.press("Enter");
  const sheet = page.getByTestId("s03-earlier-sheet");
  await expect(sheet).toContainText("saved without a network");
  await expect(sheet).toContainText(first);
  await expect(sheet).toContainText("Archived");
  await expect(page.getByTestId("s03-preview-add")).toHaveCount(0);
  await selectEarlier(page, first);
  const copy = page.getByTestId("s03-preview-add");
  await expect(copy).toHaveText("Copy to Mainnet");
  await expect(sheet).toContainText("Read from 2 endpoints");
  for (const width of isMobile ? [390, 320] : [1280]) {
    await page.setViewportSize({ width, height: 800 });
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await expectReadable(page.getByTestId("s03-preview"));
      expect(await sheet.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    }
  }
  expect(await saved(page, main)).toBeNull();
  if (isMobile) await copy.tap();
  else await copy.press("Enter");
  await expect(page.getByTestId("s03-copy-result")).toContainText("Added to Mainnet.");
  expect(parseBook(await saved(page, main))).toEqual({ ...emptyBook(), added: [first], names: { [first]: "Shared reserve" } });
  await expect(page.getByTestId(`s03-check-${first}`)).toHaveCount(0);
  await selectEarlier(page, second);
  await expect(sheet).toContainText("stay archived");
  await copy.click();
  await expect(page.getByTestId("s03-copy-result")).toContainText("Mainnet archive");
  await sheet.getByRole("button", { name: "Done" }).click();
  await expect(page.getByTestId("s03-earlier")).toHaveCount(0);
  await page.getByTestId("s03-archived-toggle").click();
  await expect(row(page, second)).toContainText("Old operations");
  expect(await saved(page, LEGACY_BOOK_KEY)).toBe(raw);
  expect(await saved(page, dev)).toBeNull();
});

test("a failed verification can never copy an old name to the active network", async ({ page }) => {
  await open(page, "/squadrons", { scenario: { list: "missing" }, storage: {
    [LEGACY_BOOK_KEY]: raw, [STORAGE_KEY]: JSON.stringify({ network: "devnet" }),
  } });
  await expect(page.getByTestId("s03-earlier")).toContainText("Devnet");
  await showEarlier(page);
  await selectEarlier(page, first);
  await expect(page.getByTestId("s03-preview-error")).toBeVisible();
  await expect(page.getByTestId("s03-preview-add")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("s03-earlier-sheet")).toBeHidden();
  expect(await saved(page, LEGACY_BOOK_KEY)).toBe(raw);
  expect(await saved(page, dev)).toBeNull();
  expect(await saved(page, main)).toBeNull();
});

test("a replaced source or destination invalidates the selected review without overwriting a newer name", async ({ page }) => {
  await open(page, "/squadrons", { storage: { [LEGACY_BOOK_KEY]: raw } });
  await showEarlier(page);
  const replace = (key: string, value: string) => page.evaluate(({ key, value }) => {
    localStorage.setItem(key, value);
    window.dispatchEvent(new StorageEvent("storage", { key }));
  }, { key, value });
  const copy = page.getByTestId("s03-preview-add");
  await selectEarlier(page, first);
  await expect(copy).toBeVisible();
  await replace(LEGACY_BOOK_KEY, raw.replace("Shared reserve", "Different list"));
  await expect(copy).toHaveCount(0);
  const sheet = page.getByTestId("s03-earlier-sheet");
  await expect(sheet).toContainText("The list changed");
  await sheet.getByRole("button", { name: "Earlier squadrons" }).click();
  await selectEarlier(page, first);
  await expect(copy).toBeVisible();
  const newer = JSON.stringify({ ...emptyBook(), added: [first], names: { [first]: "Newer name" } });
  await replace(main, newer);
  await expect(copy).toHaveCount(0);
  expect(await saved(page, main)).toBe(newer);
  await replace(STORAGE_KEY, JSON.stringify({ network: "devnet" }));
  await expect(sheet).toBeHidden();
  await expect(page.getByTestId("s03-earlier")).toContainText("Devnet");
  await expect(page.getByTestId("s03")).not.toContainText("Newer name");
  expect(await saved(page, dev)).toBeNull();
});

test("a silently ignored write is limited to this network and this tab", async ({ page }) => {
  await page.addInitScript(key => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (k, value) { if (k !== key) write.call(this, k, value); };
  }, dev);
  await open(page, "/squadrons", { scenario: { list: "empty" }, storage: {
    [LEGACY_BOOK_KEY]: raw, [STORAGE_KEY]: JSON.stringify({ network: "devnet" }),
  } });
  await showEarlier(page);
  await selectEarlier(page, first);
  await page.getByRole("button", { name: "Copy to Devnet", exact: true }).click();
  await expect(page.getByTestId("s03-copy-result")).toContainText("Changes last until reload");
  await page.getByRole("button", { name: "Done" }).click();
  await expect(row(page, first)).toContainText("Shared reserve");
  expect(await saved(page, dev)).toBeNull();
  await switchNetwork(page, "mainnet-beta");
  await expect(row(page, first)).toHaveCount(0);
  await switchNetwork(page, "devnet");
  await expect(row(page, first)).toContainText("Shared reserve");
  await page.reload();
  await expect(page.getByTestId("s03-empty")).toBeVisible();
  await expect(row(page, first)).toHaveCount(0);
  expect(await saved(page, LEGACY_BOOK_KEY)).toBe(raw);
});
