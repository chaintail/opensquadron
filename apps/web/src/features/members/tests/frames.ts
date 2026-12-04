/**
 * Capture helpers shared by the S12 and S13 render scripts: a Vite dev server of this app, the
 * frames the specs name, and one screenshot of one state at one frame.
 */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import type { Browser, Page } from "@playwright/test";

export { chromium };
export type { Browser, Page };

const WEB = fileURLToPath(new URL("../../../../", import.meta.url));
const VITE = fileURLToPath(new URL("../../../../../../node_modules/vite/bin/vite.js", import.meta.url));

export interface Frame {
  name: string;
  width: number;
  height: number;
  scale: number;
}
export const DESKTOP: Frame = { name: "1280", width: 1280, height: 800, scale: 1 };
export const PHONE: Frame = { name: "390", width: 390, height: 844, scale: 2 };
export const NARROW: Frame = { name: "320", width: 320, height: 700, scale: 2 };

/** Starts Vite on a port and resolves with a stop function once `probe` answers. */
export async function serve(port: number, probe: string): Promise<() => void> {
  const p = spawn(process.execPath, [VITE, "--port", String(port), "--strictPort", "--bypass-lock"], { cwd: WEB, stdio: "ignore" });
  for (let i = 0; i < 300; i++) {
    try {
      if ((await fetch(`http://localhost:${port}${probe}`)).ok) return () => p.kill();
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  p.kill();
  throw new Error("vite did not start");
}

export async function shot(browser: Browser, base: string, f: Frame, state: string, files: string[], after?: (p: Page) => Promise<void>): Promise<void> {
  const context = await browser.newContext({ viewport: { width: f.width, height: f.height }, deviceScaleFactor: f.scale, isMobile: f.width < 900, hasTouch: f.width < 900 });
  const p = await context.newPage();
  await p.goto(`${base}?state=${state}`);
  await p.locator("[data-testid=s12], [data-testid=s13]").first().waitFor();
  if (state !== "loading") await p.locator("[aria-busy=true]").first().waitFor({ state: "detached" });
  await p.evaluate(() => document.fonts.ready.then(() => undefined));
  await p.waitForTimeout(300);
  if (after) await after(p);
  for (const file of files) await p.screenshot({ path: file });
  await context.close();
}

export const zoom = async (p: Page) => {
  await p.evaluate(() => {
    document.documentElement.style.zoom = "1.3";
  });
  await p.waitForTimeout(300);
};
