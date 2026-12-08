/**
 * S13 Health acceptance at 1280 x 800 and 390 x 844 on the offline data set.
 * Numeric targets come from docs/design/screens/cut1/S13-health.md; tolerances as written there.
 *
 * The phone shell on main carries a two-row header (112 px) where the spec's app bar is
 * `layout.appbarHeight` (56 px). Fractions of the window are measured from the header's bottom
 * edge against the spec's fraction minus that 56 px, so they hold on the spec's shell too.
 */
import { expect, test } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";
import { tokens } from "@opensquadron/ui-tokens";

const HARNESS = "/src/features/health/tests/harness.html";
const APP_BAR = tokens.layout.appBar;
const READING_MAX = tokens.layout.readingMax;

type Box = { x: number; y: number; width: number; height: number };
const isDesktop = (page: Page) => (page.viewportSize()?.width ?? 0) >= 900;

async function box(l: Locator): Promise<Box> {
  const b = await l.boundingBox();
  if (!b) throw new Error("element has no box");
  return b;
}

async function open(page: Page, state: string): Promise<void> {
  await page.goto(`${HARNESS}?state=${state}`);
  await expect(page.getByTestId("s13")).toBeVisible();
  if (state !== "loading" && state !== "error") await expect(page.locator(".s13-body")).not.toHaveAttribute("aria-busy", "true");
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
}

async function headerBottom(page: Page): Promise<number> {
  return page.evaluate(() => {
    const h = document.querySelector("header");
    return h ? h.getBoundingClientRect().bottom : 0;
  });
}

/** How many lines of its own font an element's text takes. */
async function lines(l: Locator): Promise<number> {
  return l.evaluate((el) => {
    const cs = getComputedStyle(el);
    const lh = cs.lineHeight === "normal" ? parseFloat(cs.fontSize) * 1.2 : parseFloat(cs.lineHeight);
    return Math.round(el.getBoundingClientRect().height / lh);
  });
}

const noSideScroll = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

test("numeric targets of the all-pass state", async ({ page }) => {
  await open(page, "pass");
  const { height: vh } = page.viewportSize()!;
  const desk = isDesktop(page);

  const summary = page.getByTestId("s13-summary");
  await expect(summary).toContainText("5 of 5 checks pass");
  await expect(page.getByTestId("s13-summary-slot")).toHaveText("Read from chain at slot 381,245,117.");
  const offset = desk ? 0 : (await headerBottom(page)) - APP_BAR;
  expect(((await box(summary)).y - offset) / vh, "summary bar top edge").toBeLessThanOrEqual((desk ? 0.22 : 0.2) + 0.01);

  for (const id of ["h1", "h2", "h3", "h4", "h5"]) {
    const row = page.getByTestId(`s13-check-${id}`);
    await expect(row).toHaveAttribute("data-verdict", "pass");
    expect((await box(row)).height, `${id} row height`).toBeGreaterThanOrEqual(desk ? 56 : 64);
    expect(await lines(page.getByTestId(`s13-check-${id}-evidence`)), `${id} evidence lines`).toBeLessThanOrEqual(desk ? 3 : 4);
    const mark = await box(row.locator(".s13-mark"));
    expect([mark.width, mark.height], `${id} mark size`).toEqual([20, 20]);
    expect(await row.locator(".os-tag").innerText()).toMatch(/pass/i);
  }
  await expect(page.getByTestId("s13-check-h6")).toHaveCount(0);
  await expect(page.getByTestId("s13-check-h7")).toHaveCount(0);

  const col = await box(page.locator(".s13-body"));
  if (desk) expect(col.width, "column width").toBeLessThanOrEqual(READING_MAX + 2);
  else expect(col.width, "column fills the width between gutters").toBeGreaterThan(300);
  expect(await noSideScroll(page)).toBe(true);
});

test("the spec's evidence lines for the all-pass state", async ({ page }) => {
  await open(page, "all");
  const text = async (id: string) => (await page.getByTestId(`s13-check-${id}-evidence`).innerText()).replace(/ /g, " ");
  expect(await text("h1")).toBe("60 s between approval and execute.");
  expect(await text("h2")).toBe("2 of 2 must approve.");
  expect(await text("h3")).toBe("No config authority. Changes need a vote.");
  expect(await text("h4")).toBe("No spending limits.");
  expect(await text("h5")).toBe("None waiting.");
  expect(await text("h6")).toBe("No durable nonce in use.");
  expect(await text("h7")).toBe("Rent returns to Vault 0.");
  await expect(page.getByTestId("s13-summary")).toContainText("7 of 7 checks pass");
});

test("severity shapes: circle for pass, square for look, diamond for stop", async ({ page }) => {
  const shape = (l: Locator) => l.evaluate((el) => ({ radius: getComputedStyle(el).borderTopLeftRadius, clip: getComputedStyle(el).clipPath }));
  await open(page, "warn");
  const look = await shape(page.getByTestId("s13-check-h1").locator(".s13-mark"));
  expect(look.clip).toBe("none");
  expect(look.radius).not.toBe("50%");
  expect(parseFloat(look.radius)).toBeLessThan(10);
  const pass = await shape(page.getByTestId("s13-check-h2").locator(".s13-mark"));
  expect(pass.radius).toBe("50%");
  await open(page, "danger");
  const stop = await shape(page.getByTestId("s13-check-h2").locator(".s13-mark"));
  expect(stop.clip).toContain("polygon");
  await expect(page.getByTestId("s13-check-h2").locator(".os-tag")).toContainText(/stop/i);
});

test("one check needs a look: a zero time lock", async ({ page }) => {
  await open(page, "warn");
  await expect(page.getByTestId("s13-summary")).toContainText("1 check needs a look");
  await expect(page.getByTestId("s13-summary")).toHaveAttribute("data-tone", "review");
  await expect(page.getByTestId("s13-check-h1")).toHaveAttribute("data-verdict", "review");
  await expect(page.getByTestId("s13-check-h1-evidence")).toHaveText("No wait between approval and execute.");
  await expect(page.getByTestId("s13-check-h1").locator(".os-tag")).toContainText(/look/i);
  await expect(page.getByTestId("s13-lingering")).toHaveCount(0);
});

test("one check fails: threshold 1 of 3", async ({ page }) => {
  await open(page, "danger");
  await expect(page.getByTestId("s13-summary")).toContainText("1 check fails");
  await expect(page.getByTestId("s13-summary")).toHaveAttribute("data-tone", "stop");
  await expect(page.getByTestId("s13-check-h2-evidence")).toHaveText("1 of 3 lets one key move funds alone.");
});

test("lingering approved proposals are listed with Cancel for a connected voter", async ({ page }) => {
  await open(page, "lingering");
  await expect(page.getByTestId("s13-check-h5-evidence")).toHaveText("2 approved proposals can still be executed.");
  const list = page.getByTestId("s13-lingering");
  await expect(list).toBeVisible();
  await expect(list.locator("[data-testid^='s13-lingering-'][data-state]")).toHaveCount(2);
  for (const i of ["5", "6"]) {
    const cancel = page.getByTestId(`s13-lingering-${i}-cancel`);
    await expect(cancel).toHaveText("Cancel");
    await expect(cancel).toHaveAccessibleName(`Cancel proposal ${i}`);
  }
  await page.getByTestId("s13-lingering-5-cancel").click();
  await expect(page).toHaveURL(/\/proposals\/5\/sign\/cancel$/);
});

test("an approved proposal past the stale index is flagged and still listed", async ({ page }) => {
  await open(page, "stale-approved");
  await expect(page.getByTestId("s13-summary")).toContainText("1 check fails");
  await expect(page.getByTestId("s13-lingering-4")).toHaveAttribute("data-state", "flagged");
  await expect(page.getByTestId("s13-lingering-4")).toContainText("Stale");
});

test("watch-only and non-voting keys see the list and no Cancel", async ({ page }) => {
  for (const state of ["watch", "nonmember"]) {
    await open(page, state);
    await expect(page.getByTestId("s13-lingering")).toBeVisible();
    await expect(page.locator("[data-testid^='s13-lingering-'][data-state]")).toHaveCount(2);
    await expect(page.locator("[data-testid$='-cancel']")).toHaveCount(0);
  }
});

test("a check that did not run is never shown as passed", async ({ page }) => {
  await open(page, "empty");
  await expect(page.getByTestId("s13-summary")).toContainText("5 checks need a look");
  await expect(page.getByTestId("s13-summary")).not.toContainText("pass");
  for (const id of ["h1", "h2", "h3", "h4", "h5"]) {
    await expect(page.getByTestId(`s13-check-${id}`)).toHaveAttribute("data-ran", "false");
    await expect(page.getByTestId(`s13-check-${id}-evidence`)).toHaveText("This check did not run.");
  }
});

test("loading draws the final layout; the summary and the list start where the data puts them", async ({ page }) => {
  await open(page, "loading");
  await expect(page.locator(".s13-body")).toHaveAttribute("aria-busy", "true");
  await expect(page.locator(".s13-check")).toHaveCount(5);
  const before = { summary: await box(page.getByTestId("s13-summary")), list: await box(page.locator(".s13-checks")), row: await box(page.getByTestId("s13-check-h1")) };
  await page.evaluate(() => window.__s12.release());
  await expect(page.locator(".s13-body")).not.toHaveAttribute("aria-busy", "true");
  const after = { summary: await box(page.getByTestId("s13-summary")), list: await box(page.locator(".s13-checks")), row: await box(page.getByTestId("s13-check-h1")) };
  expect(Math.abs(after.summary.y - before.summary.y), "summary top").toBeLessThanOrEqual(1);
  expect(Math.abs(after.summary.height - before.summary.height), "summary height").toBeLessThanOrEqual(1);
  expect(Math.abs(after.list.y - before.list.y), "list top").toBeLessThanOrEqual(1);
  expect(Math.abs(after.row.height - before.row.height), "first row height").toBeLessThanOrEqual(1);
});

test("error says what happened next to it and Try again recovers", async ({ page }) => {
  await open(page, "error");
  await expect(page.getByTestId("s13-error")).toContainText("Could not read the squadron from either endpoint.");
  await expect(page.getByTestId("s13-summary")).toHaveCount(0);
  await page.evaluate(() => window.__s12.recover());
  await page.getByTestId("s13-error-retry").click();
  await expect(page.getByTestId("s13-summary")).toContainText("5 of 5 checks pass");
  await expect(page.getByTestId("s13-error")).toHaveCount(0);
});

test("stale: a failed refresh keeps the checks and says which time they are from", async ({ page }) => {
  await open(page, "danger");
  await page.evaluate(() => window.__s12.failNow());
  await expect(page.getByTestId("s13-error")).toContainText(/Showing values from \d{2}:\d{2}\./);
  await expect(page.getByTestId("s13-summary")).toContainText("1 check fails");
  await expect(page.getByTestId("s13-check-h2")).toBeVisible();
});

test("320 px: nothing scrolls sideways and evidence stays within four lines", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  await open(page, "lingering");
  expect(await noSideScroll(page)).toBe(true);
  for (const id of ["h1", "h2", "h3", "h4", "h5"]) expect(await lines(page.getByTestId(`s13-check-${id}-evidence`))).toBeLessThanOrEqual(4);
});

test("the words on the page are the spec's, with no separator dots", async ({ page }) => {
  await open(page, "all");
  const text = (await page.getByTestId("s13").textContent()) ?? "";
  expect(text).not.toMatch(/[·•|]/);
  for (const w of ["Health", "Time lock", "Threshold", "Controlled multisig", "Spending limits", "Approved, not executed", "Durable nonce", "Rent collector", "Pass"]) expect(text).toContain(w);
});
