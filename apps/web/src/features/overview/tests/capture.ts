/**
 * Renders S05 in every state the spec lists, plus the reference pair.
 *
 *   node apps/web/src/features/overview/tests/capture.ts [all-states-dir]
 *
 * Writes the spec's render set (docs/design/screens/cut1/S05-overview.md, "Renders") to
 * ../renders/, and every state at 1280 and 390 px to the given directory for review. Starts its
 * own Vite dev server. Night renders wait for the night palette in packages/ui-tokens.
 */
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "@playwright/test";
import type { Browser, Page } from "@playwright/test";

const WEB = fileURLToPath(new URL("../../../../", import.meta.url));
const VITE = fileURLToPath(new URL("../../../../../../node_modules/vite/bin/vite.js", import.meta.url));
const REFERENCE = fileURLToPath(new URL("../../../../../../docs/design/reference.html", import.meta.url));
const RENDERS = fileURLToPath(new URL("../renders/", import.meta.url));
const ALL = process.argv[2] ?? join(tmpdir(), "opensquadron-shots", "WEB-04");
const PORT = 5319;
const BASE = `http://localhost:${PORT}/src/features/overview/tests/harness.html`;

type Frame = { name: string; width: number; height: number; scale: number };
const DESKTOP: Frame = { name: "1280", width: 1280, height: 800, scale: 1 };
const PHONE: Frame = { name: "390", width: 390, height: 844, scale: 2 };
const NARROW: Frame = { name: "320", width: 320, height: 700, scale: 2 };
const A360: Frame = { name: "a360", width: 360, height: 800, scale: 3 };
const A412: Frame = { name: "a412", width: 412, height: 915, scale: 2.625 };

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

type Theme = "day" | "night";

async function page(browser: Browser, f: Frame, theme: Theme = "day", reducedMotion?: "reduce"): Promise<Page> {
  const context = await browser.newContext({
    viewport: { width: f.width, height: f.height },
    deviceScaleFactor: f.scale,
    isMobile: f.width < 1100,
    hasTouch: f.width < 1100,
    colorScheme: theme === "day" ? "light" : "dark",
    reducedMotion,
  });
  return context.newPage();
}

async function settle(p: Page, state: string): Promise<void> {
  await p.getByTestId("s05").waitFor();
  if (state !== "loading") {
    await p.locator(".s05-hero:not([aria-busy])").waitFor();
    await p.locator(".s05-needs:not([aria-busy])").waitFor();
    if (state !== "watch") await p.getByRole("heading", { name: "Needs you" }).waitFor();
  }
  await p.evaluate(() => document.fonts.ready.then(() => undefined));
  await p.waitForTimeout(300);
}

/** One state at one frame. `after` runs once the state has settled. */
async function shot(browser: Browser, f: Frame, state: string, files: string[], after?: (p: Page) => Promise<void>, theme: Theme = "day"): Promise<void> {
  const p = await page(browser, f, theme);
  await p.goto(`${BASE}?state=${state}`);
  await settle(p, state);
  if (after) await after(p);
  for (const file of files) await p.screenshot({ path: file });
  await p.context().close();
}

async function reference(browser: Browser, f: Frame, file: string, theme: Theme = "day"): Promise<void> {
  const p = await page(browser, f, theme, "reduce");
  await p.goto(`${pathToFileURL(REFERENCE).href}?frame=s05&theme=${theme}&w=${f.width}`);
  await p.evaluate(() => document.fonts.ready.then(() => undefined));
  await p.waitForTimeout(300);
  await p.screenshot({ path: file });
  await p.context().close();
}

/** Old (reference) beside new at each width, on one sheet. */
async function pairs(browser: Browser, file: string): Promise<void> {
  const img = (name: string) => `data:image/png;base64,${readFileSync(join(RENDERS, name)).toString("base64")}`;
  const html = `<!doctype html><body style="margin:0;padding:24px">
    <div style="display:flex;gap:24px;align-items:flex-start">
      <figure style="margin:0"><figcaption>Reference 1280</figcaption><img src="${img("ref-S05-1280-day.png")}" width="640"></figure>
      <figure style="margin:0"><figcaption>Build 1280</figcaption><img src="${img("S05-1280-day-default.png")}" width="640"></figure>
    </div>
    <div style="display:flex;gap:24px;align-items:flex-start;margin-top:24px">
      <figure style="margin:0"><figcaption>Reference 390</figcaption><img src="${img("ref-S05-390-day.png")}" width="390"></figure>
      <figure style="margin:0"><figcaption>Build 390</figcaption><img src="${img("S05-390-day-default.png")}" width="390"></figure>
    </div></body>`;
  const p = await browser.newPage({ viewport: { width: 1352, height: 800 } });
  await p.setContent(html);
  await p.waitForLoadState("load");
  await p.screenshot({ path: file, fullPage: true });
  await p.close();
}

const fail = async (p: Page) => {
  await p.evaluate(() => window.__s05.failNow());
  await p.getByTestId("s05-error").waitFor();
};
const zoom = async (p: Page) => {
  await p.evaluate(() => {
    document.documentElement.style.zoom = "1.3";
  });
  await p.waitForTimeout(300);
};

async function main(): Promise<void> {
  mkdirSync(RENDERS, { recursive: true });
  mkdirSync(ALL, { recursive: true });
  const stop = await serve();
  const browser = await chromium.launch();
  try {
    const r = (name: string) => join(RENDERS, name);
    const a = (name: string) => join(ALL, name);
    await reference(browser, DESKTOP, r("ref-S05-1280-day.png"), "day");
    await reference(browser, PHONE, r("ref-S05-390-day.png"), "day");
    await shot(browser, DESKTOP, "default", [r("S05-1280-day-default.png"), a("S05-1280-day-default.png")], undefined, "day");
    await shot(browser, DESKTOP, "default", [r("S05-1280-night-default.png"), a("S05-1280-night-default.png")], undefined, "night");
    await shot(browser, PHONE, "default", [r("S05-390-day-default.png"), a("S05-390-day-default.png")], undefined, "day");
    await shot(browser, PHONE, "default", [r("S05-390-night-default.png"), a("S05-390-night-default.png")], undefined, "night");
    for (const state of ["loading", "cached", "empty", "watch", "health", "many"]) {
      await shot(browser, PHONE, state, [state === "health" || state === "many" ? a(`S05-390-day-${state}.png`) : r(`S05-390-day-${state}.png`), a(`S05-390-day-${state}.png`)]);
      await shot(browser, DESKTOP, state, [a(`S05-1280-day-${state}.png`)]);
    }
    await shot(browser, PHONE, "default", [r("S05-390-day-error.png"), a("S05-390-day-error.png")], fail);
    await shot(browser, DESKTOP, "default", [a("S05-1280-day-error.png")], fail);
    await shot(browser, NARROW, "long", [r("S05-320-day-long.png"), a("S05-320-day-long.png")], undefined, "day");
    await shot(browser, NARROW, "long", [a("S05-320-night-long.png")], undefined, "night");
    await shot(browser, PHONE, "long", [a("S05-390-day-long.png")]);
    await shot(browser, DESKTOP, "long", [a("S05-1280-day-long.png")]);
    await shot(browser, PHONE, "default", [r("S05-390-day-scale130.png"), a("S05-390-day-scale130.png")], zoom);
    await shot(browser, A360, "default", [r("S05-a360-day-default.png"), a("S05-a360-day-default.png")], undefined, "day");
    await shot(browser, A360, "default", [r("S05-a360-night-default.png"), a("S05-a360-night-default.png")], undefined, "night");
    await shot(browser, A412, "default", [r("S05-a412-day-default.png"), a("S05-a412-day-default.png")]);
    await shot(browser, A360, "default", [r("S05-a360-day-scale130.png"), a("S05-a360-day-scale130.png")], zoom);
    await shot(browser, PHONE, "default", [a("S05-390-day-vault-sheet.png")], async (p) => {
      await p.getByTestId("s05-vault-select").click();
      await p.getByRole("dialog", { name: "Choose vault" }).waitFor();
      await p.waitForTimeout(500);
    });
    await pairs(browser, r("S05-pairs.png"));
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
