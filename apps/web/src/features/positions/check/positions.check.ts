/**
 * S19 browser check on the local data set:
 *   node apps/web/src/features/positions/check/positions.check.ts [screenshot dir]
 *
 * Starts the development server, opens every S19 state at 1280 x 800, 390 x 844 and 320 x 844, checks
 * the numeric targets of the spec, the states, and that "Close" builds a proposal whose instructions
 * decode on the page to exactly one `perp.close` of that position. Writes the renders the spec names
 * when a directory is given. Exits 1 on the first failed check.
 */
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import type { Browser, Page } from "@playwright/test";
import { FIXTURE_OBSERVED_AT } from "../../../data/fixture/index.ts";
import type { StateName } from "./states.ts";
import { injectWallet } from "../../hedge/e2e/wallet.ts";

const WEB = fileURLToPath(new URL("../../../../", import.meta.url));
const VITE = fileURLToPath(new URL("../../../../../../node_modules/vite/bin/vite.js", import.meta.url));
const PORT = 4331;
const CHROME = process.env.CHROME_PATH ?? "/usr/bin/google-chrome";
/** A member of the local data set's squadron that can propose and vote. */
const MEMBER = "EZJDf8Rnm4bXgJvTLfwYWZvdfe6X3w46Xbx8Ghnbv7qL";
const shots = process.argv[2];
if (shots) mkdirSync(shots, { recursive: true });

const results: { name: string; ok: boolean; detail?: string }[] = [];
function check(name: string, ok: boolean, detail?: string): void {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? `: ${detail}` : ""}`);
}

async function serve(): Promise<() => void> {
  const p = spawn(process.execPath, [VITE, "--port", String(PORT), "--strictPort"], { cwd: WEB, stdio: "ignore" });
  for (let i = 0; i < 200; i++) {
    try {
      const r = await fetch(`http://localhost:${PORT}/src/features/positions/check/index.html`);
      if (r.ok) return () => p.kill();
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  p.kill();
  throw new Error("vite did not start");
}

async function open(browser: Browser, state: StateName, width: number, height: number, opts: { scale?: number; ageMs?: number; close?: string; wallet?: string } = {}): Promise<Page> {
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 2 });
  await page.route("**/*", route => new URL(route.request().url()).hostname === "localhost" ? route.continue() : route.abort());
  if (opts.wallet) await injectWallet(page, opts.wallet);
  await page.clock.setFixedTime(new Date(FIXTURE_OBSERVED_AT + (opts.ageMs ?? 4000)));
  await page.goto(`http://localhost:${PORT}/src/features/positions/check/index.html?state=${state}${opts.close ? `&close=${opts.close}` : ""}`);
  await page.getByTestId("s19").waitFor();
  if (opts.scale) await page.addStyleTag({ content: `html{zoom:${opts.scale}}` });
  if (state !== "loading") await page.waitForFunction(() => !document.querySelector('[data-testid="s19"][aria-busy="true"]'));
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(150);
  return page;
}

async function shot(page: Page, name: string): Promise<void> {
  if (shots) await page.screenshot({ path: join(shots, name), fullPage: true });
}

async function top(page: Page, testId: string): Promise<number> {
  const box = await page.getByTestId(testId).first().boundingBox();
  if (!box) throw new Error(`${testId} has no box`);
  return box.y;
}

/** Visible box and hit box (the kit's ::after) of a button. */
async function hit(page: Page, testId: string): Promise<{ h: number; hit: number }> {
  return page.getByTestId(testId).evaluate((el) => {
    const r = el.getBoundingClientRect();
    const a = getComputedStyle(el, "::after");
    const ah = a.content !== "none" && a.height.endsWith("px") ? Number.parseFloat(a.height) : 0;
    return { h: r.height, hit: Math.max(r.height, ah) };
  });
}

async function overflowX(page: Page): Promise<number> {
  return page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
}

/**
 * Every element in the screen whose text is wider than its box. Rows holding an icon button may
 * overflow by the 2 px of the kit's 44 px hit area, which draws nothing.
 */
async function clipped(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    [...document.querySelectorAll('[data-testid="s19"] *')]
      .filter((el) => el.children.length === 0 && (el as HTMLElement).getClientRects().length > 0 && !el.closest(".os-sr") && (el as HTMLElement).scrollWidth > (el as HTMLElement).clientWidth + 1 && getComputedStyle(el).overflow !== "visible")
      .concat([...document.querySelectorAll(".s19-facts dd, .s19-metric dd, .s19-owner, .s19-card__top")].filter((el) => (el as HTMLElement).scrollWidth > (el as HTMLElement).clientWidth + 2))
      .map((el) => `${(el.textContent ?? "").slice(0, 30)} +${(el as HTMLElement).scrollWidth - (el as HTMLElement).clientWidth}`),
  );
}

async function closeBuilds(page: Page, wide: boolean): Promise<void> {
  const row = page.locator('[data-testid^="s19-row-"]').filter({ has: page.locator('[data-testid^="s19-close-"]') }).first();
  const rowId = (await row.getAttribute("data-testid"))!;
  const account = rowId.slice("s19-row-".length);
  const btn = page.getByTestId(`s19-close-${account}`);
  const size = await hit(page, `s19-close-${account}`);
  check(`${wide ? 1280 : 390} Close hit area at least 44 px`, size.hit >= 44, `${size.h} px visible, ${size.hit} px hit`);
  await btn.click();
  const sheet = page.getByTestId("s19-close-sheet");
  await sheet.locator(".s19-sheet").waitFor({ timeout: 10000 });
  await page.waitForTimeout(600); // the sheet's enter, so the render shows it at rest
  const kind = await sheet.locator(".s19-sheet").getAttribute("data-kind");
  const decodedAccount = await sheet.locator(".s19-sheet").getAttribute("data-account");
  const heading = (await sheet.textContent()) ?? "";
  check(`${wide ? 1280 : 390} Close builds a proposal that decodes to perp.close`, kind === "perp.close" && decodedAccount === account, `${kind} on ${decodedAccount}`);
  check(`${wide ? 1280 : 390} sheet names the close from the wording table`, /Close a short SOL position/.test(heading), heading.slice(0, 80));
}

const stop = await serve();
const browser = await chromium.launch({ executablePath: CHROME });
try {
  // ---- default, both widths ----
  // Onyx tokens: layout.topBar is 72 px (was 60 px, +0.015 of 800 px) and type.pageTitle desktop is 32 px (+0.015).
  for (const [w, h, maxMetric, maxRow] of [[1280, 800, 0.25, 0.42], [390, 844, 0.21, 0.5]] as const) {
    const page = await open(browser, "default", w, h);
    await shot(page, `S19-${w}-day-default.png`);
    const metric = (await top(page, "s19-equity-jupiter")) / h;
    const row = (await top(page, "s19-venue-jupiter")) / h;
    const firstRow = (await page.locator('[data-testid^="s19-row-"]').first().boundingBox())!.y / h;
    check(`${w} metric row top`, metric <= maxMetric + 0.01, `${metric.toFixed(3)} of window height, target at most ${maxMetric}`);
    check(`${w} first position top`, firstRow <= maxRow + 0.01, `${firstRow.toFixed(3)}, target at most ${maxRow} (venue ${row.toFixed(3)})`);
    check(`${w} no sideways scroll`, (await overflowX(page)) <= 0);
    const owner = await page.locator('[data-testid$="-owner"]').first().evaluate((el) => el.getClientRects().length > 0 && getComputedStyle(el).whiteSpace);
    check(`${w} owner line present`, owner !== false);
    const health = await page.locator('[data-testid$="-health"]').first().evaluate((el) => el.getBoundingClientRect().width);
    const card = await page.locator('[data-testid^="s19-row-"]').first().evaluate((el) => el.getBoundingClientRect().width);
    check(`${w} health bar width`, w === 1280 ? Math.abs(health - 120) <= 2 : health >= card - 2 * 16 - 2 - 2, `${health.toFixed(0)} px${w === 1280 ? ", target 120" : `, card ${card.toFixed(0)}`}`);
    const metricsPerRow = await page.locator(".s19-metric").evaluateAll((els) => new Set(els.map((e) => Math.round(e.getBoundingClientRect().y))).size);
    check(`${w} metric cells per row`, metricsPerRow === (w === 1280 ? 1 : 2), `${metricsPerRow} rows of cells`);
    check(`${w} nothing clipped`, (await clipped(page)).length === 0, (await clipped(page)).join(" | "));
    await closeBuilds(page, w === 1280);
    await shot(page, `S19-${w}-day-close.png`);
    await page.close();
  }

  // ---- a close that stops after the hold: the reason stands where the hold was ----
  for (const [w, h] of [[1280, 800], [390, 844]] as const) {
    for (const stopKind of ["refused", "endpoints", "error"] as const) {
      const page = await open(browser, "default", w, h, { close: stopKind, wallet: MEMBER });
      const row = page.locator('[data-testid^="s19-row-"]').filter({ has: page.locator('button[data-testid^="s19-close-"]') }).first();
      const account = (await row.getAttribute("data-testid"))!.slice("s19-row-".length);
      await page.getByTestId(`s19-close-${account}`).click();
      const sheet = page.getByTestId("s19-close-sheet");
      const hold = sheet.getByTestId("s19-close-hold");
      await hold.waitFor({ timeout: 10000 });
      await page.waitForTimeout(600);
      await hold.hover();
      await page.mouse.down();
      await page.waitForTimeout(1500);
      await page.mouse.up();
      const note = sheet.getByTestId("s19-close-failure");
      await note.waitFor({ timeout: 10000 });
      const text = (await note.textContent()) ?? "";
      const holds = await sheet.getByTestId("s19-close-hold").count();
      if (stopKind === "refused") check(`${w} a refused close says why and offers nothing to sign`, text.includes("different transaction index") && text.includes("Nothing to sign.") && holds === 0, text);
      if (stopKind === "endpoints") check(`${w} endpoints that disagree stop the close`, text.includes("Endpoints disagree. Nothing to sign.") && holds === 0, text);
      if (stopKind === "error") check(`${w} a failed close requires a fresh review`, text.includes("cannot sign") && holds === 0, text);
      check(`${w} ${stopKind} no sideways scroll`, (await overflowX(page)) <= 0);
      await shot(page, `S19-${w}-day-close-${stopKind}.png`);
      await page.close();
    }
  }

  // ---- states at 390 ----
  for (const state of ["pending", "closing", "refund", "review", "stop", "empty", "loading", "error", "stale", "percolator", "watch"] as const) {
    const page = await open(browser, state, 390, 844, { ageMs: state === "stale" ? 125000 : 4000 });
    await shot(page, `S19-390-day-${state}.png`);
    const text = (await page.getByTestId("s19").textContent()) ?? "";
    const closes = await page.locator('button[data-testid^="s19-close-"]').count();
    switch (state) {
      case "pending":
        check("pending open shows the keeper wait and no close", text.includes("Waiting for keeper") && closes === 1);
        break;
      case "closing":
        check("closing keeps the position, waits for the keeper, offers no second close", text.includes("Waiting for keeper") && closes === 0 && /\$483\.70/.test(text));
        break;
      case "refund":
        check("refund pending shows its chip", text.includes("Refund pending"));
        break;
      case "review":
      case "stop": {
        const cls = await page.locator('[data-testid$="-health"]').first().getAttribute("class");
        check(`health in ${state}`, cls?.includes(`os-gauge--${state}`) === true, cls ?? "");
        break;
      }
      case "empty":
        check("empty says what shows here and offers the planner", text.includes("No open positions") && text.includes("Hedges you open from the planner show here.") && text.includes("Hedge planner"));
        break;
      case "loading": {
        const skel = await page.locator(".s19-skel").count();
        check("loading draws the final layout as a skeleton", skel === 1 && (await page.getByTestId("s19").getAttribute("aria-busy")) === "true");
        break;
      }
      case "error":
        check("error says what failed with a retry", text.includes("Could not read positions from Jupiter Perps.") && text.includes("Try again"));
        break;
      case "stale":
        check("stale mark turns its source chip to old", /Jupiter\s2\smin\sold/.test(text.replace(/ /g, " ")), text.match(/Jupiter[^A-Z]*/)?.[0]);
        break;
      case "percolator":
        check("Percolator section with Experimental", (await page.getByTestId("s19-venue-percolator").textContent())?.includes("Experimental") === true);
        break;
      case "watch":
        check("watch-only hides Close and keeps the explorer", closes === 0 && (await page.locator('[data-testid^="s19-explorer-"]').count()) > 0);
        break;
    }
    check(`${state} no sideways scroll at 390`, (await overflowX(page)) <= 0);
    await page.close();
  }

  // ---- loading at 1280, 320 px reflow, font scale 1.3, desktop states ----
  for (const state of ["loading", "percolator", "empty", "error"] as const) {
    const page = await open(browser, state, 1280, 800);
    await shot(page, `S19-1280-day-${state}.png`);
    const scroll = await page.locator(".os-table-wrap").evaluateAll((els) => Math.max(0, ...els.map((e) => e.scrollWidth - e.clientWidth)));
    check(`1280 ${state} table fits without scrolling sideways`, scroll <= 0, `${scroll} px`);
    await page.close();
  }
  {
    const page = await open(browser, "percolator", 320, 844);
    await shot(page, "S19-320-day-default.png");
    check("320 no sideways scroll", (await overflowX(page)) <= 0, `${await overflowX(page)} px`);
    check("320 nothing clipped", (await clipped(page)).length === 0, (await clipped(page)).join(" | "));
    await page.close();
  }
  {
    const page = await open(browser, "pending", 390, 844, { scale: 1.3 });
    await shot(page, "S19-390-day-scale130.png");
    check("font scale 1.3 no sideways scroll", (await overflowX(page)) <= 0, `${await overflowX(page)} px`);
    check("font scale 1.3 nothing clipped", (await clipped(page)).length === 0, (await clipped(page)).join(" | "));
    await page.close();
  }
} finally {
  await browser.close();
  stop();
}
const failed = results.filter((r) => !r.ok);
console.log(`${results.length - failed.length} of ${results.length} checks passed`);
process.exit(failed.length === 0 ? 0 : 1);
