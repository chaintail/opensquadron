/** S03 Squadrons at 1280 and 390 px, on the fixture data of a development build. */
import { expect, test } from "@playwright/test";
import type { Page, TestInfo } from "@playwright/test";
import { tokens } from "@opensquadron/ui-tokens";
import { FIXTURE_MULTISIG } from "../../../data/fixture/index.ts";
import { connectWallet, fraction, lines, open, shot, smallTargets } from "../../connect/e2e/harness/open.ts";
import { SECOND_MULTISIG } from "../../connect/e2e/harness/scenarios.ts";
import { WALLET_KEY } from "../../connect/e2e/harness/wallet.ts";
import { BOOK_KEY as BOOK } from "../book.ts";

const phone = (info: TestInfo) => info.project.name === "phone";
const frame = (info: TestInfo) => (phone(info) ? "390" : "1280");
const book = (b: object) => JSON.stringify({ version: 1, seeded: true, archived: [], names: {}, current: null, ...b });
const row = (page: Page, key: string) => page.getByTestId(`s03-row-${key}`);

test.describe("S03 squadrons", () => {
  test("two squadrons: rows, facts, badge and health shapes meet the numeric targets", async ({ page }, info) => {
    await open(page, "/squadrons");
    await expect(row(page, FIXTURE_MULTISIG)).toBeVisible();
    await expect(page.getByRole("heading", { name: "Squadrons" })).toBeVisible();

    // First row top edge, as a fraction of the window height.
    expect(await fraction(page, `s03-row-${FIXTURE_MULTISIG}`)).toBeLessThanOrEqual(phone(info) ? 0.22 : 0.24);
    // Rows are at least 64 px high; the initials tile is 34 px.
    for (const key of [FIXTURE_MULTISIG, SECOND_MULTISIG]) {
      const box = await row(page, key).boundingBox();
      expect(box!.height).toBeGreaterThanOrEqual(64);
      const tile = await row(page, key).locator(".ob-tile").boundingBox();
      expect(Math.round(tile!.width)).toBe(34);
      expect(Math.round(tile!.height)).toBe(34);
    }
    // The list column is no wider than layout.readingMax (560 px) on desktop and fills the phone inside layout.gutterPhone (20 px).
    const list = await page.getByTestId("s03-list").boundingBox();
    if (phone(info)) expect(Math.round(list!.width)).toBe(tokens.layout.phoneWidth - tokens.layout.gutterPhone * 2);
    else expect(list!.width).toBeLessThanOrEqual(tokens.layout.readingMax);
    // Facts take one line without clipping; no separator dots between items.
    const facts = row(page, SECOND_MULTISIG).locator(".ob-row__facts");
    expect(await facts.evaluate((el) => Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight)))).toBe(1);
    expect(await facts.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await expect(facts).toHaveText("2 approvals$4,210.55");
    await expect(row(page, SECOND_MULTISIG)).toContainText("4Nd1…C6dQ");
    expect(await facts.innerText()).not.toMatch(/[·•|]/);
    expect(await page.getByTestId(`s03-row-${SECOND_MULTISIG}-name`).evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    // Pending badge: at least 18 px wide, in the "you" colour; names are not cut.
    const badge = page.getByTestId(`s03-row-${SECOND_MULTISIG}-pending`);
    await expect(badge).toHaveText("1 pending");
    expect((await badge.boundingBox())!.width).toBeGreaterThanOrEqual(18);
    await expect(page.getByTestId(`s03-row-${FIXTURE_MULTISIG}-pending`)).toHaveCount(0);
    await expect(page.getByTestId(`s03-row-${FIXTURE_MULTISIG}-name`)).toHaveText("Halyard Treasury");
    // Health shapes: circle (ok), square (warn); 8 px.
    const ok = page.getByTestId(`s03-row-${FIXTURE_MULTISIG}-health`);
    const warn = page.getByTestId(`s03-row-${SECOND_MULTISIG}-health`);
    expect((await ok.boundingBox())!.width).toBe(8);
    expect(await ok.evaluate((el) => getComputedStyle(el).borderRadius)).toBe("50%");
    expect(await warn.evaluate((el) => parseFloat(getComputedStyle(el).borderTopLeftRadius))).toBeLessThan(4);
    await expect(ok).toHaveAttribute("aria-label", "Healthy");
    await expect(warn).toHaveAttribute("aria-label", "Look twice");
    // Nothing scrolls sideways.
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    // The current squadron is the one opened last.
    await expect(page.getByTestId(`s03-row-${FIXTURE_MULTISIG}-current`)).toHaveCount(0);
    await shot(page, `S03-${frame(info)}-day-default`);
  });

  test("hit areas are at least 44 px on a phone", async ({ page }, info) => {
    test.skip(!phone(info));
    await open(page, "/squadrons");
    await expect(row(page, FIXTURE_MULTISIG)).toBeVisible();
    expect(await smallTargets(page)).toEqual([]);
  });

  test("a squadron opens its overview and becomes the current one", async ({ page }) => {
    await open(page, "/squadrons");
    await row(page, SECOND_MULTISIG).getByRole("link").click();
    await expect(page).toHaveURL(new RegExp(`/s/${SECOND_MULTISIG}$`));
    await page.goBack();
    await expect(page.getByTestId(`s03-row-${SECOND_MULTISIG}-current`)).toHaveText("Current");
  });

  test("first use: empty state with one action", async ({ page }, info) => {
    await open(page, "/squadrons", { scenario: { list: "empty" } });
    const empty = page.getByTestId("s03-empty");
    await expect(empty).toContainText("No squadrons yet");
    await expect(empty).toContainText("without signing");
    await expect(page.getByTestId("s03-empty-create")).toHaveAttribute("href", "/create");
    await expect(page.getByTestId("s03-empty-connect")).toHaveAttribute("href", "/connect");
    await expect(page.locator("main .os-btn--primary")).toHaveCount(1);
    await expect(page.getByTestId("s03-add")).toHaveCount(1);
    await shot(page, `S03-${frame(info)}-day-empty`);
    await page.getByTestId("s03-add").click();
    await expect(page.getByTestId("s03-add-sheet")).toBeVisible();
  });

  test("loading: a skeleton in the final row height", async ({ page }, info) => {
    await open(page, "/squadrons", { scenario: { list: "never" } });
    const skeleton = page.getByTestId("s03-loading");
    await expect(skeleton).toBeVisible();
    await expect(skeleton).toHaveAccessibleName("Squadrons");
    await expect(skeleton.getByRole("listitem")).toHaveCount(0);
    await expect(page.getByRole("status").filter({ hasText: "Looking for squadrons" })).toHaveCount(1);
    const rows = skeleton.locator(".ob-row");
    await expect(rows).toHaveCount(2);
    expect((await rows.first().boundingBox())!.height).toBeGreaterThanOrEqual(64);
    await shot(page, `S03-${frame(info)}-day-loading`);
  });

  test("error: says what happened next to it, with Try again", async ({ page }, info) => {
    await open(page, "/squadrons", { scenario: { list: "error" } });
    const error = page.getByTestId("s03-error");
    await expect(error).toBeVisible({ timeout: 15_000 });
    await expect(error).toContainText("Squadrons did not load.");
    await expect(error.getByRole("button", { name: "Try again" })).toBeVisible();
    await shot(page, `S03-${frame(info)}-day-error`);
  });

  test("stale: the last read stays and a refresh that failed is said", async ({ page }, info) => {
    await open(page, "/squadrons", { clock: true });
    await page.clock.runFor(2_000);
    await expect(row(page, FIXTURE_MULTISIG)).toBeVisible();
    await page.evaluate(() => void (window.__scenario!.failReads = true));
    await page.clock.fastForward(20_000);
    await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
    await page.clock.runFor(10_000);
    await expect(page.getByTestId("s03-stale")).toContainText("Squadrons did not refresh.");
    await expect(page.getByTestId("s03-stale").getByText("Stale")).toBeVisible();
    await expect(row(page, FIXTURE_MULTISIG)).toBeVisible();
    await shot(page, `S03-${frame(info)}-day-stale`);
    await page.evaluate(() => void (window.__scenario!.failReads = false));
    await page.getByTestId("s03-stale").getByRole("button", { name: "Try again" }).click();
    await page.clock.runFor(2_000);
    await expect(page.getByTestId("s03-stale")).toHaveCount(0);
  });

  test("add sheet: four ways in, scan only where the browser can, find needs a key", async ({ page }, info) => {
    await open(page, "/squadrons");
    await page.getByTestId("s03-add").click();
    const sheet = page.getByTestId("s03-add-sheet");
    await expect(sheet).toBeVisible();
    await expect(page.getByTestId("s03-add-paste")).toContainText("Paste address");
    await expect(page.getByTestId("s03-add-link")).toContainText("Paste link");
    await expect(page.getByTestId("s03-add-scan")).toHaveCount(0);
    await expect(page.getByTestId("s03-add-discover")).toHaveAttribute("href", "/connect");
    await expect(page.getByTestId("s03-add-discover")).toContainText("Connect or watch");
    await expect(page.getByTestId("s03-create")).toHaveText("Create a new squadron");
    await expect(page.getByTestId("s03-create")).toHaveAttribute("href", "/create");
    await page.waitForTimeout(450);
    await shot(page, `S03-${frame(info)}-day-add`);
    if (phone(info)) expect(await smallTargets(page, '[data-testid="s03-add-sheet"]')).toEqual([]);
    await page.getByTestId("s03-add-discover").press("Enter");
    await expect(page.getByTestId("s01-watch")).toBeVisible();
  });

  test("paste an address: a preview read from both endpoints, then Add", async ({ page }, info) => {
    await open(page, "/squadrons", { scenario: { list: "one" } });
    await page.getByTestId("s03-add").click();
    await page.getByTestId("s03-add-paste").click();
    await page.getByTestId("s03-input").fill(SECOND_MULTISIG);
    const preview = page.getByTestId("s03-preview");
    await expect(preview).toBeVisible();
    await expect(preview).toContainText("Multisig address");
    await expect(preview).toContainText("2 of 3 votes required");
    await expect(preview).toContainText("3 members");
    await expect(preview).toContainText("1 vault");
    await expect(preview).toContainText("Read from 2 endpoints");
    await page.waitForTimeout(450);
    await shot(page, `S03-${frame(info)}-day-preview`);
    await page.getByTestId("s03-preview-add").click();
    await expect(page.getByTestId("s03-add-sheet")).toBeHidden();
    await expect(row(page, SECOND_MULTISIG)).toBeVisible();
    await expect(page.getByTestId(`s03-row-${SECOND_MULTISIG}-pending`)).toHaveText("1 pending");
    // It stays after a reload.
    await page.reload();
    await page.locator("main").waitFor();
    await expect(row(page, SECOND_MULTISIG)).toBeVisible();
  });

  test("a squadron already saved says so instead of offering Add", async ({ page }) => {
    await open(page, "/squadrons", { storage: { [BOOK]: book({ added: [FIXTURE_MULTISIG] }) } });
    await page.getByTestId("s03-add").click();
    await page.getByTestId("s03-add-paste").click();
    await page.getByTestId("s03-input").fill(FIXTURE_MULTISIG);
    await expect(page.getByTestId("s03-preview-listed")).toHaveText("Already added");
    await expect(page.getByTestId("s03-preview-add")).toHaveCount(0);
  });

  test("paste a link: the https form and the app form both work", async ({ page }) => {
    await open(page, "/squadrons", { scenario: { list: "one" } });
    await page.getByTestId("s03-add").click();
    await page.getByTestId("s03-add-link").click();
    await page.getByTestId("s03-input").fill(`https://opensquadron.example/s/${SECOND_MULTISIG}/p/4`);
    await expect(page.getByTestId("s03-preview")).toContainText("2 of 3");
    await page.getByTestId("s03-input").fill(`opensquadron://s/${SECOND_MULTISIG}`);
    await expect(page.getByTestId("s03-preview")).toContainText("2 of 3");
  });

  test("invalid input: not an address, and an address that is not a multisig", async ({ page }, info) => {
    await open(page, "/squadrons");
    await page.getByTestId("s03-add").click();
    await page.getByTestId("s03-add-paste").click();
    await page.getByTestId("s03-input").fill("hello");
    await expect(page.getByTestId("s03-invalid")).toHaveText("Enter a Solana address or an OpenSquadron link.");
    await expect(page.getByTestId("s03-input")).toHaveAttribute("aria-invalid", "true");
    await expect(page.getByTestId("s03-preview-add")).toHaveCount(0);
    await shot(page, `S03-${frame(info)}-day-invalid`);
    await page.getByTestId("s03-input").fill("11111111111111111111111111111111");
    await expect(page.getByTestId("s03-preview-loading")).toBeVisible();
    await expect(page.getByTestId("s03-invalid")).toHaveText("That is not a Squads multisig.", { timeout: 15_000 });
    await expect(page.getByTestId("s03-preview-add")).toHaveCount(0);
  });

  test("find with my key: found squadrons, one already added", async ({ page }, info) => {
    await open(page, "/squadrons", {
      wallets: ["Phantom"],
      storage: { [BOOK]: book({ added: [FIXTURE_MULTISIG] }) },
    });
    await connectWallet(page);
    await page.evaluate(() => {
      history.pushState(null, "", "/squadrons");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await expect(row(page, SECOND_MULTISIG)).toHaveCount(0);
    await page.getByTestId("s03-add").click();
    await expect(page.getByTestId("s03-add-discover")).toBeEnabled();
    await page.getByTestId("s03-add-discover").click();
    await expect(page.getByTestId(`s03-discover-${FIXTURE_MULTISIG}`)).toContainText("Already added");
    await expect(page.getByTestId(`s03-discover-${SECOND_MULTISIG}-add`)).toBeVisible();
    await page.waitForTimeout(450);
    await shot(page, `S03-${frame(info)}-day-discover`);
    await page.getByTestId(`s03-discover-${SECOND_MULTISIG}-add`).click();
    await expect(row(page, SECOND_MULTISIG)).toBeVisible();
  });

  test("an address discovered by wallet is saved only when chosen", async ({ page }) => {
    await open(page, "/squadrons", { storage: { "opensquadron.watch.v1": WALLET_KEY } });
    await expect(row(page, SECOND_MULTISIG)).toBeVisible();
    expect(await page.evaluate((key) => localStorage.getItem(key), BOOK)).toBeNull();
    await page.getByTestId("s03-add").click();
    await page.getByTestId("s03-add-discover").click();
    await page.getByTestId(`s03-discover-${SECOND_MULTISIG}-add`).click();
    expect(JSON.parse(await page.evaluate((key) => localStorage.getItem(key)!, BOOK)).added).toEqual([SECOND_MULTISIG]);
  });

  test("a blocked storage write keeps an address for this session and warns the user", async ({ page }) => {
    await page.addInitScript((key) => {
      const write = Storage.prototype.setItem;
      Storage.prototype.setItem = function (k, value) {
        if (k === key) throw new DOMException("Full", "QuotaExceededError");
        write.call(this, k, value);
      };
    }, BOOK);
    await open(page, "/squadrons", { scenario: { list: "empty" } });
    await page.getByTestId("s03-add").click();
    await page.getByTestId("s03-add-paste").click();
    await page.getByTestId("s03-input").fill(SECOND_MULTISIG);
    await page.getByTestId("s03-preview-add").click();
    await expect(row(page, SECOND_MULTISIG)).toBeVisible();
    await expect(page.getByTestId("s03")).toContainText("Changes last until you reload");
  });

  test("a watched address can find squadrons too (watch only)", async ({ page }) => {
    await open(page, "/squadrons", { storage: { "opensquadron.watch.v1": WALLET_KEY } });
    await page.getByTestId("s03-add").click();
    await expect(page.getByTestId("s03-add-discover")).toBeEnabled();
  });

  test("scan: a full-screen view that reads a link", async ({ page }, info) => {
    await open(page, "/squadrons", { scenario: { list: "one" }, camera: true });
    await page.getByTestId("s03-add").click();
    await page.getByTestId("s03-add-scan").click();
    const view = page.getByTestId("scan-view");
    await expect(view).toBeVisible();
    const box = await view.boundingBox();
    const size = page.viewportSize()!;
    expect(Math.round(box!.width)).toBe(size.width);
    expect(Math.round(box!.height)).toBe(size.height);
    await page.waitForTimeout(450);
    await shot(page, `S03-${frame(info)}-day-scanning`);
    await page.evaluate((link) => void ((window as unknown as { __qr: string }).__qr = link), `https://opensquadron.example/s/${SECOND_MULTISIG}`);
    await expect(page.getByTestId("s03-preview")).toContainText("2 of 3");
    await expect(view).toHaveCount(0);
  });

  test("overflow menu: rename, archive, restore, copy and show QR", async ({ page, context }, info) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await open(page, "/squadrons");
    // Rename
    await page.getByTestId(`s03-row-${SECOND_MULTISIG}-more`).click();
    await expect(page.getByTestId("s03-menu")).toBeVisible();
    for (const word of ["Rename", "Archive", "Copy address", "Show QR"]) await expect(page.getByTestId("s03-menu").getByRole("button", { name: word })).toBeVisible();
    await page.getByTestId("s03-menu-rename").click();
    await page.getByTestId("s03-rename-input").fill("Night Watch");
    await page.getByTestId("s03-rename-save").click();
    await expect(page.getByTestId(`s03-row-${SECOND_MULTISIG}-name`)).toHaveText("Night Watch");
    // Copy
    await page.getByTestId(`s03-row-${SECOND_MULTISIG}-more`).click();
    await page.getByTestId("s03-menu-copy").click();
    await expect(page.getByTestId("s03-menu-copy")).toHaveText("Copied");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(SECOND_MULTISIG);
    await expect(page.getByTestId("s03-menu")).toBeHidden();
    // QR
    await page.getByTestId(`s03-row-${SECOND_MULTISIG}-more`).click();
    await page.getByTestId("s03-menu-qr").click();
    await expect(page.getByTestId("s03-qr")).toBeVisible();
    await expect(page.getByTestId("s03-qr-sheet")).toContainText("Scan this with your phone to open the squadron there.");
    await page.waitForTimeout(450);
    await shot(page, `S03-${frame(info)}-day-qr`);
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("s03-qr-sheet")).toBeHidden();
    // Archive and restore
    await page.getByTestId(`s03-row-${SECOND_MULTISIG}-more`).click();
    await page.getByTestId("s03-menu-archive").click();
    await expect(row(page, SECOND_MULTISIG)).toHaveCount(0);
    await expect(page.getByTestId("s03-archived-toggle")).toHaveAttribute("aria-expanded", "false");
    await page.getByTestId("s03-archived-toggle").click();
    await expect(row(page, SECOND_MULTISIG)).toBeVisible();
    await shot(page, `S03-${frame(info)}-day-archived`);
    await page.getByTestId(`s03-row-${SECOND_MULTISIG}-more`).click();
    await page.getByTestId("s03-menu-restore").click();
    await expect(page.getByTestId("s03-archived")).toHaveCount(0);
    await expect(row(page, SECOND_MULTISIG)).toBeVisible();
  });

  test("320 px: nothing clips or scrolls sideways", async ({ page }, info) => {
    test.skip(!phone(info));
    await page.setViewportSize({ width: 320, height: 640 });
    await open(page, "/squadrons");
    await expect(row(page, SECOND_MULTISIG)).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    const facts = row(page, SECOND_MULTISIG).locator(".ob-row__facts");
    expect(await facts.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect(await lines(page, `[data-testid="s03-row-${SECOND_MULTISIG}-name"]`)).toBe(1);
    await shot(page, "S03-320-day-default");
  });
});


for (const list of ["never", "error", "limited"] as const) {
  test(`manual import stays available when discovery is ${list}`, async ({ page }) => {
    await open(page, "/squadrons", { scenario: { list } });
    if (list === "limited") await expect(page.getByTestId("s03-error")).toContainText(/The server is busy\. Retrying (in [1-3] seconds?|now)\./);
    if (list === "error") await expect(page.getByTestId("s03-error")).toContainText("still add", { timeout: 10_000 });
    await page.getByTestId("s03-add").focus();
    await page.keyboard.press("Enter");
    await page.getByTestId("s03-add-link").click();
    await page.getByTestId("s03-input").fill(`https://example.test/s/${FIXTURE_MULTISIG}`);
    await expect(page.getByTestId("s03-preview")).toContainText(FIXTURE_MULTISIG);
    await page.getByTestId("s03-preview-add").click();
    await expect(row(page, FIXTURE_MULTISIG).getByRole("link")).toHaveAttribute("href", `/s/${FIXTURE_MULTISIG}`);
  });
}

test("an unavailable preview can recover without invalidating the address", async ({ page }) => {
  await open(page, "/squadrons", { scenario: { list: "empty" } });
  await page.getByTestId("s03-add").click();
  await page.getByTestId("s03-add-paste").click();
  await page.evaluate(() => void (window.__scenario!.failReads = true));
  await page.getByTestId("s03-input").fill(FIXTURE_MULTISIG);
  const error = page.getByTestId("s03-preview-error");
  await expect(error).toBeVisible({timeout: 10_000});
  await expect(error.getByRole("link")).toHaveAttribute("href", "/settings");
  await expect(page.getByTestId("s03-invalid")).toHaveCount(0);
  await expect(page.getByTestId("s03-preview-add")).toHaveCount(0);
  await page.evaluate(() => void (window.__scenario!.failReads = false));
  await error.getByRole("button").click();
  await expect(page.getByTestId("s03-preview-add")).toBeEnabled();
  await page.getByTestId("s03-back").click();
  await expect(page.getByTestId("s03-add-link")).toBeVisible();
});

test("a saved address stays accessible when RPC setup is incomplete", async ({ page }) => {
  await open(page, "/squadrons", {
    scenario: { list: "missing" },
    storage: { [BOOK]: book({ added: [SECOND_MULTISIG] }) },
  });
  const saved = row(page, SECOND_MULTISIG);
  await expect(saved.getByRole("link")).toHaveAttribute("href", `/s/${SECOND_MULTISIG}`);
  const error = page.getByTestId("s03-error");
  await expect(error).toContainText("Add a second RPC provider", { timeout: 10_000 });
  await expect(saved).toContainText("Overview unavailable");
  await error.getByRole("link", { name: "Check endpoints" }).click();
  await expect(page.getByTestId("s02-rpc-setup")).toBeVisible();
});
