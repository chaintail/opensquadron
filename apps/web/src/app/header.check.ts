/**
 * Shell header check: `node apps/web/src/app/header.check.ts [screenshot dir]`
 *
 * Starts the development server and loads the app in Chrome at 320, 390 and 1280 px, with no
 * identity and while watching an address. At every width the header is one line: on phones it is
 * layout.appbarHeight tall, every control sits inside the window and is at least 44 px tall, and
 * nothing scrolls sideways. Connection settings open from the identity sheet. Text is set in the
 * look's faces (OS Sans, OS Mono; Archivo draws only the word mark), both faces are loaded, and loading shifts no layout.
 */
import { spawn } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import type { Page } from "playwright-core";
import { tokens } from "@opensquadron/ui-tokens";

const WEB = fileURLToPath(new URL("../../", import.meta.url));
const VITE = fileURLToPath(new URL("../../../../node_modules/vite/bin/vite.js", import.meta.url));
const PORT = Number(process.env.SHELL_CHECK_PORT ?? 4327);
const WATCH_KEY = "SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf";
const shots = process.argv[2];
const base = `http://localhost:${PORT}`;
const failures: string[] = [];

function check(ok: boolean, name: string): void {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}`);
  if (!ok) failures.push(name);
}

async function serve(): Promise<() => void> {
  const p = spawn(process.execPath, [VITE, "--port", String(PORT), "--strictPort"], { cwd: WEB, stdio: "ignore" });
  for (let i = 0; i < 200; i++) {
    try {
      if ((await fetch(base)).ok) return () => p.kill();
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  p.kill();
  throw new Error(`the development server did not start on port ${PORT}`);
}

interface HeaderBox {
  height: number;
  lines: number;
  controls: { name: string; x: number; y: number; w: number; h: number }[];
  sideScroll: boolean;
}

async function measure(page: Page): Promise<HeaderBox> {
  return page.evaluate(() => {
    const header = document.querySelector("header")!;
    const hb = header.getBoundingClientRect();
    const controls = [...header.querySelectorAll<HTMLElement>("a, button")]
      .filter((el) => el.getClientRects().length > 0)
      .map((el) => {
        const r = el.getBoundingClientRect();
        return { name: el.getAttribute("aria-label") ?? el.textContent?.trim() ?? "", x: r.x, y: r.y, w: r.width, h: r.height };
      });
    // One line: every visible control's vertical centre lies within 2 px of the header's centre.
    const mid = hb.top + hb.height / 2;
    const centres = new Set(controls.map((c) => Math.round((c.y + c.h / 2 - mid) / 4)));
    return { height: hb.height, lines: centres.size, controls, sideScroll: document.documentElement.scrollWidth > window.innerWidth };
  });
}

async function fonts(page: Page): Promise<{ sans: string; mono: string; loaded: string[]; serif: number }> {
  return page.evaluate(() => {
    const loaded = [...document.fonts].filter((f) => f.status === "loaded").map((f) => f.family.replace(/"/g, ""));
    const first = (s: string) => s.split(",")[0]!.trim().replace(/"/g, "");
    const label = document.querySelector("[data-testid=identity-button]")!;
    const probe = document.createElement("span");
    probe.className = "os-t-mono";
    document.body.append(probe);
    const mono = first(getComputedStyle(probe).fontFamily);
    probe.remove();
    // Any rendered text whose family resolves to nothing of the look (a bare word such as "sans").
    let serif = 0;
    for (const el of document.querySelectorAll<HTMLElement>("body *")) {
      if (!el.childNodes.length || ![...el.childNodes].some((n) => n.nodeType === 3 && n.textContent!.trim())) continue;
      const fam = first(getComputedStyle(el).fontFamily);
      if (!["OS Sans", "OS Mono", "Archivo"].includes(fam)) serif++;
    }
    return { sans: first(getComputedStyle(label).fontFamily), mono, loaded, serif };
  });
}

async function layoutShift(page: Page): Promise<number> {
  return page.evaluate(
    () =>
      new Promise<number>((done) => {
        let total = 0;
        new PerformanceObserver((list) => {
          for (const e of list.getEntries() as (PerformanceEntry & { value: number; hadRecentInput: boolean })[]) if (!e.hadRecentInput) total += e.value;
        }).observe({ type: "layout-shift", buffered: true });
        setTimeout(() => done(total), 800);
      }),
  );
}

async function main(): Promise<void> {
  const stop = await serve();
  const browser = await chromium.launch({ executablePath: process.env.CHROME ?? "/usr/bin/google-chrome", args: ["--no-sandbox"] });
  try {
    for (const width of [320, 390, 1280]) {
      for (const mode of ["none", "watch"] as const) {
        const phone = width < tokens.layout.desktopMin;
        const context = await browser.newContext({ viewport: { width, height: phone ? 844 : 800 }, ...(phone ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}) });
        if (mode === "watch") await context.addInitScript((k) => localStorage.setItem("opensquadron.watch.v1", k), WATCH_KEY);
        const page = await context.newPage();
        await page.goto(`${base}/`);
        await page.getByTestId("identity-button").first().waitFor();
        const at = `${width} px ${mode === "none" ? "no identity" : "watching"}`;
        const box = await measure(page);
        if (shots) await page.screenshot({ path: join(shots, `header-${width}-${mode}.png`), clip: { x: 0, y: 0, width, height: phone ? 160 : 140 } });
        check(box.lines === 1, `${at}: header is one line (${box.lines})`);
        if (phone) check(Math.abs(box.height - tokens.layout.appbarHeight) <= 1, `${at}: app bar is ${tokens.layout.appbarHeight} px (${box.height})`);
        else check(box.height <= 64, `${at}: top row at most 64 px (${box.height})`);
        for (const c of box.controls) {
          check(c.x >= 0 && c.x + c.w <= width && c.h >= 44, `${at}: "${c.name}" inside the window and at least 44 px tall (${Math.round(c.x)}..${Math.round(c.x + c.w)}, ${c.h})`);
        }
        check(!box.sideScroll, `${at}: nothing scrolls sideways`);
        const f = await fonts(page).catch(() => ({ sans: "", mono: "", loaded: [] as string[], serif: -1 }));
        check(f.sans === "OS Sans" && f.mono === "OS Mono", `${at}: type roles resolve to OS Sans and OS Mono (${f.sans}, ${f.mono})`);
        check(f.loaded.includes("OS Sans") && f.loaded.includes("OS Mono"), `${at}: both faces loaded (${f.loaded.join(", ")})`);
        check(f.serif === 0, `${at}: no text outside the two faces (${f.serif})`);
        const shift = await layoutShift(page);
        check(shift === 0, `${at}: no layout shift while loading (${shift.toFixed(4)})`);
        if (mode === "watch") await sheets(page, at, width).catch((e: unknown) => check(false, `${at}: ${e instanceof Error ? e.message.split("\n")[0] : e}`));
        await context.close();
      }
    }
  } finally {
    await browser.close();
    stop();
  }
  if (failures.length > 0) {
    console.log(`FAIL ${failures.length} checks`);
    process.exitCode = 1;
  } else console.log("PASS");
}

/** Connection settings open from the identity sheet. */
async function sheets(page: Page, at: string, width: number): Promise<void> {
  await page.getByTestId("identity-button").first().click();
  const row = page.getByRole("button", { name: "Connection settings", exact: true });
  await row.waitFor({ timeout: 5000 });
  check(true, `${at}: Connection settings are in the identity sheet`);
  if (shots) {
    await page.waitForTimeout(400);
    await page.screenshot({ path: join(shots, `sheet-${width}.png`) });
  }
  await row.click();
  await page.getByLabel("Second RPC endpoint", { exact: true }).waitFor({ timeout: 5000 });
  check(true, `${at}: the connection form opens from the sheet`);
  if (shots) {
    await page.waitForTimeout(400);
    await page.screenshot({ path: join(shots, `connection-${width}.png`) });
  }
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
