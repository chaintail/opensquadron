/**
 * Renders of every S20 state, named as the spec's "Renders" section names them. Runs only when
 * S20_SHOTS_DIR names a folder. The token fonts are added to the page as the shell will serve them
 * (the shell does not load them yet), so the renders compare with docs/design/reference.html.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { tokens } from "@opensquadron/ui-tokens";
import { injectWallet } from "./wallet.ts";

const DIR = process.env.S20_SHOTS_DIR;
const HARNESS = "/src/features/hedge/e2e/harness.html";
const MEMBER = "EZJDf8Rnm4bXgJvTLfwYWZvdfe6X3w46Xbx8Ghnbv7qL";
const OBSERVED_AT = 1796385600000;

test.skip(!DIR, "S20_SHOTS_DIR is not set");

const fontDir = join(dirname(createRequire(import.meta.url).resolve("@opensquadron/ui-tokens/package.json")), "fonts");
const face = (family: string, file: string, weight: string, stretch: string) =>
  `@font-face{font-family:"${family}";src:url(data:font/woff2;base64,${readFileSync(join(fontDir, file)).toString("base64")}) format("woff2");font-weight:${weight};font-stretch:${stretch}}`;
// Every face the tokens declare (`font.face`): OS Sans per weight, OS Mono, and Archivo for the word mark.
const FONTS = DIR
  ? Object.values(tokens.font.face)
      .flatMap((f) => Object.entries(f.files).map(([weight, file]) => face(f.name, `${file}.woff2`, weight.replace("-", " "), f.stretch)))
      .join("")
  : "";

async function open(page: Page, opts: { kase?: string; wallet?: boolean; holdSign?: boolean; ageMs?: number } = {}) {
  await page.route("**/*", route => new URL(route.request().url()).hostname === "localhost" ? route.continue() : route.abort());
  if (opts.wallet !== false) await injectWallet(page, MEMBER, opts.holdSign);
  await page.clock.install({ time: OBSERVED_AT + (opts.ageMs ?? 4000) });
  await page.goto(`${HARNESS}?pinClock${opts.kase ? `&case=${opts.kase}` : ""}`);
  await page.addStyleTag({ content: FONTS });
  await page.evaluate(() => document.fonts.ready);
  await expect(page.getByTestId("s20")).toBeVisible();
}

async function shot(page: Page, name: string, full = true) {
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(DIR!, name), fullPage: full });
}

const width = (page: Page) => page.viewportSize()!.width;

async function ratio(page: Page, value: number) {
  const input = page.getByTestId("s20-ratio-input");
  await input.fill(String(value));
  await input.press("ArrowLeft");
  await input.press("ArrowRight");
}

test("default", async ({ page }) => {
  await open(page);
  await expect(page.getByTestId("s20-result-liquidation")).toContainText("$");
  await shot(page, `S20-${width(page)}-day-default.png`);
  await shot(page, `S20-${width(page)}-day-default-fold.png`, false);
});

test("zero", async ({ page }) => {
  await open(page);
  await ratio(page, 1);
  await page.getByTestId("s20-ratio-input").press("ArrowLeft");
  await expect(page.getByTestId("s20-create")).toBeDisabled();
  await shot(page, `S20-${width(page)}-day-zero.png`);
});

test("what-if", async ({ page }) => {
  await open(page);
  await page.getByTestId("s20-exposure-edit").click();
  const input = page.getByLabel("SOL held, what-if amount");
  await input.fill("3.5");
  await input.press("Enter");
  await shot(page, `S20-${width(page)}-day-whatif.png`);
});

test("venues and price move", async ({ page }) => {
  await open(page);
  const move = page.getByLabel("SOL price move, percent");
  await move.fill("-50");
  await shot(page, `S20-${width(page)}-day-move-minus50.png`);
  await move.fill("50");
  await shot(page, `S20-${width(page)}-day-move-plus50.png`);
  await page.getByTestId("s20-venue-percolator").scrollIntoViewIfNeeded();
  await shot(page, `S20-${width(page)}-day-venues.png`, false);
});

test("leverage below the cap", async ({ page }) => {
  await open(page);
  await page.getByLabel("Lower leverage").click();
  await shot(page, `S20-${width(page)}-day-leverage.png`);
});

test("creating and created", async ({ page }) => {
  await open(page, { holdSign: true });
  await page.getByTestId("s20-create").click();
  const hold = page.getByTestId("s20-hold");
  await expect(hold).toBeEnabled();
  await shot(page, `S20-${width(page)}-day-sign.png`, false);
  await hold.hover();
  await page.mouse.down();
  await page.waitForTimeout(1500);
  await page.mouse.up();
  await expect(hold).toHaveText("Opening wallet");
  await shot(page, `S20-${width(page)}-day-creating.png`, false);
  await page.evaluate(() => (window as unknown as { __s20Release?: () => void }).__s20Release?.());
  await expect(page.getByTestId("perps-result")).toBeVisible();
  await shot(page, `S20-${width(page)}-day-created.png`, false);
});

test("refused", async ({ page }) => {
  await page.addInitScript(() => { (globalThis as { __s20FixtureChain?: unknown }).__s20FixtureChain = { raceIndex: true }; });
  await open(page);
  await page.getByTestId("s20-create").click();
  await expect(page.getByTestId("s20-sign-refused")).toBeVisible();
  await shot(page, `S20-${width(page)}-day-refused.png`, false);
});

test("dock", async ({ page }) => {
  test.skip(width(page) >= 900, "phones only");
  await open(page);
  await ratio(page, 45);
  await ratio(page, 50);
  await page.getByTestId("s20-price-move").scrollIntoViewIfNeeded();
  await expect(page.getByTestId("s20-dock")).toBeVisible();
  await shot(page, `S20-${width(page)}-day-dock.png`, false);
});

test("quote error", async ({ page }) => {
  await open(page, { kase: "stale" });
  await expect(page.getByTestId("s20-quote-error")).toBeVisible({ timeout: 15_000 });
  await shot(page, `S20-${width(page)}-day-error.png`);
});

test("load error", async ({ page }) => {
  await open(page, { kase: "error" });
  await expect(page.getByTestId("s20-error")).toBeVisible({ timeout: 15_000 });
  await shot(page, `S20-${width(page)}-day-loaderror.png`);
});

test("loading", async ({ page }) => {
  await open(page, { kase: "loading" });
  await shot(page, `S20-${width(page)}-day-loading.png`);
});

test("empty", async ({ page }) => {
  await open(page, { kase: "empty" });
  await expect(page.getByTestId("s20-empty")).toBeVisible();
  await shot(page, `S20-${width(page)}-day-empty.png`);
});

test("stale and watch-only", async ({ page }) => {
  await open(page, { wallet: false, ageMs: 125_000 });
  await expect(page.getByTestId("s20-price-source")).toContainText("old");
  await shot(page, `S20-${width(page)}-day-stale-watch.png`);
});

test("narrow", async ({ page }) => {
  test.skip(width(page) >= 900, "phones only");
  await page.setViewportSize({ width: 320, height: 700 });
  await open(page);
  await shot(page, "S20-320-day-default.png");
  // Text at 1.3 times: the 390 px layout drawn at 300 CSS px, the width it has after the scale.
  await page.setViewportSize({ width: 300, height: 649 });
  await shot(page, "S20-390-day-scale130.png");
});
