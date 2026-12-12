/**
 * S13 Health acceptance at 1280 x 800 and 390 x 844 on the offline data set.
 * Numeric targets come from docs/design/screens/cut1/S13-health.md; tolerances as written there.
 *
 * The phone shell on main carries a two-row header (112 px) where the spec's app bar is
 * `layout.appbarHeight` (56 px). Fractions of the window are measured from the header's bottom
 * edge against the spec's fraction minus that 56 px, so they hold on the spec's shell too.
 */
import { openFixture } from "../../members/tests/openFixture.ts";
import { expect, test } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";
import { tokens } from "@opensquadron/ui-tokens";

const HARNESS = "/src/features/health/tests/harness.html";
const APP_BAR = tokens.layout.appBar;
const READING_MAX = tokens.layout.readingMax * 1.4;

type Box = { x: number; y: number; width: number; height: number };
const isDesktop = (page: Page) => (page.viewportSize()?.width ?? 0) >= 900;

async function box(l: Locator): Promise<Box> {
  const b = await l.boundingBox();
  if (!b) throw new Error("element has no box");
  return b;
}

async function open(page: Page, state: string): Promise<void> {
  await openFixture(page, `${HARNESS}?state=${state}`, "s13");
  if (!["loading", "error", "mismatch"].includes(state)) await expect(page.locator(".s13-body")).not.toHaveAttribute("aria-busy", "true");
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
  await expect(summary).toContainText("7 of 7 checks pass");
  await expect(page.getByTestId("s13-summary-slot")).toHaveText("Read from chain at slot 381,245,117.");
  const offset = desk ? 0 : (await headerBottom(page)) - APP_BAR;
  expect(((await box(summary)).y - offset) / vh, "summary bar top edge").toBeLessThanOrEqual((desk ? 0.22 : 0.2) + 0.01);

  for (const id of ["h1", "h2", "h3", "h4", "h5", "h6", "h7"]) {
    const row = page.getByTestId(`s13-check-${id}`);
    await expect(row).toHaveAttribute("data-verdict", "pass");
    expect((await box(row)).height, `${id} row height`).toBeGreaterThanOrEqual(desk ? 56 : 64);
    expect(await lines(page.getByTestId(`s13-check-${id}-evidence`)), `${id} evidence lines`).toBeLessThanOrEqual(desk ? 3 : 4);
    const mark = await box(row.locator(".s13-mark"));
    expect([mark.width, mark.height], `${id} mark size`).toEqual([20, 20]);
    expect(await row.locator(".os-tag").innerText()).toMatch(/pass/i);
  }
  const col = await box(page.locator(".s13-body"));
  if (desk) expect(col.width, "column width").toBeLessThanOrEqual(READING_MAX + 2);
  else expect(col.width, "column fills the width between gutters").toBeGreaterThan(300);
  expect(await noSideScroll(page)).toBe(true);
});

test("the spec's evidence lines for the all-pass state", async ({ page }) => {
  await open(page, "all");
  const text = async (id: string) => (await page.getByTestId(`s13-check-${id}-evidence`).innerText()).replace(/ /g, " ");
  expect(await text("h1")).toBe("60 s between approval and execution.");
  expect(await text("h2")).toBe("2 of 2 must approve.");
  expect(await text("h3")).toBe("No config authority. Changes need a vote.");
  expect(await text("h4")).toBe("No spending limits.");
  expect(await text("h5")).toBe("No overdue or stale approvals can execute.");
  expect(await text("h6")).toBe("No durable nonce use found.");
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
  await expect(page.getByTestId("s13-summary")).toContainText("1 check needs review");
  await expect(page.getByTestId("s13-summary")).toHaveAttribute("data-tone", "review");
  await expect(page.getByTestId("s13-check-h1")).toHaveAttribute("data-verdict", "review");
  await expect(page.getByTestId("s13-check-h1-evidence")).toHaveText("Approved proposals can execute immediately.");
  await expect(page.getByTestId("s13-check-h1").locator(".os-tag")).toContainText(/review/i);
  await expect(page.getByTestId("s13-lingering")).toHaveCount(0);
});

test("one check fails: threshold 1 of 3", async ({ page }) => {
  await open(page, "danger");
  await expect(page.getByTestId("s13-summary")).toContainText("1 check fails");
  await expect(page.getByTestId("s13-summary")).toHaveAttribute("data-tone", "stop");
  await expect(page.getByTestId("s13-check-h2-evidence")).toHaveText("1 of 3 allows one key to approve and execute.");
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
  await expect(page.getByTestId("s13-summary")).toContainText("7 checks incomplete");
  await expect(page.getByTestId("s13-summary")).not.toContainText("pass");
  for (const id of ["h1", "h2", "h3", "h4", "h5", "h6", "h7"]) {
    await expect(page.getByTestId(`s13-check-${id}`)).toHaveAttribute("data-ran", "false");
    await expect(page.getByTestId(`s13-check-${id}-evidence`)).toHaveText("This check did not run.");
  }
});

test("a loading view never fabricates positive checks or offers actions", async ({ page }) => {
  await open(page, "loading");
  const body = page.locator(".s13-body");
  await expect(body).toHaveAttribute("aria-busy", "true");
  await expect(body.locator("[data-verdict]")).toHaveCount(0);
  await expect(body.getByRole("button")).toHaveCount(0);
  const before = await box(body);
  await page.evaluate(() => window.__s12.release());
  await expect(page.getByTestId("s13-summary")).toBeVisible();
  expect(Math.abs((await box(body)).y - before.y)).toBeLessThanOrEqual(1);
});

test("error says what happened next to it and Try again recovers", async ({ page }) => {
  await open(page, "error");
  await expect(page.getByTestId("s13-error")).toContainText("Could not refresh health checks.");
  await expect(page.getByTestId("s13-summary")).toHaveCount(0);
  await page.evaluate(() => window.__s12.recover());
  await page.getByTestId("s13-error-retry").click();
  await expect(page.getByTestId("s13-summary")).toContainText("7 of 7 checks pass");
  await expect(page.getByTestId("s13-error")).toHaveCount(0);
});

test("stale: a failed refresh keeps the checks and says which time they are from", async ({ page }) => {
  await open(page, "danger");
  await page.evaluate(() => window.__s12.failNow());
  await expect(page.getByTestId("s13-error")).toContainText(/Showing values from \d{2}:\d{2}\./);
  await expect(page.getByTestId("s13-summary")).toContainText("Saved checks");
  await expect(page.getByTestId("s13-check-h2")).toHaveAttribute("data-verdict", "stop");
  await expect(page.locator('[data-verdict="pass"]')).toHaveCount(0);
});

test("320 px: nothing scrolls sideways and evidence stays within four lines", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  await open(page, "lingering");
  expect(await noSideScroll(page)).toBe(true);
  for (const id of ["h1", "h2", "h3", "h4", "h5", "h6", "h7"]) expect(await lines(page.getByTestId(`s13-check-${id}-evidence`))).toBeLessThanOrEqual(4);
});

test("the words on the page are the spec's, with no separator dots", async ({ page }) => {
  await open(page, "all");
  const text = (await page.getByTestId("s13").textContent()) ?? "";
  expect(text).not.toMatch(/[·•|]/);
  for (const w of ["Time lock", "Threshold", "Controlled multisig", "Spending limits", "Approved, not executed", "Durable nonce", "Rent collector", "Pass"]) expect(text).toContain(w);
});

test("one failed account read cannot leave a passing summary or a stale Cancel link", async ({ page }) => {
  await open(page, "partial-error");
  await expect(page.getByTestId("s13-error")).toBeVisible();
  await expect(page.getByTestId("s13-summary")).toHaveText(/Checks incomplete/);
  await expect(page.locator('[data-verdict="pass"]')).toHaveCount(0);
  await expect(page.locator('[data-testid$="-cancel"]')).toHaveCount(0);
  await page.evaluate(() => window.__s12.recover());
  await page.getByTestId("s13-error-retry").click();
  await expect(page.getByTestId("s13-lingering-5-cancel")).toBeVisible();
});

test("server rate limits keep their countdown and block early retry", async ({ page }) => {
  await open(page, "rate");
  await expect(page.getByTestId("s13-error")).toContainText("The server is busy.");
  await expect(page.getByTestId("s13-error-retry")).toBeDisabled();
  await expect(page.getByTestId("s13-summary")).toContainText("Checks incomplete");
  await expect(page.locator('[data-verdict="pass"]')).toHaveCount(0);
});

test("old evidence, a missing check, or inconsistent account reads cannot report all clear", async ({ page }) => {
  await open(page, "old");
  await expect(page.getByTestId("s13-summary")).toContainText("Saved checks");
  await expect(page.locator('[data-verdict="pass"]')).toHaveCount(0);
  await open(page, "partial");
  await expect(page.getByTestId("s13-summary")).toContainText("2 checks incomplete");
  for (const id of ["h6", "h7"]) await expect(page.getByTestId(`s13-check-${id}`)).toHaveAttribute("data-ran", "false");
  await open(page, "mismatch");
  await expect(page.getByTestId("s13-error")).toContainText("disagree");
  await expect(page.getByTestId("s13-summary")).toHaveCount(0);
});

test("a voter who has already cancelled sees the proposal but cannot cancel twice", async ({ page }) => {
  await open(page, "cancelled");
  await expect(page.getByTestId("s13-lingering-5")).toBeVisible();
  await expect(page.getByTestId("s13-lingering-5-cancel")).toHaveCount(0);
  await expect(page.getByTestId("s13-lingering-6-cancel")).toBeVisible();
});

test("the most severe issue appears first and a proposer can act by keyboard", async ({ page }) => {
  await open(page, "danger");
  await expect(page.locator(".s13-check").first()).toHaveAttribute("data-verdict", "stop");
  const action = page.getByTestId("s13-check-h2-action");
  await expect(action).toHaveAccessibleName("Propose change for Threshold");
  await action.focus();
  await action.press("Enter");
  await expect(page).toHaveURL(/\/members\/change\?edit=threshold$/);
});
