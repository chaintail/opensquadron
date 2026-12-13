/**
 * S21 Risk acceptance at 1280 x 800 and 390 x 844 on the offline data set.
 * Numeric targets come from docs/design/screens/cut1/S21-risk.md; tolerances as written there.
 * The stress table is checked against what `@opensquadron/risk` computes for the same exposure.
 */
import { expect, test } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";
import { calculateStress, compare, divide } from "@opensquadron/risk";
import { createFixtureData } from "../../../data/fixture/index.ts";
import { percent, tokenAmount, usd } from "@opensquadron/ui-web";
import { tokens } from "@opensquadron/ui-tokens";
import { SCENARIOS } from "./data.ts";

const HARNESS = "/src/features/risk/tests/harness.html";
const MULTISIG = "HSVRjSSZULGUDQ5T2MWno47VnNvdXZWp9hSrvUgnDN7a";
const MINUS = "−";

type Box = { x: number; y: number; width: number; height: number };

const isDesktop = (page: Page) => (page.viewportSize()?.width ?? 0) >= tokens.layout.desktopMin;

async function box(l: Locator): Promise<Box> {
  const b = await l.boundingBox();
  if (!b) throw new Error("element has no box");
  return b;
}

/** Opens a state and waits for the data, the wallet and the fonts. */
async function open(page: Page, state: string): Promise<void> {
  await page.route(url => url.hostname !== "127.0.0.1", route => route.abort());
  // A fresh device: saved spends are cleared once per page, then kept across visits to the harness.
  await page.addInitScript(() => {
    if (!sessionStorage.getItem("s21-fresh")) {
      localStorage.clear();
      sessionStorage.setItem("s21-fresh", "1");
    }
  });
  await page.goto(`${HARNESS}?state=${state}`);
  await expect(page.getByTestId("s21")).toBeVisible();
  if (!["loading", "error", "unpriced", "missing-primary"].includes(state)) await expect(page.getByTestId("s21-nav")).not.toHaveText("$0.00");
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
}

const text = async (l: Locator) => ((await l.textContent()) ?? "").replace(/ /g, " ").trim();

async function noSideScroll(page: Page): Promise<boolean> {
  return page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
}

/** True when the element's text sits on one line of its own font. */
async function oneLine(l: Locator): Promise<boolean> {
  return l.evaluate((el) => {
    const cs = getComputedStyle(el);
    const lh = cs.lineHeight === "normal" ? parseFloat(cs.fontSize) * 1.2 : parseFloat(cs.lineHeight);
    return el.getBoundingClientRect().height < lh * 1.5 && el.scrollWidth <= Math.ceil(el.getBoundingClientRect().width) + 1;
  });
}

/** What the risk package computes for the report on the page, in the words the screen uses. */
function expectedStress(report: { navUsd: string; exposure: Parameters<typeof calculateStress>[1]; stress: { scenario: string; moves: Record<string, string> }[] }) {
  const rows = calculateStress(report.navUsd, report.exposure, report.stress.map(({ scenario, moves }) => ({ scenario, moves })));
  return rows.map((r) => ({
    id: r.scenario.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, ""),
    nav: usd(r.navUsd, "halfEven"),
    change: usd(r.changeUsd, "halfEven", "always"),
    pct: percent(r.changePct, 2, "halfEven", "always"),
  }));
}

async function readStress(page: Page, ids: string[]) {
  const out = [];
  for (const id of ids) {
    out.push({
      id,
      nav: await text(page.getByTestId(`s21-stress-${id}-nav`)),
      change: await text(page.getByTestId(`s21-stress-${id}-change`)),
      pct: await text(page.getByTestId(`s21-stress-${id}-pct`)),
    });
  }
  return out;
}

test("the stress table equals the risk output for the fixture", async ({ page }) => {
  await open(page, "fixture");
  const fixture = createFixtureData().risk;
  const want = expectedStress(fixture);
  expect(want.length).toBe(fixture.stress.length);
  const got = await readStress(page, want.map((w) => w.id));
  expect(got).toEqual(want);
  // The table has no row the report does not carry.
  await expect(page.locator("[data-testid=s21-stress] tbody tr")).toHaveCount(want.length);
});

test("the stress table equals the risk output for the four scenarios", async ({ page }) => {
  await open(page, "default");
  const fixture = createFixtureData().risk;
  const want = expectedStress({ navUsd: fixture.navUsd, exposure: fixture.exposure, stress: SCENARIOS });
  const got = await readStress(page, want.map((w) => w.id));
  expect(got).toEqual(want);
  const labels = await page.locator("[data-testid=s21-stress] tbody tr td:first-child").allTextContents();
  expect(labels.map((l) => l.replace(/ /g, " "))).toEqual([`SOL ${MINUS}30%`, `SOL ${MINUS}10%`, "SOL +10%", "SOL +30%"]);
  if (isDesktop(page)) {
    await expect(page.getByTestId("s21-stress-sol-falls-30-move")).toHaveText(`${MINUS}30%`);
    await expect(page.getByTestId("s21-stress-sol-rises-30-move")).toHaveText("+30%");
  } else {
    await expect(page.locator("[data-testid=s21-stress] thead th")).toHaveCount(3);
  }
});

test("numeric targets of the default state", async ({ page }) => {
  await open(page, "default");
  const { width: vw, height: vh } = page.viewportSize()!;
  const desk = isDesktop(page);

  const nav = await box(page.getByTestId("s21-nav"));
  const cells = await page.locator(".s21-metric").all();
  // P05: flat four-stat summary (Leverage sits in the Margin card beside Margin use).
  expect(cells.length, "metric cells").toBe(4);
  const top = (await box(cells[0]!)).y;
  expect(top / vh, "metric row top edge").toBeLessThanOrEqual((desk ? 0.22 : 0.2) + 0.01);
  expect(nav.y).toBeGreaterThan(0);
  const ys = new Set((await Promise.all(cells.map(async (c) => Math.round((await box(c)).y)))));
  // 4 across on desktop; 2 x 2 on a phone.
  expect(ys.size, "metric rows").toBe(desk ? 1 : 2);

  const bar = page.getByTestId("s21-exposure-SOL-bar");
  const barBox = await box(bar);
  // Onyx layout.topBar is 72 px (was 60 px), SectionHead list (.os-sh) is 48 px, and P05 uses flat four-stat summary.
  expect(barBox.y / vh, "exposure bar top edge").toBeLessThanOrEqual((desk ? 0.51 : 0.62) + 0.01);
  // P05: kit Gauge with scale ticks (6 px track + 18 px graduated scale).
  const trackBox = await box(bar.locator(".os-gauge__track"));
  expect(Math.round(trackBox.height), "exposure gauge track height").toBe(6);
  expect(await bar.locator(".os-gauge__scale i").count(), "exposure scale ticks").toBe(11);
  expect(await noSideScroll(page), "no sideways scroll").toBe(true);

  // Page side padding from Onyx tokens (layout.gutterDesktop 40, layout.gutterPhone 20).
  const main = await box(page.locator("main"));
  const gutter = desk ? tokens.layout.gutterDesktop : tokens.layout.gutterPhone;
  expect(Math.abs(cells[0] ? (await box(cells[0])).x - main.x - gutter : 99), "page side padding").toBeLessThanOrEqual(2);

  if (vw >= tokens.layout.desktopMin) {
    const left = await box(page.getByTestId("s21-exposure"));
    const right = await box(page.getByTestId("s21-stress"));
    const lw = (await box(page.locator(".s21-col--exposure"))).width;
    const rw = (await box(page.locator(".s21-col--stress"))).width;
    expect(Math.abs(lw / (lw + rw) - 0.58), "58 / 42 split").toBeLessThanOrEqual(0.02);
    expect(right.x).toBeGreaterThan(left.x + left.width - 1);
  }

  for (const id of ["nav", "reserves", "runway-value", "leverage", "venues-held"]) {
    expect(await oneLine(page.getByTestId(`s21-${id}`)), `${id} on one line`).toBe(true);
  }
});

test("metric values", async ({ page }) => {
  await open(page, "default");
  await expect(page.getByTestId("s21-nav")).toHaveText("$16,587.43");
  await expect(page.getByTestId("s21-reserves")).toHaveText("$15,230.00");
  await expect(page.getByTestId("s21-runway-value")).toHaveText("8.0 months");
  await expect(page.getByTestId("s21-runway")).toContainText("at $1,900.00 a month");
  await expect(page.getByTestId("s21-leverage")).toHaveText("0.03x");
  await expect(page.getByTestId("s21-venues-held")).toHaveText("$390.03");
  await expect(page.getByTestId("s21-margin-use")).toContainText("26%");
});

test("exposure: net beside gross, one scale, a marker at the net", async ({ page }) => {
  await open(page, "default");
  const row = page.getByTestId("s21-exposure-SOL");
  await expect(page.getByTestId("s21-exposure-SOL-net")).toHaveText("+$474.03");
  await expect(page.getByTestId("s21-exposure-SOL-gross")).toHaveText("Gross $1,460.77");
  await expect(row).toContainText("2.9% of NAV");
  await expect(row).toContainText("Spot $967.40");
  await expect(row).toContainText(`Perp ${MINUS}$493.37`);
  // The units equal what Overview shows for the same net: net dollars over the SOL price, 4 places.
  const d = createFixtureData();
  const sol = d.risk.exposure[0]!;
  const units = tokenAmount(divide(sol.netUsd, "138.20", { places: 4, rounding: "halfEven" }), "SOL", 9, "halfEven");
  expect(await text(page.getByTestId("s21-exposure-SOL-units"))).toBe(units.replace(/ /g, " "));

  // Geometry: kit Gauge fills to net share of NAV with the hedged difference up to spot share and graduated ticks.
  const bar = page.getByTestId("s21-exposure-SOL-bar");
  const now = await box(bar.locator(".os-gauge__now"));
  const diff = await box(bar.locator(".os-gauge__diff"));
  expect(now.width / (now.width + diff.width)).toBeCloseTo(474.026 / 967.4, 1);
  expect(await bar.locator(".os-gauge__scale i.is-major").count()).toBe(6);
  await expect(bar).toHaveAttribute("role", "img");
});

test("unhedged: the net equals the spot and no hedge diff renders", async ({ page }) => {
  await open(page, "unhedged");
  await expect(page.getByTestId("s21-exposure-SOL-net")).toHaveText("+$967.40");
  await expect(page.getByTestId("s21-exposure-SOL-gross")).toHaveText("Gross $967.40");
  const bar = page.getByTestId("s21-exposure-SOL-bar");
  await expect(bar.locator(".os-gauge__diff")).toHaveCount(0);
});

test("plan a hedge opens the planner for the asset", async ({ page }) => {
  await open(page, "default");
  const plan = page.getByTestId("s21-plan-SOL");
  await expect(plan).toHaveText("Plan a hedge");
  expect(await plan.evaluate((el) => (el as HTMLAnchorElement).getAttribute("href"))).toBe(`/s/${MULTISIG}/hedge?asset=SOL`);
  expect((await box(plan)).height).toBeGreaterThan(8);
  // The hit area is at least 44 px tall.
  const hit = await plan.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const a = getComputedStyle(el, "::after");
    return Math.max(r.height, parseFloat(a.height) || 0);
  });
  expect(hit).toBeGreaterThanOrEqual(44);
  await expect(page.getByTestId("s21-plan-USDC")).toHaveCount(0);
  await plan.click();
  await expect(page).toHaveURL(new RegExp(`/s/${MULTISIG}/hedge`));
});

test("concentration lists assets over 1% of NAV", async ({ page }) => {
  await open(page, "default");
  const rows = page.locator("[data-testid=s21-concentration] .os-meter");
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText("SOL");
  await expect(rows.nth(0)).toContainText("5.8%");
  await expect(rows.nth(1)).toContainText("94.2%");
  await expect(page.getByTestId("s21-concentration-review")).toHaveCount(0);
});

test("high concentration takes the review line", async ({ page }) => {
  await open(page, "high");
  const line = page.getByTestId("s21-concentration-review");
  await expect(line).toContainText("High concentration");
  await expect(line).toContainText("SOL");
});

test("a price gap is visible without changing the risk report or offering a disputed SOL estimate", async ({ page }) => {
  await open(page, "gap");
  const warning = page.getByTestId("price-warning");
  await expect(warning.locator("summary")).toContainText("SOL prices differ by 4.24%");
  await warning.locator("summary").click();
  await expect(warning).toContainText("CoinGecko");
  await expect(warning).toContainText("CoinMarketCap");
  await expect(warning).toContainText("$144.05");
  await expect(page.getByTestId("s21-exposure-SOL-units")).toHaveCount(0);
  await expect(page.getByTestId("s21-nav")).toHaveText("$16,587.43");
  await expect(page.getByTestId("s21-exposure-SOL-net")).toHaveText("+$474.03");
  expect(await noSideScroll(page)).toBe(true);
});

test("an old quote cannot appear as a current SOL amount", async ({ page }) => {
  await open(page, "expired");
  await expect(page.getByTestId("s21-coverage")).toContainText("out of date");
  await expect(page.getByTestId("price-check-SOL")).toHaveAttribute("data-status", "stale");
  await expect(page.getByTestId("s21-exposure-SOL-units")).toHaveCount(0);
});

test("missing prices are excluded, never merged by symbol", async ({ page }) => {
  await open(page, "partial");
  const mint = "4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf";
  await expect(page.getByTestId("s21-coverage")).toContainText("Partial valuation");
  const row = page.getByTestId("price-check-" + mint);
  await expect(row).toHaveAttribute("data-status", "missing");
  await expect(row.locator("summary")).not.toContainText("SOL");
  await row.locator("summary").click();
  await expect(row).toContainText(mint);
  await expect(page.getByTestId("price-check-SOL")).toHaveAttribute("data-status", "single");
  expect(await noSideScroll(page)).toBe(true);
});

test("a wholly unpriced treasury never looks like zero risk", async ({ page }) => {
  await open(page, "unpriced");
  await expect(page.getByTestId("s21-coverage")).toContainText("No dollar values available");
  await expect(page.getByTestId("s21-nav")).toHaveCount(0);
  await expect(page.getByTestId("s21-stress")).toHaveCount(0);
});

test("monthly spend: set, save, runway follows, survives a reload", async ({ page }) => {
  await open(page, "nospend");
  await expect(page.getByTestId("s21-runway-value")).toHaveText("—");
  const set = page.getByTestId("s21-spend-edit");
  await expect(set).toHaveText("Set spend");
  await set.click();
  const input = page.getByTestId("s21-spend-input");
  await expect(input).toBeFocused();
  const field = await box(page.locator(".s21-field"));
  expect(field.height, "input hit area").toBeGreaterThanOrEqual(44);
  await input.fill("4x0");
  await expect(page.getByTestId("s21-spend-save")).toBeDisabled();
  await input.fill("1900");
  await page.getByTestId("s21-spend-save").click();
  await expect(page.getByTestId("s21-runway-value")).toHaveText("8.0 months");
  await expect(page.getByTestId("s21-runway")).toContainText("at $1,900.00 a month");
  await expect(page.getByTestId("s21-spend-edit")).toHaveText("Edit");
  await page.goto(`${HARNESS}?state=nospend`);
  await expect(page.getByTestId("s21-runway-value")).toHaveText("8.0 months");
  // Editing again starts from the saved amount; Escape leaves it as it was.
  await page.getByTestId("s21-spend-edit").click();
  await expect(page.getByTestId("s21-spend-input")).toHaveValue("1900");
  await page.getByTestId("s21-spend-input").fill("100");
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("s21-runway-value")).toHaveText("8.0 months");
  // An empty amount clears the spend.
  await page.getByTestId("s21-spend-edit").click();
  await page.getByTestId("s21-spend-input").fill("");
  await page.getByTestId("s21-spend-save").click();
  await expect(page.getByTestId("s21-runway-value")).toHaveText("—");
});

test("runway is the risk package's: reserves over spend, rounded down to one place", async ({ page }) => {
  await open(page, "nospend");
  await page.getByTestId("s21-spend-edit").click();
  await page.getByTestId("s21-spend-input").fill("1999.99");
  await page.getByTestId("s21-spend-save").click();
  // 15230 / 1999.99 = 7.6150...: 7.6 months.
  await expect(page.getByTestId("s21-runway-value")).toHaveText("7.6 months");
  expect(compare("15230", "0")).toBe(1);
});

test("empty: no exposure says how it fills", async ({ page }) => {
  await open(page, "empty");
  const empty = page.getByTestId("s21-exposure-empty");
  await expect(empty).toContainText("No exposure yet");
  await expect(empty).toContainText("appear here");
  await expect(page.getByTestId("s21-stress")).toBeVisible();
});

test("loading draws the final layout without words", async ({ page }) => {
  await open(page, "loading");
  const skel = {
    exposure: await box(page.getByTestId("s21-exposure")),
    stress: await box(page.getByTestId("s21-stress")),
    metric: await box(page.locator(".s21-metric").first()),
  };
  await expect(page.locator(".s21-metrics")).toHaveAttribute("aria-busy", "true");
  await page.evaluate(() => window.__s21.release());
  await expect(page.locator(".s21-metrics")).not.toHaveAttribute("aria-busy", "true");
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  const done = {
    exposure: await box(page.getByTestId("s21-exposure")),
    stress: await box(page.getByTestId("s21-stress")),
    metric: await box(page.locator(".s21-metric").first()),
  };
  for (const k of ["exposure", "stress", "metric"] as const) {
    expect(Math.abs(done[k].y - skel[k].y), `${k} top`).toBeLessThanOrEqual(2);
    expect(Math.abs(done[k].height - skel[k].height), `${k} height`).toBeLessThanOrEqual(2);
  }
});

test("error: the read failed, with a way to try again", async ({ page }) => {
  await open(page, "default");
  await page.evaluate(() => window.__s21.failNow());
  const err = page.getByTestId("s21-error");
  await expect(err).toBeVisible();
  await expect(err).toContainText("Could not compute risk from the latest read.");
  // Stale: the last good values stay, with the time they are from.
  await expect(err).toContainText("Showing values from");
  await expect(page.getByTestId("s21-nav")).toHaveText("$16,587.43");
  await page.evaluate(() => window.__s21.recover());
  await page.getByTestId("s21-retry").click();
  await expect(err).toHaveCount(0);
});

test("error with nothing cached shows the layout and the error", async ({ page }) => {
  await open(page, "error");
  const err = page.getByTestId("s21-error");
  await expect(err).toBeVisible();
  await expect(err).not.toContainText("Showing values from");
  await expect(page.locator(".s21-metrics")).toHaveAttribute("aria-busy", "true");
  await page.evaluate(() => window.__s21.recover());
  await page.getByTestId("s21-retry").click();
  await expect(page.getByTestId("s21-nav")).toHaveText("$16,587.43");
  await expect(err).toHaveCount(0);
});

test("old read is marked old", async ({ page }) => {
  await open(page, "old");
  await expect(page.getByTestId("s21-old")).toContainText("5 min old");
});

test("watch-only reads the same screen", async ({ page }) => {
  await open(page, "watch");
  await expect(page.getByTestId("s21-nav")).toHaveText("$16,587.43");
  await expect(page.getByTestId("s21-plan-SOL")).toBeVisible();
  await expect(page.getByTestId("s21-stress")).toBeVisible();
});

test("a long figure fits its cell", async ({ page }) => {
  await open(page, "long");
  expect(await noSideScroll(page)).toBe(true);
  for (const id of ["nav", "reserves", "runway-value", "leverage", "venues-held"]) {
    expect(await oneLine(page.getByTestId(`s21-${id}`)), `${id} on one line`).toBe(true);
  }
  await expect(page.getByTestId("s21-nav")).toHaveText("$12,480,915.27");
});

test("320 px reflows without sideways scroll", async ({ page }, info) => {
  test.skip(info.project.name !== "phone-390", "a phone width");
  await page.setViewportSize({ width: 320, height: 700 });
  await open(page, "long");
  expect(await noSideScroll(page)).toBe(true);
  // The stress table scrolls inside its own box rather than the page.
  await expect(page.getByTestId("s21-stress")).toBeVisible();
});

test("every control is a hit area of at least 44 px", async ({ page }) => {
  await open(page, "default");
  const hits = await page.locator("[data-testid=s21] :is(button, a)").evaluateAll((els) =>
    els.map((el) => {
      const r = el.getBoundingClientRect();
      const a = getComputedStyle(el, "::after");
      const h = Math.max(r.height, a.content !== "none" ? parseFloat(a.height) || 0 : 0);
      return { name: el.textContent?.trim() ?? "", h };
    }),
  );
  for (const h of hits) expect(h.h, h.name).toBeGreaterThanOrEqual(44 - 0.5);
});

test("a missing primary price remains visible even if risk calculation fails", async ({ page }) => {
  await open(page, "missing-primary");
  await expect(page.getByTestId("s21-error")).toBeVisible();
  await expect(page.getByTestId("s21-coverage")).toContainText("no usable price");
  await expect(page.getByTestId("price-check-SOL")).toHaveAttribute("data-status", "missing");
  await expect(page.getByTestId("s21-exposure-SOL-units")).toHaveCount(0);
});

test("a future report is marked invalid and cannot produce a current SOL amount", async ({ page }) => {
  await open(page, "future");
  await expect(page.getByTestId("s21-old")).toContainText("Report time invalid");
  await expect(page.getByTestId("s21-exposure-SOL-units")).toHaveCount(0);
});
