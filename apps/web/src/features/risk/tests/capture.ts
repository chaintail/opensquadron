/**
 * Renders S21 in every state the spec lists, at 1280 and 390 px (and 320 px).
 *
 *   node apps/web/src/features/risk/tests/capture.ts [all-states-dir]
 *
 * Writes the spec's web render set (docs/design/screens/cut1/S21-risk.md, "Renders") to ../renders/,
 * and every state at both widths to the given directory for review. Starts its own Vite dev server.
 * Night renders wait for the night palette in packages/ui-tokens; the Android renders belong to A-11.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import type { Browser, Page } from "@playwright/test";

const WEB = fileURLToPath(new URL("../../../../", import.meta.url));
const VITE = fileURLToPath(new URL("../../../../../../node_modules/vite/bin/vite.js", import.meta.url));
const RENDERS = fileURLToPath(new URL("../renders/", import.meta.url));
const ALL = process.argv[2] ?? join("/tmp/claude-1000/opensquadron-shots", "WEB-11");
const PORT = 5322;
const BASE = `http://localhost:${PORT}/src/features/risk/tests/harness.html`;
const CHROME = process.env.CHROME_PATH ?? (existsSync("/usr/bin/google-chrome") ? "/usr/bin/google-chrome" : undefined);

type Frame = { name: string; width: number; height: number; scale: number };
const DESKTOP: Frame = { name: "1280", width: 1280, height: 800, scale: 1 };
const PHONE: Frame = { name: "390", width: 390, height: 844, scale: 2 };
const NARROW: Frame = { name: "320", width: 320, height: 700, scale: 2 };

async function serve(): Promise<() => void> {
  const p = spawn(process.execPath, [VITE, "--port", String(PORT), "--strictPort", "--bypass-lock"], { cwd: WEB, stdio: "ignore" });
  for (let i = 0; i < 300; i++) {
    try {
      if ((await fetch(BASE)).ok) return () => p.kill();
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  p.kill();
  throw new Error("vite did not start");
}

async function page(browser: Browser, f: Frame): Promise<Page> {
  const context = await browser.newContext({ timezoneId: "UTC", locale: "en-US", colorScheme: "light", viewport: { width: f.width, height: f.height }, deviceScaleFactor: f.scale, isMobile: f.width < 900, hasTouch: f.width < 900 });
  return context.newPage();
}

async function settle(p: Page, state: string): Promise<void> {
  await p.getByTestId("s21").waitFor();
  if (state !== "loading" && state !== "error") await p.locator(".s21-metrics:not([aria-busy])").waitFor();
  await p.evaluate(() => document.fonts.ready.then(() => undefined));
  await p.waitForTimeout(300);
}

/** One state at one frame. `after` runs once the state has settled. */
async function shot(browser: Browser, f: Frame, state: string, files: string[], after?: (p: Page) => Promise<void>): Promise<void> {
  const p = await page(browser, f);
  await p.goto(`${BASE}?state=${state}`);
  await settle(p, state);
  if (after) await after(p);
  for (const file of files) await p.screenshot({ path: file, fullPage: true });
  await p.context().close();
}

const fail = async (p: Page) => {
  await p.evaluate(() => window.__s21.failNow());
  await p.getByTestId("s21-error").waitFor();
};
const zoom = async (p: Page) => {
  await p.evaluate(() => {
    document.documentElement.style.zoom = "1.3";
  });
  await p.waitForTimeout(300);
};
const editSpend = async (p: Page) => {
  await p.getByTestId("s21-spend-edit").click();
  await p.getByTestId("s21-spend-input").fill("1900");
  await p.waitForTimeout(200);
};

async function main(): Promise<void> {
  mkdirSync(RENDERS, { recursive: true });
  mkdirSync(ALL, { recursive: true });
  const stop = await serve();
  const browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox"] });
  try {
    const r = (name: string) => join(RENDERS, name);
    const a = (name: string) => join(ALL, name);
    await shot(browser, DESKTOP, "default", [r("S21-1280-day-default.png"), a("S21-1280-day-default.png")]);
    await shot(browser, PHONE, "default", [r("S21-390-day-default.png"), a("S21-390-day-default.png")]);
    await shot(browser, PHONE, "unhedged", [r("S21-390-day-unhedged.png"), a("S21-390-day-unhedged.png")]);
    await shot(browser, PHONE, "nospend", [r("S21-390-day-no-spend.png"), a("S21-390-day-no-spend.png")]);
    await shot(browser, PHONE, "nospend", [r("S21-390-day-edit-spend.png"), a("S21-390-day-edit-spend.png")], editSpend);
    await shot(browser, NARROW, "default", [r("S21-320-day-default.png"), a("S21-320-day-default.png")]);
    await shot(browser, PHONE, "default", [a("S21-390-day-scale130.png")], zoom);
    for (const state of ["fixture", "unhedged", "nospend", "empty", "high", "long", "old", "loading", "watch"]) {
      await shot(browser, PHONE, state, [a(`S21-390-day-${state}.png`)]);
      await shot(browser, DESKTOP, state, [a(`S21-1280-day-${state}.png`)]);
    }
    await shot(browser, NARROW, "long", [a("S21-320-day-long.png")]);
    await shot(browser, PHONE, "error", [a("S21-390-day-error.png")]);
    await shot(browser, DESKTOP, "error", [a("S21-1280-day-error.png")]);
    await shot(browser, PHONE, "default", [a("S21-390-day-stale.png")], fail);
    await shot(browser, DESKTOP, "default", [a("S21-1280-day-stale.png")], fail);
    await shot(browser, DESKTOP, "nospend", [a("S21-1280-day-edit-spend.png")], editSpend);
    console.log(`renders: ${RENDERS}\nall states: ${ALL}`);
  } finally {
    await browser.close();
    stop();
  }
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
