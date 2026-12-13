/** Run with the connect/e2e config and the same isolated development provider as the switcher. */
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { expectReadable } from "../../../../e2e/support/readability.ts";
import { createFixtureData, FIXTURE_MULTISIG, FIXTURE_OBSERVED_AT } from "../../../data/fixture/index.ts";
import { go, open, shot, smallTargets } from "../../connect/e2e/harness/open.ts";
import { SECOND_MULTISIG } from "../../connect/e2e/harness/scenarios.ts";
import { BOOK_KEY, addSquadron, emptyBook, openSquadron, renameSquadron, serializeBook } from "../../squadrons/book.ts";

test.beforeEach(async ({ page }) => {
  await page.route(/^https?:\/\/(?!localhost[:/]|127\.0\.0\.1[:/])/, (route) => route.abort());
});

async function layout(page: Page) {
  await expect(page.locator("main h1")).toHaveCount(1);
  expect(await smallTargets(page)).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  const primary = page.locator("main .os-btn--primary");
  await expect(primary).toBeInViewport();
  const contrast = await primary.evaluate((button) => {
    // Canvas resolves the shell's light-dark() and color-mix() results to sRGB.
    const context = document.createElement("canvas").getContext("2d")!;
    const luminance = (color: string) => {
      context.fillStyle = color;
      context.fillRect(0, 0, 1, 1);
      const channels = Array.from(context.getImageData(0, 0, 1, 1).data, (byte) => byte / 255);
      const linear = channels.map((v) => v < 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
      return linear[0]! * 0.2126 + linear[1]! * 0.7152 + linear[2]! * 0.0722;
    };
    const style = getComputedStyle(button);
    const ink = luminance(style.color);
    const fill = luminance(style.backgroundColor);
    return (Math.max(ink, fill) + 0.05) / (Math.min(ink, fill) + 0.05);
  });
  expect(contrast).toBeGreaterThanOrEqual(4.5);
}

async function enter(page: Page, id: string, path: string, destination: string) {
  const link = page.getByTestId(`landing-${id}`);
  await expect(link).toHaveAttribute("href", path);
  await link.focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(path);
  await expect(page.getByTestId(destination)).toBeVisible();
}

const storage = {
  [BOOK_KEY]: serializeBook(renameSquadron(openSquadron(addSquadron(emptyBook(), FIXTURE_MULTISIG), FIXTURE_MULTISIG), FIXTURE_MULTISIG, "Reserve")),
};

test("welcome opens all setup routes by keyboard without a wallet", async ({ page }, info) => {
  await open(page, "/", { scenario: { list: "empty" } });
  await expect(page.getByTestId("landing-welcome")).toContainText("without signing");
  await expect(page.getByTestId("landing-hero")).toHaveCount(0);
  await expect(page.locator("main .os-btn--primary")).toHaveCount(1);
  await layout(page);
  await shot(page, `${info.project.name}-welcome`);
  await page.locator("main").focus();
  await page.keyboard.press("Tab");
  await expect(page.getByTestId("landing-add")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByTestId("landing-connect")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByTestId("landing-create")).toBeFocused();
  await enter(page, "connect", "/connect", "s01");
  await go(page, "/");
  await enter(page, "create", "/create", "s04");
  await go(page, "/");
  await enter(page, "add", "/squadrons", "s03");
  await page.getByTestId("s03-add").click();
  await page.getByTestId("s03-add-paste").click();
  await page.getByLabel("Address", { exact: true }).fill(FIXTURE_MULTISIG);
  await page.getByTestId("s03-preview-add").click();
  await expect(page.getByTestId(`s03-row-${FIXTURE_MULTISIG}`)).toBeVisible();
  await page.goto("/");
  await expect(page.getByTestId("landing-overview")).toHaveAttribute("href", `/s/${FIXTURE_MULTISIG}`);
  await expect(page.getByTestId("landing-watch-only")).toBeVisible();
});

test("the no-wallet summary uses the provider limit without changing the reported value", async ({ page }) => {
  await page.clock.setFixedTime(FIXTURE_OBSERVED_AT + 60_000);
  await open(page, "/", { storage });
  const chip = page.getByTestId("landing-source");
  await expect(chip).toHaveText("Pyth 1 min");
  await page.clock.setFixedTime(FIXTURE_OBSERVED_AT + 60_001);
  await expect(chip).toHaveText("Pyth 1 min old");
  await expect(page.getByTestId("landing-nav")).toHaveAttribute("aria-label", "$16,587.43");
  const area = await chip.boundingBox();
  expect(area && area.x >= 0 && area.x + area.width <= page.viewportSize()!.width).toBeTruthy();
});

test("saved squadron and switcher work without waiting for discovery", async ({ page }, info) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await open(page, "/", { scenario: { list: "never" }, storage });
  const heading = page.getByRole("heading", { name: /Reserve/ });
  await expect(heading).toBeVisible();
  const name = await heading.locator("bdi").boundingBox();
  const key = await heading.locator("[dir=ltr]").boundingBox();
  expect(name && key && key.x > name.x + name.width).toBeTruthy();
  await expect(page.getByTestId("landing-nav")).toHaveAttribute("aria-label", "$16,587.43");
  await expect(page.getByTestId("landing-watch-only")).toContainText("Watch only");
  await expect(page.getByTestId("landing-proposals")).toHaveAttribute("href", `/s/${FIXTURE_MULTISIG}/proposals`);
  await layout(page);
  await shot(page, `${info.project.name}-returning`);
  await enter(page, "overview", `/s/${FIXTURE_MULTISIG}`, "s05");
  await go(page, "/");
  await enter(page, "switch", "/squadrons", "s03");
});

test("partial discovery retains the public overview and links the other address without saving it", async ({ page, isMobile }) => {
  await open(page, "/", { scenario: { list: "partial" } });
  await expect(page.getByTestId("landing-overview")).toHaveAttribute("href", `/s/${FIXTURE_MULTISIG}`);
  await expect(page.getByTestId("landing-nav")).toHaveAttribute("aria-label", "$16,587.43");
  await expect(page.getByTestId("landing-error")).toHaveCount(0);
  const issue = page.getByTestId("landing-unavailable");
  await expect(issue).toContainText(SECOND_MULTISIG);
  await expect(issue).not.toContainText(/Reserve Crew|approvals?|pending|\$|Healthy/i);
  for (const width of isMobile ? [390, 320] : [1280]) {
    await page.setViewportSize({ width, height: 800 });
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await expectReadable(issue);
    }
  }
  const direct = issue.getByRole("link", { name: /Read directly/ });
  await direct.focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(`/s/${SECOND_MULTISIG}`);
  await expect(page.getByTestId("s05")).toBeVisible();
  expect(await page.evaluate(key => localStorage.getItem(key), BOOK_KEY)).toBeNull();
});

test("retry from Home restores a watched key’s full list without changing the open treasury", async ({ page }) => {
  await open(page, "/connect", { scenario: { list: "partial" } });
  await page.getByTestId("s01-watch").click();
  await page.getByTestId("s01-watch-input").fill(FIXTURE_MULTISIG);
  await page.getByTestId("s01-watch-open").click();
  await expect(page.getByTestId("s01-unavailable")).toBeVisible();
  await go(page, "/");
  const issue = page.getByTestId("landing-unavailable");
  await expect(page.getByRole("heading", { name: /Halyard Treasury/ })).toBeVisible();
  await expect(issue).toContainText(SECOND_MULTISIG);
  await page.evaluate(() => { window.__scenario!.rosterRecovered = true; });
  await issue.getByRole("button", { name: "Retry list" }).click();
  await expect(issue).toHaveCount(0);
  await expect(page.getByTestId("landing-overview")).toHaveAttribute("href", `/s/${FIXTURE_MULTISIG}`);
  await enter(page, "switch", "/squadrons", "s03");
  await expect(page.getByTestId(`s03-row-${SECOND_MULTISIG}`)).toContainText("Reserve Crew");
});

test("Home keeps the watched treasury visible and links to the later matches after a retry", async ({ page }) => {
  const storage = { "opensquadron.watch.v1": FIXTURE_MULTISIG };
  await open(page, "/", { storage, scenario: { coverage: "interrupt" } });
  const search = page.getByTestId("landing-search");
  const link = page.getByTestId("landing-overview");
  await expect(link).toHaveAttribute("href", `/s/${FIXTURE_MULTISIG}`);
  await expect(search).toContainText("first 10 member positions");
  const more = search.getByRole("button", { name: "Check next 10 positions" });
  await more.focus();
  await page.keyboard.press("Enter");
  await expect(search).toContainText("Member search interrupted.");
  await expect(search).toContainText("first 11 member positions");
  await expect(search).not.toContainText("private message");
  await expectReadable(search);
  await search.getByRole("button", { name: "Retry member search" }).click();
  await expect(search).toContainText("first 20 member positions");
  await expect(link).toHaveAttribute("href", `/s/${FIXTURE_MULTISIG}`);
  await expect(page.getByTestId("landing-switch")).toContainText("View 2 matches");
  await enter(page, "switch", "/squadrons", "s03");
  await expect(page.getByTestId(`s03-row-${SECOND_MULTISIG}`)).toContainText("Reserve Crew");
  await expect(page.getByTestId("s03-search")).toContainText("first 20 member positions");
  expect(await page.evaluate(() => window.__scenario?.pages)).toEqual(["initial", "next", "retry"]);
  expect(await page.evaluate(key => localStorage.getItem(key), BOOK_KEY)).toBeNull();
});

test("a denied watch leaves Home's add-by-address route and a targeted retry available", async ({ page }) => {
  await open(page, "/", { storage: { "opensquadron.watch.v1": FIXTURE_MULTISIG }, scenario: { coverage: "self" } });
  const search = page.getByTestId("landing-search");
  await expect(search).toContainText("watched address");
  await expect(search).not.toContainText(/No matches|private message/);
  await expect(page.getByTestId("landing-add")).toHaveAttribute("href", "/squadrons");
  await search.getByRole("button", { name: "Retry address check" }).click();
  await expect(page.getByTestId("landing-overview")).toHaveAttribute("href", `/s/${FIXTURE_MULTISIG}`);
  await expect(page.getByTestId("landing-search")).not.toContainText("watched address");
  expect(await page.evaluate(() => window.__scenario?.pages)).toEqual(["initial", "retry"]);
});

test("Home clears the last network’s preview and unavailable addresses on a switch", async ({ page }) => {
  await open(page, "/", { scenario: { list: "partial" } });
  await expect(page.getByTestId("landing-unavailable")).toContainText(SECOND_MULTISIG);
  await go(page, "/settings");
  await page.getByTestId("s02-network").click();
  await page.getByRole("combobox", { name: "Network" }).selectOption("devnet");
  await page.getByRole("button", { name: "Save connection" }).click();
  await expect(page.getByTestId("s02-network")).toContainText("Devnet");
  await go(page, "/");
  const landing = page.getByTestId("landing");
  await expect(landing).toBeVisible();
  await expect(landing).not.toContainText("Looking for squadrons");
  await expect(landing).not.toContainText("Halyard Treasury");
  await expect(landing).not.toContainText(SECOND_MULTISIG);
  for (const id of ["landing-unavailable", "landing-hero", "landing-open-live"]) await expect(page.getByTestId(id)).toHaveCount(0);
});

test("loading and unavailable discovery leave setup usable", async ({ page }) => {
  await open(page, "/", { scenario: { list: "error" } });
  await expect(page.getByTestId("landing-add")).toBeVisible();
  await expect(page.getByTestId("landing-error")).toBeVisible();
  await expect(page.getByRole("button", { name: "Try again" })).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId("landing-nav")).toHaveCount(0);
  await layout(page);
  await enter(page, "connect", "/connect", "s01");
});

test("a public preview keeps setup visible and proof lists every fixture explorer link", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await open(page, "/", { scenario: { list: "one" } });
  await expect(page.getByTestId("landing-welcome")).toBeVisible();
  await expect(page.getByTestId("landing-hero")).toContainText("Featured squadron");
  const count = createFixtureData().overview.pendingCount;
  await expect(page.getByTestId("landing-proposals")).toHaveText(`${count} pending proposal${count === 1 ? "" : "s"}`);
  await expect(page.getByTestId("landing-hero")).not.toContainText("last 50");
  await expect(page.getByTestId("landing-nav")).toHaveAttribute("aria-label", "$16,587.43");
  await layout(page);
  await enter(page, "proof", "/proof", "proof");
  await expect(page.getByTestId("proof").getByRole("note")).toContainText("Local preview only.");
  await expect(page.getByTestId("proof-rehearsal")).toHaveCount(0);
  const failed = page.getByTestId(/^proof-refused-/);
  await expect(failed).toHaveCount(1);
  await expect(failed).toHaveText("Failed · TimeLockNotReleased");
  await expect(page.getByTestId("proof").getByText("Succeeded", { exact: true })).toHaveCount(11);
  await expect(page.getByTestId("proof-open-demo")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  const links = page.getByTestId(/^proof-explorer-/);
  await expect(links).toHaveCount(12);
  const urls = await links.evaluateAll((items) => items.map((item) => item.getAttribute("href")));
  for (const url of urls) expect(url).toMatch(/^https:\/\/[^/]+\/tx\/[1-9A-HJ-NP-Za-km-z]{80,90}/);
});

test("a public window with no recent decisions keeps older proposals discoverable without signing", async ({ page }) => {
  await open(page, "/", { scenario: { list: "one", recent: true } });
  await expect(page.getByTestId("landing-example")).toBeVisible();
  const hero = page.getByTestId("landing-hero");
  await expect(hero).toContainText("Featured squadron");
  await expect(page.getByTestId("landing-watch-only")).toHaveText("Watch only");
  const proposals = page.getByTestId("landing-proposals");
  await expect(proposals).toHaveAccessibleName("View proposals");
  await expect(proposals).toHaveAccessibleDescription("None pending in the last 50 transactions. Older proposals may still be open.");
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    await expectReadable(hero);
  }
  await enter(page, "proposals", `/s/${FIXTURE_MULTISIG}/proposals`, "s09");
});

test("a saved watch-only treasury qualifies a nonzero window and hides it on a failed refresh", async ({ page }) => {
  const book = addSquadron(emptyBook(), SECOND_MULTISIG);
  await open(page, "/", { scenario: { list: "empty", recent: true }, storage: { [BOOK_KEY]: serializeBook(book) }, clock: true });
  await page.clock.runFor(2_000);
  const hero = page.getByTestId("landing-hero");
  const proposals = page.getByTestId("landing-proposals");
  const description = "1 pending in the last 50 transactions. Older proposals may still be open.";
  await expect(page.getByTestId("landing-watch-only")).toHaveText("Watch only");
  await expect(proposals).toHaveAccessibleDescription(description);
  await expect(proposals).toHaveText("View proposals");
  await expect(proposals).toHaveAttribute("href", `/s/${SECOND_MULTISIG}/proposals`);
  await page.evaluate(() => { window.__scenario!.failReads = true; });
  await page.clock.fastForward(20_000);
  await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
  await page.clock.runFor(10_000);
  const stale = page.getByTestId("landing-stale");
  await expect(stale).toHaveRole("alert");
  await expect(stale).toBeVisible();
  await expect(hero).not.toContainText(/pending|last 50/);
  await expect(proposals).toHaveAccessibleDescription("");
  await page.evaluate(() => { window.__scenario!.failReads = false; });
  await stale.getByRole("button", { name: "Try again" }).click();
  await page.clock.runFor(2_000);
  await expect(stale).toHaveCount(0);
  await expect(proposals).toHaveAccessibleDescription(description);
});

test("a failed refresh labels retained values and can recover without switching squadron", async ({ page }) => {
  await open(page, "/", { clock: true, storage });
  await page.clock.runFor(2_000);
  const amount = page.getByTestId("landing-nav");
  await expect(amount).toHaveAttribute("aria-label", "$16,587.43");
  await page.evaluate(() => void (window.__scenario!.failReads = true));
  await page.clock.fastForward(20_000);
  await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
  await page.clock.runFor(10_000);
  const stale = page.getByTestId("landing-stale");
  await expect(stale).toContainText("Showing the last available values.");
  await expect(page.getByTestId("landing-proposals")).toHaveText("View proposals");
  await expect(amount).toHaveAttribute("aria-label", "$16,587.43");
  await layout(page);
  await page.evaluate(() => void (window.__scenario!.failReads = false));
  await stale.getByRole("button", { name: "Try again" }).click();
  await page.clock.runFor(2_000);
  await expect(stale).toHaveCount(0);
  await expect(amount).toHaveAttribute("aria-label", "$16,587.43");
  await expect(page.getByTestId("landing-proposals")).toHaveText(/pending proposal/);
});

test("a saved address with no available overview never borrows fixture values", async ({ page }) => {
  const unknown = createFixtureData().snapshot.vaults[0]!.address;
  const book = renameSquadron(addSquadron(emptyBook(), unknown), unknown, "R".repeat(40));
  await open(page, "/", { storage: { [BOOK_KEY]: serializeBook(book) } });
  await expect(page.getByTestId("landing-error")).toContainText("Couldn’t load treasury data.");
  await expect(page.getByTestId("landing-proposals")).toHaveCount(0);
  await expect(page.getByTestId("landing-nav")).toHaveCount(0);
  await expect(page.getByTestId("landing-overview")).toHaveAttribute("href", `/s/${unknown}`);
  await layout(page);
  await enter(page, "switch", "/squadrons", "s03");
});
