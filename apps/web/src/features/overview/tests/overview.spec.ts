/**
 * S05 Overview acceptance at 1280 x 800 and 390 x 844 on the offline data set.
 * Numeric targets come from docs/design/screens/cut1/S05-overview.md; tolerances as written there.
 */
import { expect, test } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";
import { tokens } from "@opensquadron/ui-tokens";

const HARNESS = "/src/features/overview/tests/harness.html";
const MULTISIG = "HSVRjSSZULGUDQ5T2MWno47VnNvdXZWp9hSrvUgnDN7a";

type Box = { x: number; y: number; width: number; height: number };

const isDesktop = (page: Page) => (page.viewportSize()?.width ?? 0) >= tokens.layout.desktopMin;

async function box(l: Locator): Promise<Box> {
  const b = await l.boundingBox();
  if (!b) throw new Error("element has no box");
  return b;
}

/** Opens a state and waits for the data, the wallet and the fonts. */
async function open(page: Page, state: string): Promise<void> {
  await page.goto(`${HARNESS}?state=${state}`);
  await expect(page.getByTestId("s05")).toBeVisible();
  if (state !== "loading") {
    await expect(page.locator(".s05-hero")).not.toHaveAttribute("aria-busy", "true");
    await expect(page.locator(".s05-needs")).not.toHaveAttribute("aria-busy", "true");
  }
  if (state !== "watch" && state !== "loading") await expect(page.getByRole("heading", { name: "Needs you" })).toBeVisible();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
}

/** True when the element's text sits on one line of its own font. */
async function oneLine(l: Locator): Promise<boolean> {
  return l.evaluate((el) => {
    const cs = getComputedStyle(el);
    const lh = cs.lineHeight === "normal" ? parseFloat(cs.fontSize) * 1.2 : parseFloat(cs.lineHeight);
    return el.getBoundingClientRect().height < lh * 1.5 && el.scrollWidth <= Math.ceil(el.getBoundingClientRect().width) + 1;
  });
}

async function noSideScroll(page: Page): Promise<boolean> {
  return page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
}

async function tabBarTop(page: Page, vh: number): Promise<number> {
  const bar = page.locator("nav[aria-label=Main]").last();
  if (!(await bar.isVisible())) return vh;
  return (await box(bar)).y;
}

test("numeric targets of the default state", async ({ page }) => {
  await open(page, "default");
  const { width: vw, height: vh } = page.viewportSize()!;
  const desk = isDesktop(page);

  const nav = page.getByTestId("s05-nav");
  await expect(nav).toHaveAttribute("aria-label", "$16,587.43");
  const navBox = await box(nav);
  expect(navBox.y / vh, "NAV top edge").toBeLessThanOrEqual((desk ? 0.22 : 0.16) + 0.01);
  expect(await oneLine(nav), "NAV on one line").toBe(true);

  const first = page.getByTestId("s05-needs-row-0");
  const firstBox = await box(first);
  expect(firstBox.y / vh, "first strip top edge").toBeLessThanOrEqual((desk ? 0.3 : 0.5) + 0.01);
  expect(firstBox.y + firstBox.height, "first strip fully visible").toBeLessThanOrEqual(await tabBarTop(page, vh));
  for (const row of await page.locator("[data-testid^=s05-needs-row-]:visible").all()) {
    expect((await box(row)).height, "strip hit target").toBeGreaterThanOrEqual(44);
  }

  expect(await page.locator("[data-testid=s05] :is(.os-btn--primary, .os-btn--danger, .os-btn--pass, .os-hold)").count(), "filled buttons").toBe(0);

  const main = await box(page.locator("main"));
  const lead = await box(page.locator(desk ? ".s05-cover" : ".s05-hero"));
  const gutter = desk ? tokens.layout.gutterDesktop : tokens.layout.gutterPhone;
  expect(Math.abs(lead.x - main.x - gutter), "page side padding").toBeLessThanOrEqual(2);

  if (vw >= tokens.layout.desktopMin) {
    const left = await box(page.locator(".s05-cover"));
    const right = await box(page.locator(".s05-needs"));
    // DESIGN-PROFILE §6: main column beside a 380 px "Needs you" aside, layout.columnGapWide apart.
    expect(Math.abs(right.width - 380), "aside width").toBeLessThanOrEqual(2);
    expect(Math.abs(right.x - (left.x + left.width) - tokens.layout.columnGapWide), "column gap").toBeLessThanOrEqual(2);
    expect(Math.abs(right.y - left.y), "columns top aligned").toBeLessThanOrEqual(1);
  }

  const cells = page.locator("[data-testid^=s05-metric-]");
  await expect(cells).toHaveCount(4);
  const xs = new Set<number>();
  const ys = new Set<number>();
  for (const cell of await cells.all()) {
    const b = await box(cell);
    xs.add(Math.round(b.x));
    ys.add(Math.round(b.y));
    expect(await oneLine(cell.locator(".s05-metric__value")), "metric value on one line").toBe(true);
  }
  const flatRow = vw >= tokens.layout.tabletMin;
  expect([xs.size, ys.size], flatRow ? "metric row is 4 x 1" : "metric grid is 2 x 2").toEqual(flatRow ? [4, 1] : [2, 2]);
  await expect(page.getByTestId("s05-metric-reserves")).toContainText("$15,230.00");
  await expect(page.getByTestId("s05-metric-runway")).toContainText(/7\.6\smonths/);
  await expect(page.getByTestId("s05-metric-net-sol")).toContainText(/3\.4300\sSOL/);
  await expect(page.getByTestId("s05-metric-threshold")).toContainText("2 of 3");

  const needsHead = page.locator("#s05-needs-title");
  expect(await needsHead.evaluate((el) => getComputedStyle(el).fontSize), "Needs you heading size").toBe(`${tokens.type.heading.size}px`);
  await expect(needsHead.locator(".os-sh__cnt")).toHaveText("3");

  const smallControls = await page.evaluate((min) => {
    const root = document.querySelector("[data-testid=s05]");
    if (!root) return [];
    const bad: string[] = [];
    for (const el of root.querySelectorAll("button, a[href]")) {
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      if (r.width === 0 || r.height === 0 || cs.visibility === "hidden" || cs.display === "none") continue;
      if (el.closest("[aria-hidden='true']")) continue;
      if (r.height < min - 1) bad.push(`${el.textContent?.trim() ?? el.tagName} (${Math.round(r.width)}x${Math.round(r.height)})`);
    }
    return bad;
  }, tokens.layout.touchTargetIos);
  expect(smallControls, "interactive controls meet minimum touch height").toEqual([]);

  await expect(page.getByTestId("s05-day-change")).toContainText("−1.26%");
  await expect(page.getByTestId("s05-day-change")).toContainText("−$212.40 today");
  await expect(page.getByTestId("s05-source")).toHaveText(/^Pyth\s\d+\ss$/);
  await expect(page.getByTestId("s05-alloc")).toContainText("94.2%");
  await expect(page.getByTestId("s05-needs-row-0")).toHaveAttribute("data-state", "flagged");
  await expect(page.getByTestId("s05-needs-row-1")).toHaveAttribute("data-state", "you");
  await expect(page.getByTestId("s05-needs-row-2")).toHaveAttribute("data-state", "ready");
  await expect(page.getByText("3 in proposals")).toBeVisible();
  await expect(page.getByTestId("s05-all-proposals")).toHaveAttribute("href", `/s/${MULTISIG}/proposals`);
  if (desk) await expect(page.getByTestId("s05-positions").locator(".s05-pos")).toHaveCount(3);
  else await expect(page.getByTestId("s05-positions")).toBeHidden();
  expect(await noSideScroll(page), "no sideways scroll").toBe(true);
});

test("strips shown before All proposals: 4 on desktop, 3 on phones", async ({ page }) => {
  await open(page, "many");
  await expect(page.locator("[data-testid^=s05-needs-row-]:visible")).toHaveCount(isDesktop(page) ? 4 : 3);
  await expect(page.getByText("6 in proposals")).toBeVisible();
  await expect(page.getByTestId("s05-all-proposals")).toBeVisible();
});

test("loading: the skeleton has the final layout and nothing moves when data lands", async ({ page }) => {
  await open(page, "loading");
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await expect(page.locator(".s05-hero")).toHaveAttribute("aria-busy", "true");
  await expect(page.getByTestId("s05-needs-skeleton-0")).toBeVisible();
  const before = {
    hero: await box(page.locator(".s05-hero")),
    nav: await box(page.locator(".s05-nav")),
    strip: await box(page.getByTestId("s05-needs-skeleton-0")),
    head: await box(page.locator("#s05-needs-title")),
  };
  await page.evaluate(() => window.__s05.release());
  await expect(page.locator(".s05-hero")).not.toHaveAttribute("aria-busy", "true");
  await expect(page.getByTestId("s05-needs-row-0")).toBeVisible();
  const after = {
    hero: await box(page.locator(".s05-hero")),
    nav: await box(page.locator(".s05-nav")),
    strip: await box(page.getByTestId("s05-needs-row-0")),
    head: await box(page.locator("#s05-needs-title")),
  };
  expect([after.hero.x, after.hero.y, after.hero.width, after.hero.height], "hero").toEqual([before.hero.x, before.hero.y, before.hero.width, before.hero.height]);
  expect([after.nav.y, after.nav.height], "NAV line").toEqual([before.nav.y, before.nav.height]);
  expect([after.strip.x, after.strip.y, after.strip.width], "first strip").toEqual([before.strip.x, before.strip.y, before.strip.width]);
  expect(after.head.y, "Needs you header").toBe(before.head.y);
});

test("cached: the source chip shows the reading's age in the review colour", async ({ page }) => {
  await open(page, "cached");
  const chip = page.getByTestId("s05-source");
  await expect(chip).toHaveText(/^Pyth\s3\smin\sold$/);
  await expect(chip).toHaveClass(/os-src--old/);
});

test("empty: what shows here, how it fills, one action", async ({ page }) => {
  await open(page, "empty");
  const empty = page.getByTestId("s05-empty");
  await expect(empty).toContainText("Nothing needs you");
  await expect(empty).toContainText("New proposals and health flags show here.");
  await expect(empty.getByTestId("s05-all-proposals")).toHaveText("All proposals");
  await expect(page.locator("[data-testid^=s05-needs-row-]")).toHaveCount(0);
});

test("watch-only: waiting for votes, no you edge, Connect opens the wallet list", async ({ page }) => {
  await open(page, "watch");
  await expect(page.getByRole("heading", { name: "Waiting for votes" })).toBeVisible();
  await expect(page.getByText("Connect a wallet to vote")).toBeVisible();
  await expect(page.locator("[data-testid^=s05-needs-row-][data-state=you]")).toHaveCount(0);
  await expect(page.locator(".os-dart--yours, .os-pip--yours")).toHaveCount(0);
  await page.getByTestId("s05-needs").getByRole("button", { name: "Connect" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
});

test("error: values stay, the row under the hero says what happened, Try again recovers", async ({ page }) => {
  await open(page, "default");
  await page.evaluate(() => window.__s05.failNow());
  const row = page.getByTestId("s05-error");
  await expect(row).toBeVisible();
  await expect(row).toContainText("Could not read the squadron from either endpoint.");
  await expect(row).toContainText(/Showing values from \d{2}:\d{2}\./);
  await expect(page.getByTestId("s05-nav")).toHaveAttribute("aria-label", "$16,587.43");
  const hero = await box(page.locator(".s05-hero"));
  const err = await box(row);
  expect(err.y, "error row under the hero").toBeGreaterThanOrEqual(hero.y + hero.height - 1);
  await page.evaluate(() => window.__s05.recover());
  await row.getByRole("button", { name: "Try again" }).click();
  await expect(row).toBeHidden();
});

test("unread: a first read that fails shows the error row and never claims nothing needs you", async ({ page }) => {
  await page.goto(`${HARNESS}?state=unread`);
  await expect(page.getByTestId("s05-error")).toContainText("Could not read the squadron from either endpoint.");
  await expect(page.getByTestId("s05-empty")).toHaveCount(0);
});

test("long values: $12,480,915.27 on one line at this width and at 320 px", async ({ page }) => {
  await open(page, "long");
  const nav = page.getByTestId("s05-nav");
  await expect(nav).toHaveAttribute("aria-label", "$12,480,915.27");
  const widths = isDesktop(page) ? [page.viewportSize()!.width] : [390, 320];
  for (const w of widths) {
    await page.setViewportSize({ width: w, height: 844 });
    await expect.poll(() => oneLine(nav), `NAV on one line at ${w}`).toBe(true);
    const n = await box(nav);
    const slot = await box(page.locator(".s05-nav"));
    expect(n.x + n.width, `NAV inside its line at ${w}`).toBeLessThanOrEqual(slot.x + slot.width + 0.5);
    for (const v of await page.locator(".s05-metric__value").all()) await expect.poll(() => oneLine(v), `${await v.textContent()} on one line at ${w}`).toBe(true);
    expect(await noSideScroll(page), `no sideways scroll at ${w}`).toBe(true);
  }
});

test("font scale 1.3: figures stay on one line and nothing scrolls sideways", async ({ page }) => {
  await open(page, "default");
  await page.evaluate(() => {
    document.documentElement.style.zoom = "1.3";
  });
  await expect.poll(() => oneLine(page.getByTestId("s05-nav"))).toBe(true);
  for (const v of await page.locator(".s05-metric__value").all()) await expect.poll(() => oneLine(v)).toBe(true);
  expect(await noSideScroll(page)).toBe(true);
});

test("vault selector: a sheet with one row per vault; a vault shows its own value", async ({ page }) => {
  await open(page, "default");
  await page.getByTestId("s05-vault-select").click();
  const sheet = page.getByRole("dialog", { name: "Choose vault" });
  await expect(sheet).toBeVisible();
  await expect(sheet.getByRole("option")).toHaveText([/All vaults/, /Vault 0/, /Vault 1/]);
  await sheet.getByRole("option", { name: /Vault 1/ }).click();
  await expect(page.getByTestId("s05-nav")).toHaveAttribute("aria-label", "$3,004.98");
  await expect(page.getByTestId("s05-vault-select")).toHaveText("Vault 1");
  await expect(page.getByTestId("s05-day-change")).not.toContainText("today");
});

test("a strip opens its proposal in place, without a reload", async ({ page }) => {
  await open(page, "default");
  await page.evaluate(() => {
    (window as unknown as { __kept: boolean }).__kept = true;
  });
  await page.getByTestId("s05-needs-row-0").click();
  await expect(page).toHaveURL(new RegExp(`/s/${MULTISIG}/proposals/7`));
  expect(await page.evaluate(() => (window as unknown as { __kept?: boolean }).__kept)).toBe(true);
});

test("a health flag at stop joins Needs you", async ({ page }) => {
  await open(page, "health");
  const flag = page.locator("[data-testid^=s05-needs-row-]", { hasText: "One key can approve alone" });
  await expect(flag).toBeVisible();
  await expect(flag).toContainText("Health");
  await expect(flag).toHaveAttribute("href", `/s/${MULTISIG}/health`);
});
