/**
 * Renders the /kit page in Chrome at 1280 and 390 px, checks the hold, the gate and the sheet by
 * hand-like input, and compares each full-page capture to kit/baseline.
 *
 *   node packages/ui-web/kit/shot.ts --check            exit 1 on a difference or a failed check
 *   node packages/ui-web/kit/shot.ts --update           write new baselines
 *   node packages/ui-web/kit/shot.ts --open             build the page and print its path
 *   options: --out <dir> (captures and diffs), --review (2x captures of every section)
 *
 * Chrome: $CHROME_PATH, else /usr/bin/google-chrome, else the browser Playwright installed.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium, type Browser, type Page } from "playwright-core";
import { buildKit, DEFAULT_OUT } from "./build.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const BASELINE = join(HERE, "baseline");

interface Frame {
  name: string;
  width: number;
  height: number;
  mobile: boolean;
}

const FRAMES: Frame[] = [
  { name: "1280", width: 1280, height: 800, mobile: false },
  { name: "390", width: 390, height: 844, mobile: true },
];

/** A pixel differs when a channel moves by more than this; a capture fails above MAX_RATIO of them. */
const CHANNEL = 40;
const MAX_RATIO = 0.002;

const args = process.argv.slice(2);
const has = (f: string) => args.includes(f);
const outIndex = args.indexOf("--out");
const outDir = outIndex >= 0 && args[outIndex + 1] ? resolve(args[outIndex + 1] as string) : DEFAULT_OUT;

async function open(browser: Browser, url: string, f: Frame, scale = 1): Promise<Page> {
  const context = await browser.newContext({
    viewport: { width: f.width, height: f.height },
    deviceScaleFactor: scale,
    isMobile: f.mobile,
    hasTouch: f.mobile,
    reducedMotion: "reduce",
    colorScheme: "light",
    timezoneId: "UTC",
    locale: "en-US",
  });
  const page = await context.newPage();
  await page.goto(url);
  await page.waitForSelector('[data-testid="kit"]');
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
  return page;
}

async function compare(page: Page, a: Buffer, b: Buffer): Promise<{ width: number; height: number; same: boolean; ratio: number; diff?: string }> {
  return page.evaluate(
    async ({ a, b, channel }) => {
      const load = (src: string) =>
        new Promise<HTMLImageElement>((ok, fail) => {
          const i = new Image();
          i.onload = () => ok(i);
          i.onerror = fail;
          i.src = src;
        });
      const [x, y] = await Promise.all([load(`data:image/png;base64,${a}`), load(`data:image/png;base64,${b}`)]);
      if (x.width !== y.width || x.height !== y.height) return { width: y.width, height: y.height, same: false, ratio: 1 };
      const c = document.createElement("canvas");
      c.width = x.width;
      c.height = x.height;
      const g = c.getContext("2d", { willReadFrequently: true });
      if (!g) return { width: x.width, height: x.height, same: false, ratio: 1 };
      g.drawImage(x, 0, 0);
      const p = g.getImageData(0, 0, c.width, c.height);
      g.clearRect(0, 0, c.width, c.height);
      g.drawImage(y, 0, 0);
      const q = g.getImageData(0, 0, c.width, c.height);
      const out = g.createImageData(c.width, c.height);
      let n = 0;
      for (let i = 0; i < p.data.length; i += 4) {
        const d = Math.max(Math.abs(p.data[i]! - q.data[i]!), Math.abs(p.data[i + 1]! - q.data[i + 1]!), Math.abs(p.data[i + 2]! - q.data[i + 2]!));
        const off = d > channel;
        if (off) n++;
        out.data[i] = off ? 255 : q.data[i]! * 0.25 + 191;
        out.data[i + 1] = off ? 0 : q.data[i + 1]! * 0.25 + 191;
        out.data[i + 2] = off ? 0 : q.data[i + 2]! * 0.25 + 191;
        out.data[i + 3] = 255;
      }
      g.putImageData(out, 0, 0);
      const ratio = n / (c.width * c.height);
      return { width: c.width, height: c.height, same: n === 0, ratio, diff: n ? c.toDataURL("image/png").split(",")[1] : undefined };
    },
    { a: a.toString("base64"), b: b.toString("base64"), channel: CHANNEL },
  );
}

type Check = { name: string; ok: boolean; detail?: string };

async function behaviour(page: Page, f: Frame): Promise<Check[]> {
  const out: Check[] = [];
  const add = (name: string, ok: boolean, detail?: string) => out.push({ name: `${f.name} ${name}`, ok, detail });
  const hold = page.locator('[data-testid="kit-hold"]');
  await hold.scrollIntoViewIfNeeded();
  const box = await hold.boundingBox();
  if (!box) {
    add("hold present", false);
    return out;
  }
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.waitForTimeout(300);
  add("hold: press shows Keep holding", (await hold.getAttribute("data-phase")) === "holding" && (await hold.innerText()).includes("Keep holding"));
  await page.mouse.up();
  await page.waitForTimeout(250);
  add("hold: early release returns", (await hold.getAttribute("data-phase")) === "idle" && (await hold.innerText()).includes("Hold to approve"));
  await page.mouse.down();
  await page.waitForTimeout(500);
  await page.mouse.move(cx, box.y - 60);
  await page.waitForTimeout(100);
  add("hold: pointer leaving cancels", (await hold.getAttribute("data-phase")) === "idle");
  await page.mouse.up();
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.waitForTimeout(1400);
  await page.mouse.up();
  add("hold: full hold completes", (await hold.getAttribute("data-phase")) === "done" && (await hold.innerText()).includes("Opening wallet"));

  const gateHold = page.locator('[data-testid="kit-gate-hold"]');
  add("gate: hold disabled until read", await gateHold.isDisabled());
  add("gate: label reads anyway", (await gateHold.innerText()).includes("Hold to approve anyway"));
  await page.locator('[data-testid="kit-gate-ack"]').check();
  add("gate: hold enabled after read", !(await gateHold.isDisabled()));
  await gateHold.focus();
  await page.keyboard.down("Space");
  await page.waitForTimeout(600);
  const midway = await gateHold.getAttribute("data-phase");
  await page.keyboard.up("Space");
  add("gate: Space held runs the long hold", midway === "holding");

  await page.locator('[data-testid="kit-open-sheet"]').click();
  await page.waitForTimeout(450);
  const sheet = page.locator('[data-testid="kit-sheet"]');
  add("sheet: opens as a modal", await sheet.evaluate((d) => (d as HTMLDialogElement).open && d.matches(":modal")));
  await page.keyboard.press("Escape");
  await page.waitForTimeout(400);
  add("sheet: Escape closes", !(await sheet.evaluate((d) => (d as HTMLDialogElement).open)));

  const small = await page.locator(".os-btn--small").first().evaluate((el) => {
    const r = el.getBoundingClientRect();
    const a = getComputedStyle(el, "::after");
    return { visible: r.height, hit: parseFloat(a.height) };
  });
  add("small button: hit area 44 px", small.hit >= 44, `${small.visible} px visible, ${small.hit} px hit`);
  return out;
}

async function main(): Promise<void> {
  const html = await buildKit(outDir);
  const url = pathToFileURL(html).href;
  if (has("--open")) {
    console.log(html);
    return;
  }
  const chrome = process.env.CHROME_PATH ?? (existsSync("/usr/bin/google-chrome") ? "/usr/bin/google-chrome" : undefined);
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  const update = has("--update");
  let failed = false;
  try {
    mkdirSync(outDir, { recursive: true });
    for (const f of FRAMES) {
      const page = await open(browser, url, f);
      const shot = await page.screenshot({ fullPage: true, animations: "disabled", caret: "hide" });
      const capture = join(outDir, `kit-${f.name}.png`);
      writeFileSync(capture, shot);
      const base = join(BASELINE, `kit-${f.name}.png`);
      if (update) {
        mkdirSync(BASELINE, { recursive: true });
        writeFileSync(base, shot);
        console.log(`UPDATED ${base}`);
      } else if (!existsSync(base)) {
        failed = true;
        console.log(`FAIL ${f.name}: no baseline at ${base}`);
      } else {
        const r = await compare(page, readFileSync(base), shot);
        const ok = r.ratio <= MAX_RATIO;
        if (!ok) failed = true;
        let note = "";
        if (r.diff) {
          const diff = join(outDir, `kit-${f.name}-diff.png`);
          writeFileSync(diff, Buffer.from(r.diff, "base64"));
          note = ` diff ${diff}`;
        }
        console.log(`${ok ? "PASS" : "FAIL"} ${f.name} px screenshot matches baseline: ${(r.ratio * 100).toFixed(3)}% pixels differ (limit ${(MAX_RATIO * 100).toFixed(1)}%), ${r.width}x${r.height}${note}`);
      }
      await page.context().close();

      if (has("--review")) {
        const rp = await open(browser, url, f, 2);
        await rp.addStyleTag({ content: ".k-bar{position:static}" });
        const secs = await rp.locator('section[data-testid^="kit-"]').all();
        for (const s of secs) {
          const id = await s.getAttribute("data-testid");
          await s.screenshot({ path: join(outDir, `review-${f.name}-${id}.png`), animations: "disabled", caret: "hide" });
        }
        await rp.context().close();
      }

      const bp = await open(browser, url, f);
      for (const c of await behaviour(bp, f)) {
        if (!c.ok) failed = true;
        console.log(`${c.ok ? "PASS" : "FAIL"} ${c.name}${c.detail ? ` (${c.detail})` : ""}`);
      }
      await bp.context().close();
    }
  } finally {
    await browser.close();
  }
  console.log(`captures in ${outDir}`);
  if (failed && !update) process.exitCode = 1;
}

await main();
