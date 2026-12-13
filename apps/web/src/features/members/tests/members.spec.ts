/** Approval policy, permissions and controls on a real shell backed by local fixtures. */
import { expect, test } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";
import { tokens } from "@opensquadron/ui-tokens";
import { openFixture } from "./openFixture.ts";

const HARNESS = "/src/features/members/tests/harness.html";
const CONTROLLER = "4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf";
const TREASURER = "EZJDf8Rnm4bXgJvTLfwYWZvdfe6X3w46Xbx8Ghnbv7qL";
const AGENT = "33oevG4WYMgLNRwQ6HqdiNV4oztmkfXnF2hPYNqGMapw";
const APP_BAR = tokens.layout.appBar;

test.beforeEach(async ({ context, baseURL }) => {
  await context.route("**/*", (route) => new URL(route.request().url()).origin === baseURL ? route.continue() : route.abort());
});

type Box = { x: number; y: number; width: number; height: number };
const isDesktop = (page: Page) => (page.viewportSize()?.width ?? 0) >= tokens.layout.desktopMin;

async function box(l: Locator): Promise<Box> {
  const b = await l.boundingBox();
  if (!b) throw new Error("element has no box");
  return b;
}

async function open(page: Page, state: string): Promise<void> {
  await openFixture(page, `${HARNESS}?state=${state}`, "s12");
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

  const formation = await box(page.getByTestId("s12-formation"));
  const settingsCard = await box(page.getByTestId("s12-settings"));
  const membersCard = await box(page.locator(".s12-members"));
  const offset = desk ? 0 : (await headerBottom(page)) - APP_BAR;
  expect((formation.y - offset) / vh).toBeLessThanOrEqual((desk ? 0.22 : 0.18) + 0.01);
  expect(membersCard.y).toBeGreaterThanOrEqual(formation.y + formation.height);
  if (desk) expect(settingsCard.x).toBeGreaterThanOrEqual(formation.x + formation.width);
  else expect(settingsCard.y).toBeGreaterThanOrEqual(membersCard.y + membersCard.height);
  await expect(page.getByTestId("s12-formation")).toContainText("Votes to approve");
  await expect(page.getByTestId("s12-formation")).toContainText("Wait after approval");
  await expect(page.getByTestId("s12-recovery")).toContainText("Losing one voting key");
  await expect(page.getByTestId("s12-reject")).toContainText("1 rejection stops");

  for (let i = 0; i < 2; i++) expect((await box(rows.nth(i))).height, `member row ${i} height`).toBeGreaterThanOrEqual(desk ? 56 : 64);

  // three permissions per row, with an explicit check for each grant
  for (const key of [TREASURER, CONTROLLER]) {
    for (const p of ["propose", "vote", "execute"]) await expect(page.getByTestId(`s12-member-${key}-${p}`)).toHaveAttribute("data-on", "true");
    expect(await page.getByTestId(`s12-member-${key}`).locator(".s12-chip").count()).toBe(3);
    expect(await oneLine(page.getByTestId(`s12-member-${key}`).locator(".os-key__text"))).toBe(true);
  }

  // Approval thresholds are shown in the policy, authority and rent in Controls.
  for (const id of ["s12-threshold", "s12-timelock", "s12-config-authority", "s12-rent-collector"]) await expect(page.getByTestId(id)).toBeVisible();
  expect(await page.getByTestId("s12-settings").locator(".s12-setting").count()).toBe(2);
  await expect(page.getByTestId("s12-spending-limits")).toContainText("No spending limits are set.");
  await expect(page.getByTestId("s12-threshold")).toContainText("2 of 2");
  await expect(page.getByTestId("s12-timelock")).toContainText("60 s");
  await expect(page.getByTestId("s12-config-authority")).toContainText("Member vote");
  await expect(page.getByTestId("s12-rent-collector")).toContainText("Vault 0");
  await expect(page.getByTestId("s12-slot")).toHaveText("Read from chain at slot 381,245,117.");

  expect(Math.round(membersCard.width)).toBe(Math.round(formation.width));
  if (desk) {
    expect(settingsCard.width).toBeLessThan(membersCard.width);
    expect(settingsCard.width).toBeGreaterThanOrEqual(280);
  } else {
    expect(Math.round(settingsCard.width)).toBe(tokens.layout.phoneWidth - tokens.layout.gutterPhone * 2);
    expect(Math.round(membersCard.width)).toBe(Math.round(settingsCard.width));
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
  // On and off permissions are distinguished by more than color.
  await expect(row.locator(".s12-chip.is-off [aria-hidden]")).toHaveCount(2);
});

test("a config authority is shown with its review line", async ({ page }) => {
  await open(page, "authority");
  await expect(page.getByTestId("s12-config-authority-review")).toContainText("replace members and change the threshold without a vote");
  await expect(page.getByTestId("s12-config-authority").locator(".os-key__text")).toHaveText("6zLT…Bz58");
  expect(await noSideScroll(page)).toBe(true);
});

test("spending limits identify cap, Unix window, member and destination scope", async ({ page }) => {
  await open(page, "limits");
  const card = page.getByTestId("s12-spending-limits");
  await expect(card).toBeVisible();
  await expect(card.getByTestId("s12-limit-0")).toContainText("5,000.00 USDC");
  await expect(card.getByTestId("s12-limit-0")).toContainText("every 30 days");
  await expect(card.getByTestId("s12-limit-0")).toContainText("Treasurer");
  await expect(card.getByTestId("s12-limit-1")).toContainText("2.5000 SOL");
  await expect(card.getByTestId("s12-limit-1")).toContainText("every 7 days");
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

test("loading reserves the columns and exposes no invented keys or permissions", async ({ page }) => {
  await open(page, "loading");
  const grid = page.locator(".s12-grid");
  await expect(grid).toHaveAttribute("aria-busy", "true");
  const before = await box(grid);
  expect(before.height).toBeGreaterThan(350);
  await expect(grid.getByRole("button")).toHaveCount(0);
  await expect(grid.getByRole("link")).toHaveCount(0);
  await expect(grid.locator("[data-kind]")).toHaveCount(0);
  await expect(page.getByTestId("s12-history")).toHaveCount(0);
  await page.evaluate(() => window.__s12.release());
  await expect(page.getByTestId("s12-formation")).toBeVisible();
  const after = await box(grid);
  expect(Math.abs(after.y - before.y)).toBeLessThanOrEqual(1);
});

test("error says what happened next to it and Try again recovers", async ({ page }) => {
  await open(page, "error");
  const err = page.getByTestId("s12-error");
  await expect(err).toContainText("Could not refresh members and permissions.");
  await expect(page.getByTestId("s12")).not.toContainText("Read from chain at slot");
  await expect(page.getByTestId("s12-history")).toHaveCount(0);
  await page.evaluate(() => window.__s12.recover());
  await page.getByTestId("s12-error-retry").click();
  await expect(page.getByTestId(`s12-member-${TREASURER}`)).toBeVisible();
  await expect(page.getByTestId("s12-transaction-index")).toHaveText("8");
  await expect(err).toHaveCount(0);
});

test("stale: a failed refresh keeps the rows and says which time they are from", async ({ page }) => {
  await open(page, "agent");
  await page.evaluate(() => window.__s12.failNow());
  const err = page.getByTestId("s12-error");
  await expect(err).toContainText("Could not refresh members and permissions.");
  await expect(err).toContainText(/Showing values from \d{2}:\d{2}\./);
  await expect(page.getByTestId(`s12-member-${AGENT}`)).toBeVisible();
  await expect(page.getByTestId("s12-threshold")).toBeVisible();
});

test("watch-only reads the same rows and identifies a watched key distinctly", async ({ page }) => {
  await open(page, "watch");
  await expect(page.getByTestId(`s12-member-${CONTROLLER}-you`)).toHaveText("Watching");
  await expect(page.getByTestId(`s12-member-${TREASURER}-you`)).toHaveCount(0);
  await expect(page.getByTestId(`s12-member-${TREASURER}-propose`)).toHaveAttribute("data-on", "true");
});

test("no connected key means no You tag", async ({ page }) => {
  await open(page, "none");
  await expect(page.locator("[data-testid$='-you']")).toHaveCount(0);
});

test("the governance controls are named and each spending exception is visible", async ({ page }) => {
  await open(page, "limits");
  const text = (await page.getByTestId("s12").textContent()) ?? "";
  expect(text).not.toMatch(/[·•|]/);
  for (const w of ["Member access", "Approval policy", "Propose", "Vote", "Execute", "Controls", "Config authority", "Rent collector", "Spending limits", "Agent can spend", "without a vote"]) expect(text).toContain(w);
});

test("a connected human proposer can open the existing change form from the keyboard", async ({ page }) => {
  await open(page, "default");
  const link = page.getByTestId("s12-change");
  await expect(link).toHaveAttribute("href", /\/members\/change$/);
  await link.focus();
  await link.press("Enter");
  await expect(page).toHaveURL(/\/members\/change$/);
});

test("agent, watch, disconnected and authority-controlled accounts have no proposal link", async ({ page }) => {
  for (const state of ["watch", "none", "authority", "agent-wallet"]) {
    await open(page, state);
    await expect(page.getByTestId("s12-settings")).toBeVisible();
    await expect(page.getByTestId("s12-change")).toHaveCount(0);
    await expect(page.getByTestId("s12-health")).toHaveAttribute("href", /\/health$/);
    await expect(page.getByTestId("s12-change-wait")).toHaveCount(0);
  }
});

test("an overprivileged agent is called out and the extra permission stays visible", async ({ page }) => {
  await open(page, "excess");
  await expect(page.getByTestId(`s12-member-${AGENT}`)).toContainText("permissions beyond proposing");
  await expect(page.getByTestId(`s12-member-${AGENT}-execute`)).toHaveAttribute("data-on", "true");
  await expect(page.getByTestId(`s12-member-${AGENT}-agent-line`)).toHaveCount(0);
});

test("a failed refresh blocks a stale change and recovery restores the action", async ({ page }) => {
  await open(page, "default");
  await expect(page.getByTestId("s12-change")).toBeVisible();
  await page.evaluate(() => window.__s12.failNow());
  await expect(page.getByTestId("s12-error")).toBeVisible();
  await expect(page.getByTestId("s12-change")).toHaveCount(0);
  await expect(page.getByTestId("s12-change-wait")).toHaveCount(0);
  await expect(page.getByTestId("s12-cancel-rule")).toContainText("Refresh to check");
  await expect(page.getByTestId("s12-history").locator("dt")).toHaveText("Last known transaction index");
  await expect(page.getByTestId("s12-transaction-index")).toHaveText("8");
  await page.evaluate(() => window.__s12.recover());
  await page.getByTestId("s12-error-retry").click();
  await expect(page.getByTestId("s12-change")).toBeVisible();
  await expect(page.getByTestId("s12-history").locator("dt")).toHaveText("Transaction index");
});

test("the transaction index is distinct from executed history, with keyboard navigation in watch mode", async ({ page }) => {
  await open(page, "watch");
  const history = page.getByTestId("s12-settings").getByTestId("s12-history");
  await expect(history.locator("dt")).toHaveText("Transaction index");
  await expect(history.locator("dd")).toHaveText("8");
  await expect(history).toContainText("Each vault transaction, configuration transaction or batch counts once when created.");
  await expect(history).toContainText("Closed and unexecuted items still count.");
  const activity = history.getByRole("link", { name: "Activity" });
  const target = new URL(page.url()).pathname.replace(/\/members$/, "/activity");
  await expect(activity).toHaveAttribute("href", target);
  await activity.focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new URL(target, page.url()).href);
  await expect(page.getByTestId("s15-export-csv")).toBeVisible();
});

test("the transaction index distinguishes zero from inconsistent chain data", async ({ page }) => {
  await open(page, "index-zero");
  await expect(page.getByTestId("s12-transaction-index")).toHaveText("0");
  await open(page, "index-invalid");
  await expect(page.getByTestId("s12-transaction-index")).toHaveText("Unavailable");
  await expect(page.getByTestId("s12-history")).toContainText("Refresh to check");
});

for (const theme of ["dark", "light"] as const) test(`the full transaction index fits in ${theme} with a separate Activity target`, async ({ page, isMobile }) => {
  await page.emulateMedia({ colorScheme: theme });
  await open(page, "index-max");
  const index = page.getByTestId("s12-transaction-index");
  await expect(index).toHaveText("18446744073709551615");
  const history = page.getByTestId("s12-history");
  const link = page.getByTestId("s12-activity");
  for (const width of isMobile ? [390, 320] : [1280]) {
    await page.setViewportSize({ width, height: 800 });
    expect(await oneLine(index)).toBe(true);
    expect(await noSideScroll(page)).toBe(true);
    const [card, text, action] = await Promise.all([box(history), box(history.locator("dl")), box(link)]);
    expect(text.y + text.height <= action.y || text.x + text.width <= action.x).toBe(true);
    expect(Math.max(action.x + action.width, text.x + text.width)).toBeLessThanOrEqual(card.x + card.width + 1);
    expect(action.height).toBeGreaterThanOrEqual(tokens.layout.touchTarget);
  }
});

test("the wait disclosure explains cancellation and leads to the correct setting by keyboard", async ({ page, isMobile }) => {
  await page.emulateMedia({ colorScheme: isMobile ? "dark" : "light" });
  await open(page, "default");
  const disclosure = page.getByTestId("s12-wait");
  const summary = disclosure.locator("summary");
  await summary.focus();
  await page.keyboard.press("Enter");
  await expect(disclosure).toHaveAttribute("open", "");
  await expect(disclosure).toContainText("approved vault proposals");
  await expect(disclosure).toContainText("separate transfer");
  await expect(disclosure).toContainText("2 cancellation votes before execution");
  const review = disclosure.getByRole("link", { name: "Review proposals" });
  const edit = page.getByTestId("s12-change-wait");
  await page.keyboard.press("Tab");
  await expect(review).toBeFocused();
  await expect(review).toHaveAttribute("href", /\/proposals\?tab=active$/);
  await page.keyboard.press("Tab");
  await expect(edit).toBeFocused();
  for (const target of [summary, review, edit]) expect((await box(target)).height).toBeGreaterThanOrEqual(48);
  expect(await noSideScroll(page)).toBe(true);
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/members\/change\?edit=timelock$/);
  await expect(page.getByTestId("wc-kind-timelock")).toHaveAttribute("aria-checked", "true");
});

test("one vote and zero delay still require action, including at narrow width", async ({ page, isMobile }) => {
  if (isMobile) await page.setViewportSize({ width: 320, height: 680 });
  await open(page, "single-vote");
  const disclosure = page.getByTestId("s12-wait");
  await disclosure.locator("summary").click();
  await expect(disclosure).toContainText("One member with Vote");
  await expect(disclosure).toContainText("must still run");
  await expect(page.getByTestId("s12-recovery")).toContainText("No wait after approval.");
  expect(await noSideScroll(page)).toBe(true);
  const review = disclosure.getByRole("link", { name: "Review proposals" });
  const change = page.getByTestId("s12-change-wait");
  const [a, b] = await Promise.all([box(review), box(change)]);
  expect(a.y + a.height <= b.y || a.x + a.width <= b.x).toBe(true);
  await review.click();
  await expect(page).toHaveURL(/\/proposals\?tab=active$/);
});

test("registered agent tags preserve permission bits after an unavailable profile recovers", async ({ page }) => {
  let down = true;
  await page.addInitScript(() => localStorage.setItem("opensquadron.settings.v1", JSON.stringify({
    version: 1, network: "mainnet-beta", serverUrl: location.origin,
  })));
  await page.route("**/v1/squadrons/*/agent", route => down ? route.fulfill({ status: 503, json: {} }) :
    route.fulfill({ json: { key: TREASURER, label: "Test agent", multisig: new URL(route.request().url()).pathname.split("/").at(-2),
      state: "paused", mode: "rule", provider: "none", duties: ["watch"], createdAt: 123,
      rentLamports: "3000000", proposalsCreated: 3 } }));
  await open(page, "default");
  const item = page.getByTestId(`s12-member-${TREASURER}`);
  const access = await item.locator("ul").innerText();
  await expect(page.getByTestId("s12-registration")).toContainText("Confirm who controls");
  down = false;
  await page.getByTestId("s12-registration").getByRole("button").click();
  await expect(item).toHaveAttribute("data-kind", "agent");
  await expect(item).toContainText("beyond proposing");
  expect(await item.locator("ul").innerText()).toBe(access);
  await expect(page.getByTestId("s12-registration")).toHaveCount(0);
});
