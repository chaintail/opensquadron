/**
 * Renders S23 in every state the spec lists, at 1280 and 390 px.
 *
 *   node apps/web/src/features/policy/tests/capture.ts [directory]
 *
 * Writes `<id>-<frame>-day-<state>.png` for the spec's render set (docs/design/screens/cut23/S23-policy.md,
 * "Renders") to the directory, by default /tmp/claude-1000/opensquadron-shots/WEB-18. Starts its own
 * Vite dev server and drives Chrome (CHROME, default /usr/bin/google-chrome). The wallet is isolated to the offline test harness.
 */
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import type { Browser, Page } from "@playwright/test";

const WEB = fileURLToPath(new URL("../../../../", import.meta.url));
const VITE = fileURLToPath(new URL("../../../../../../node_modules/vite/bin/vite.js", import.meta.url));
const OUT = process.argv[2] ?? "/tmp/claude-1000/opensquadron-shots/WEB-18";
const PORT = 5323;
const BASE = `http://localhost:${PORT}/src/features/policy/tests/harness.html`;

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

async function open(browser: Browser, f: Frame, state: string, extra = ""): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: f.width, height: f.height }, deviceScaleFactor: f.scale, isMobile: f.width < 900, hasTouch: f.width < 900 });
  const page = await context.newPage();
  page.on("pageerror", (e) => console.error(`[${state} ${f.name}] page error: ${e.message}`));
  await page.route(url => url.hostname !== "localhost", route => route.abort());
  await page.goto(`${BASE}?state=${state}${extra}`);
  await page.getByTestId("s23").waitFor();
  return page;
}

async function settle(page: Page, state: string): Promise<void> {
  if (state === "error") await page.getByTestId("s23-error").waitFor();
  else if (state !== "loading") await page.locator('.s23:not([aria-busy="true"])').waitFor();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.waitForTimeout(350);
}

async function shot(page: Page, name: string, full = false): Promise<void> {
  await page.screenshot({ path: join(OUT, name), fullPage: full });
  console.log(name);
}

async function main(): Promise<void> {
  mkdirSync(OUT, { recursive: true });
  const stop = await serve();
  const browser = await chromium.launch({ executablePath: process.env.CHROME ?? "/usr/bin/google-chrome", args: ["--no-sandbox"] });
  try {
    for (const f of [DESKTOP, PHONE].filter((x) => !process.env.FRAME || x.name === process.env.FRAME)) {
      // States that need no interaction.
      for (const state of ["default", "allhold", "empty", "error", "loading", "watch", "nonmember", "pending", "expired", "wrongperm"]) {
        const page = await open(browser, f, state);
        await settle(page, state);
        await shot(page, `S23-${f.name}-day-${state}.png`, true);
        await page.context().close();
      }

      // Stale: the page read once, then the next read failed.
      {
        const page = await open(browser, f, "default");
        await settle(page, "default");
        await page.evaluate(() => window.__s23.failNow());
        await page.getByTestId("s23-error").waitFor();
        await page.waitForTimeout(300);
        await shot(page, `S23-${f.name}-day-stale.png`, true);
        await page.context().close();
      }

      // Edit, a field error, the sign sheet, signed.
      {
        const page = await open(browser, f, "default");
        await settle(page, "default");
        await page.getByTestId("s23-edit").click();
        await page.waitForTimeout(250);
        await shot(page, `S23-${f.name}-day-edit.png`, true);
        await page.getByTestId("s23-field-maxSingleAssetPct").fill("101");
        await page.getByTestId("s23-field-hedgeBand-SOL-min").fill("70");
        await page.getByTestId("s23-sign").click();
        await page.waitForTimeout(250);
        await shot(page, `S23-${f.name}-day-edit-error.png`, true);
        await page.getByTestId("s23-field-maxSingleAssetPct").fill("55");
        await page.getByTestId("s23-field-hedgeBand-SOL-min").fill("50");
        await page.getByTestId("s23-sign").click();
        const login = page.getByTestId("member-sign-hold");
        await page.locator('[data-testid="member-sign-hold"]:enabled').waitFor();
        await shot(page, `S23-${f.name}-day-sign-in.png`);
        await login.focus();
        await page.keyboard.down("Space");
        try {
          await page.getByTestId("member-sign-in").waitFor({ state: "detached" });
        } finally {
          await page.keyboard.up("Space");
        }
        await page.getByTestId("s23-sign").click();
        await page.locator('[data-testid="s23-hold"]:enabled').waitFor();
        await page.waitForTimeout(600);
        await shot(page, `S23-${f.name}-day-sign.png`);
        await page.getByTestId("s23-hold").scrollIntoViewIfNeeded();
        const box = (await page.getByTestId("s23-hold").boundingBox())!;
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await page.mouse.down();
        await page.waitForTimeout(550);
        await shot(page, `S23-${f.name}-day-sign-holding.png`);
        await page.waitForTimeout(900);
        await page.mouse.up();
        await page.getByTestId("s23-toast").waitFor();
        await page.waitForTimeout(400);
        await shot(page, `S23-${f.name}-day-signed.png`, true);
        await page.context().close();
      }

      // No policy yet: the create form.
      {
        const page = await open(browser, f, "empty");
        await settle(page, "empty");
        await page.getByTestId("s23-edit").click();
        await page.waitForTimeout(250);
        await shot(page, `S23-${f.name}-day-create.png`, true);
        await page.context().close();
      }
    }

    // 320 px reflow and font scale 1.3 at 390.
    {
      const page = await open(browser, NARROW, "default");
      await settle(page, "default");
      await shot(page, "S23-320-day-default.png", true);
      await page.context().close();
    }
    {
      const page = await open(browser, PHONE, "default");
      await settle(page, "default");
      await page.addStyleTag({ content: "html{font-size:130%}" });
      await page.waitForTimeout(300);
      await shot(page, "S23-390-day-scale130.png", true);
      await page.context().close();
    }
  } finally {
    await browser.close();
    stop();
  }
}

await main();
