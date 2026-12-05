/**
 * S12 Members acceptance at 1280 x 800 and 390 x 844 on the offline data set.
 * Numeric targets come from docs/design/screens/cut1/S12-members.md; tolerances as written there.
 *
 * The phone shell on main carries a two-row header (112 px) where the spec's app bar is
 * `layout.appbarHeight` (56 px). Fractions of the window are measured from the header's bottom
 * edge against the spec's fraction minus that 56 px, so they hold on the spec's shell too.
 */
import { expect, test } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";
import { tokens } from "@opensquadron/ui-tokens";

const HARNESS = "/src/features/members/tests/harness.html";
const CONTROLLER = "4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf";
const TREASURER = "EZJDf8Rnm4bXgJvTLfwYWZvdfe6X3w46Xbx8Ghnbv7qL";
const AGENT = "33oevG4WYMgLNRwQ6HqdiNV4oztmkfXnF2hPYNqGMapw";
const APP_BAR = tokens.layout.appBar;

type Box = { x: number; y: number; width: number; height: number };
const isDesktop = (page: Page) => (page.viewportSize()?.width ?? 0) >= tokens.layout.desktopMin;

async function box(l: Locator): Promise<Box> {
  const b = await l.boundingBox();
  if (!b) throw new Error("element has no box");
  return b;
}

async function open(page: Page, state: string): Promise<void> {
  await page.goto(`${HARNESS}?state=${state}`);
  await expect(page.getByTestId("s12")).toBeVisible();
  if (state !== "loading" && state !== "error") await expect(page.locator(".s12-grid")).not.toHaveAttribute("aria-busy", "true");
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
}

/** Bottom edge of the sticky header, where the page's own space starts on the phone. */
async function headerBottom(page: Page): Promise<number> {
  return page.evaluate(() => {
    const h = document.querySelector("header");
    return h ? h.getBoundingClientRect().bottom : 0;
  });
}

async function oneLine(l: Locator): Promise<boolean> {
  return l.evaluate((el) => {
    const cs = getComputedStyle(el);
    const lh = cs.lineHeight === "normal" ? parseFloat(cs.fontSize) * 1.2 : parseFloat(cs.lineHeight);
    return el.getBoundingClientRect().height < lh * 1.5 && el.scrollWidth <= Math.ceil(el.getBoundingClientRect().width) + 1;
  });
}

/** One row of text; an ellipsis may cut a name that is too long for the row. */
async function oneRow(l: Locator): Promise<boolean> {
  return l.evaluate((el) => {
    const cs = getComputedStyle(el);
    const lh = cs.lineHeight === "normal" ? parseFloat(cs.fontSize) * 1.2 : parseFloat(cs.lineHeight);
    return el.getBoundingClientRect().height < lh * 1.5;
  });
}

const noSideScroll = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

test("numeric targets of the default state", async ({ page }) => {
  await open(page, "default");
  const { height: vh } = page.viewportSize()!;
  const desk = isDesktop(page);
  const rows = page.locator("[data-testid^='s12-member-'][data-kind]");
  await expect(rows).toHaveCount(2);

  // H05: the formation belongs inside the feature under the Squadron heading, not in the shell.
  await expect(page.getByTestId("shell-formation")).toHaveCount(0);
  const head = await box(page.locator(".sx-head"));
  const formation = await box(page.getByTestId("s12-formation"));
  const settingsCard = await box(page.getByTestId("s12-settings"));
  const membersCard = await box(page.locator(".s12-members"));
  const offset = desk ? 0 : (await headerBottom(page)) - APP_BAR;
  expect((formation.y - offset) / vh, "formation top edge").toBeLessThanOrEqual((desk ? 0.22 : 0.18) + 0.01);
  expect(formation.y, "formation sits under the Squadron heading").toBeGreaterThanOrEqual(head.y + head.height - 1);
  expect(settingsCard.y, "configuration sits under the formation").toBeGreaterThanOrEqual(formation.y + formation.height - 1);
  expect(membersCard.y, "members sit under configuration").toBeGreaterThanOrEqual(settingsCard.y + settingsCard.height - 1);

  // Garnet's formation keeps Onyx's exact vic geometry (tokens.formation.vicWidth x vicHeight, vicGlyph chevrons).
  const vic = await box(page.getByTestId("s12-formation").locator(".os-vic"));
  expect(Math.round(vic.width), "vic width").toBe(tokens.formation.vicWidth);
  expect(Math.round(vic.height), "vic height").toBe(tokens.formation.vicHeight);
  const chev = await box(page.getByTestId("s12-formation").locator(".os-vic__p svg").first());
  expect(Math.round(chev.width), "vic chevron width").toBe(tokens.formation.vicGlyph);
  expect(Math.round(chev.height), "vic chevron height").toBe(tokens.formation.vicGlyph);
  await expect(page.getByTestId("s12-formation")).toContainText("2 of 2");
  await expect(page.getByTestId("s12-formation")).toContainText("to approve");
  await expect(page.getByTestId("s12-formation")).toContainText("60 s wait after approval");

  for (let i = 0; i < 2; i++) expect((await box(rows.nth(i))).height, `member row ${i} height`).toBeGreaterThanOrEqual(desk ? 56 : 64);

  // three chips per row, off ones outlined and hatched
  for (const key of [TREASURER, CONTROLLER]) {
    for (const p of ["propose", "vote", "execute"]) await expect(page.getByTestId(`s12-member-${key}-${p}`)).toHaveAttribute("data-on", "true");
    expect(await page.getByTestId(`s12-member-${key}`).locator(".s12-chip").count()).toBe(3);
    expect(await oneLine(page.getByTestId(`s12-member-${key}`).locator(".os-key__text"))).toBe(true);
  }

  // four settings rows, the On-chain tag, no spending limits card
  for (const id of ["s12-threshold", "s12-timelock", "s12-config-authority", "s12-rent-collector"]) await expect(page.getByTestId(id)).toBeVisible();
  expect(await page.getByTestId("s12-settings").locator(".s12-setting").count()).toBe(4);
  await expect(page.getByTestId("s12-on-chain")).toHaveText("On-chain");
  await expect(page.getByTestId("s12-spending-limits")).toHaveCount(0);
  await expect(page.getByTestId("s12-threshold")).toContainText("2 of 2");
  await expect(page.getByTestId("s12-timelock")).toContainText("60 s");
  await expect(page.getByTestId("s12-config-authority")).toContainText("None, changes need a vote");
  await expect(page.getByTestId("s12-rent-collector")).toContainText("Vault 0");
  await expect(page.getByTestId("s12-slot")).toHaveText("Read from chain at slot 381,245,117.");

  if (desk) {
    expect(Math.round(settingsCard.width), "reading column width").toBeLessThanOrEqual(tokens.layout.readingMax);
    expect(Math.round(membersCard.width), "members column width matches configuration").toBe(Math.round(settingsCard.width));
  } else {
    expect(Math.round(settingsCard.width), "phone column width").toBe(tokens.layout.phoneWidth - tokens.layout.gutterPhone * 2);
    expect(Math.round(membersCard.width), "members width matches phone column").toBe(Math.round(settingsCard.width));
  }
  expect(await noSideScroll(page)).toBe(true);
});

test("the agent row shows Propose only, from chain", async ({ page }) => {
  await open(page, "agent");
  const row = page.getByTestId(`s12-member-${AGENT}`);
  await expect(row).toHaveAttribute("data-kind", "agent");
  await expect(page.getByTestId(`s12-member-${AGENT}-propose`)).toHaveAttribute("data-on", "true");
  await expect(page.getByTestId(`s12-member-${AGENT}-vote`)).toHaveAttribute("data-on", "false");
  await expect(page.getByTestId(`s12-member-${AGENT}-execute`)).toHaveAttribute("data-on", "false");
  await expect(row.locator(".s12-chip[data-on=true]")).toHaveCount(1);
  await expect(row.locator(".s12-chip[data-on=true]")).toHaveText(/Propose/);
  await expect(page.getByTestId(`s12-member-${AGENT}-agent`)).toHaveText("Agent");
  await expect(page.getByTestId(`s12-member-${AGENT}-agent-line`)).toHaveText("Can propose. Cannot approve or execute.");
  // the humans carry no agent tag and no agent line
  await expect(page.getByTestId(`s12-member-${TREASURER}-agent`)).toHaveCount(0);
  await expect(page.getByTestId(`s12-member-${TREASURER}-agent-line`)).toHaveCount(0);
  // the off chips are hatched
  await expect(row.locator(".s12-chip.is-off .s12-chip__hatch")).toHaveCount(2);
});

test("a config authority is shown with its review line", async ({ page }) => {
  await open(page, "authority");
  await expect(page.getByTestId("s12-config-authority-review")).toHaveText("One key can change the members alone");
  await expect(page.getByTestId("s12-config-authority").locator(".os-key__text")).toHaveText("6zLT…Bz58");
  expect(await noSideScroll(page)).toBe(true);
});

test("spending limits appear only when present, with amount, period, members and destinations", async ({ page }) => {
  await open(page, "limits");
  const card = page.getByTestId("s12-spending-limits");
  await expect(card).toBeVisible();
  await expect(card.getByTestId("s12-limit-0")).toContainText("5,000.00 USDC");
  await expect(card.getByTestId("s12-limit-0")).toContainText("per month");
  await expect(card.getByTestId("s12-limit-0")).toContainText("Treasurer");
  await expect(card.getByTestId("s12-limit-1")).toContainText("2.5000 SOL");
  await expect(card.getByTestId("s12-limit-1")).toContainText("per week");
  await expect(card.getByTestId("s12-limit-1")).toContainText("Any address");
});

test("long names stay on one row and the page never scrolls sideways", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  await open(page, "long");
  expect(await noSideScroll(page)).toBe(true);
  for (const l of await page.locator(".s12-label").all()) expect(await oneRow(l)).toBe(true);
  await expect(page.getByText("Unlabelled")).toBeVisible();
  for (const l of await page.locator(".s12-chips").all()) expect((await box(l)).width).toBeLessThanOrEqual(320);
});

test("copy and explorer on every key", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]).catch(() => undefined);
  await open(page, "default");
  const row = page.getByTestId(`s12-member-${TREASURER}`);
  const link = row.getByTestId(`s12-member-${TREASURER}-explorer`);
  await expect(link).toHaveText("Explorer");
  await expect(link).toHaveAttribute("href", new RegExp(`${TREASURER}`));
  await expect(link).toHaveAttribute("target", "_blank");
  await expect(row.getByRole("button", { name: "Copy" })).toBeVisible();
});

test("loading draws the final layout; nothing above the data moves on arrival", async ({ page }) => {
  await open(page, "loading");
  await expect(page.locator(".s12-grid")).toHaveAttribute("aria-busy", "true");
  const before = {
    formation: await box(page.getByTestId("s12-formation")),
    members: await box(page.locator(".s12-members")),
    settings: await box(page.getByTestId("s12-settings")),
  };
  expect(before.members.height).toBeGreaterThan(100);
  await page.evaluate(() => window.__s12.release());
  await expect(page.locator(".s12-grid")).not.toHaveAttribute("aria-busy", "true");
  const after = {
    formation: await box(page.getByTestId("s12-formation")),
    members: await box(page.locator(".s12-members")),
    settings: await box(page.getByTestId("s12-settings")),
  };
  expect(Math.abs(after.formation.y - before.formation.y), "formation top").toBeLessThanOrEqual(1);
  expect(Math.abs(after.formation.height - before.formation.height), "formation height").toBeLessThanOrEqual(2);
  expect(Math.abs(after.members.y - before.members.y)).toBeLessThanOrEqual(1);
  expect(Math.abs(after.members.height - before.members.height), "member card height").toBeLessThanOrEqual(2);
  expect(Math.abs(after.settings.y - before.settings.y), "settings top").toBeLessThanOrEqual(2);
  expect(Math.abs(after.settings.height - before.settings.height), "settings height").toBeLessThanOrEqual(2);
});

test("error says what happened next to it and Try again recovers", async ({ page }) => {
  await open(page, "error");
  const err = page.getByTestId("s12-error");
  await expect(err).toContainText("Could not read members from either endpoint.");
  await expect(page.getByTestId("s12")).not.toContainText("Read from chain at slot");
  await page.evaluate(() => window.__s12.recover());
  await page.getByTestId("s12-error-retry").click();
  await expect(page.getByTestId(`s12-member-${TREASURER}`)).toBeVisible();
  await expect(err).toHaveCount(0);
});

test("stale: a failed refresh keeps the rows and says which time they are from", async ({ page }) => {
  await open(page, "agent");
  await page.evaluate(() => window.__s12.failNow());
  const err = page.getByTestId("s12-error");
  await expect(err).toContainText("Could not read members from either endpoint.");
  await expect(err).toContainText(/Showing values from \d{2}:\d{2}\./);
  await expect(page.getByTestId(`s12-member-${AGENT}`)).toBeVisible();
  await expect(page.getByTestId("s12-threshold")).toBeVisible();
});

test("watch-only reads the same rows and marks the watched key as you", async ({ page }) => {
  await open(page, "watch");
  await expect(page.getByTestId(`s12-member-${CONTROLLER}-you`)).toHaveText("You");
  await expect(page.getByTestId(`s12-member-${TREASURER}-you`)).toHaveCount(0);
  await expect(page.getByTestId(`s12-member-${TREASURER}-propose`)).toHaveAttribute("data-on", "true");
});

test("no connected key means no You tag", async ({ page }) => {
  await open(page, "none");
  await expect(page.locator("[data-testid$='-you']")).toHaveCount(0);
});

test("the words on the page are the spec's, with no separator dots", async ({ page }) => {
  await open(page, "limits");
  const text = (await page.getByTestId("s12").textContent()) ?? "";
  expect(text).not.toMatch(/[·•|]/);
  for (const w of ["Squadron", "Members", "Propose", "Vote", "Execute", "Settings", "Threshold", "Time lock", "Config authority", "Rent collector", "Spending limits"]) expect(text).toContain(w);
});
