/**
 * Renders the two /kit pages (`kit`, and `parts` at /kit#parts) in Chrome at 1280 and 390 px, checks
 * the hold, the gate, the sheet, the tape, the new holds, the skeleton and the toast by hand-like
 * input, and compares each full-page capture to kit/baseline/<page>-<width>-<theme>.png, day and night.
 *
 *   node packages/ui-web/kit/shot.ts --check            exit 1 on a difference or a failed check
 *   node packages/ui-web/kit/shot.ts --update           write baselines that changed; same-pixel ones stay as they are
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
  scheme: "light" | "dark";
}

/** Every width in both palettes: day follows a light system setting, night a dark one. */
const FRAMES: Frame[] = [
  { name: "1280-day", width: 1280, height: 800, mobile: false, scheme: "light" },
  { name: "1280-night", width: 1280, height: 800, mobile: false, scheme: "dark" },
  { name: "390-day", width: 390, height: 844, mobile: true, scheme: "light" },
  { name: "390-night", width: 390, height: 844, mobile: true, scheme: "dark" },
];

interface KitPage {
  name: string;
  hash: string;
  ready: string;
}

/** Each page has its own baselines (kit-<width>-<theme>.png, parts-<width>-<theme>.png). */
const PAGES: KitPage[] = [
  { name: "kit", hash: "", ready: '[data-testid="kit"]' },
  { name: "parts", hash: "#parts", ready: '[data-testid="kit-parts"]' },
];

/** A pixel differs when a channel moves by more than this; a capture fails above MAX_RATIO of them. */
const CHANNEL = 40;
const MAX_RATIO = 0.002;

const args = process.argv.slice(2);
const has = (f: string) => args.includes(f);
const outIndex = args.indexOf("--out");
const outDir = outIndex >= 0 && args[outIndex + 1] ? resolve(args[outIndex + 1] as string) : DEFAULT_OUT;

async function open(browser: Browser, url: string, f: Frame, scale = 1, ready = '[data-testid="kit"]'): Promise<Page> {
  const context = await browser.newContext({
    viewport: { width: f.width, height: f.height },
    deviceScaleFactor: scale,
    isMobile: f.mobile,
    hasTouch: f.mobile,
    reducedMotion: "reduce",
    colorScheme: f.scheme,
    timezoneId: "UTC",
    locale: "en-US",
  });
  const page = await context.newPage();
  await page.goto(url);
  await page.waitForSelector(ready);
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

  const small = await page.locator(".os-btn--small").first().evaluate((el) => el.getBoundingClientRect().height);
  add("small button: 48 px target", small >= 48, `${small} px`);
  const ibtn = await page.locator(".os-iconbtn").first().evaluate((el) => el.getBoundingClientRect().width);
  add("icon button: 48 px", Math.abs(ibtn - 48) < 0.5, `${ibtn} px`);
  return out;
}

async function partsBehaviour(page: Page, f: Frame): Promise<Check[]> {
  const out: Check[] = [];
  const add = (name: string, ok: boolean, detail?: string) => out.push({ name: `${f.name} parts ${name}`, ok, detail });

  const tape = page.locator('[data-testid="parts-tape"]');
  const input = page.locator('[data-testid="parts-tape-input"]');
  await tape.scrollIntoViewIfNeeded();
  const tb = await tape.boundingBox();
  if (!tb) {
    add("tape present", false);
    return out;
  }
  add("tape: hit area at least 44 px", tb.height >= 44, `${tb.height} px`);
  await page.mouse.move(tb.x + tb.width * 0.632, tb.y + tb.height / 2);
  await page.mouse.down();
  await page.mouse.move(tb.x + tb.width * 0.637, tb.y + tb.height / 2);
  await page.mouse.up();
  await page.waitForTimeout(300);
  const settled = Number(await tape.getAttribute("data-value"));
  const left = await page.locator('[data-testid="parts-tape"] .os-tape__mk').evaluate((el) => (el as HTMLElement).style.left);
  add("tape: release settles to a 5% detent", settled !== 50 && settled % 5 === 0 && left === `${settled}%`, `${settled}%, marker at ${left}`);
  await input.focus();
  await page.keyboard.press("ArrowRight");
  await page.waitForTimeout(100);
  const stepped = Number(await tape.getAttribute("data-value"));
  add("tape: an arrow key moves one step and never snaps", stepped === settled + 1, `${settled}% to ${stepped}%`);

  const exec = page.locator('[data-testid="parts-hold-exec"]');
  await exec.scrollIntoViewIfNeeded();
  const eb = await exec.boundingBox();
  if (eb) {
    await page.mouse.move(eb.x + eb.width / 2, eb.y + eb.height / 2);
    await page.mouse.down();
    await page.waitForTimeout(1400);
    await page.mouse.up();
    add("execute hold: full hold completes", (await exec.getAttribute("data-phase")) === "done" && (await exec.innerText()).includes("Opening wallet"));
  } else add("execute hold present", false);

  const cancel = page.locator('[data-testid="parts-hold-cancel"]');
  await cancel.scrollIntoViewIfNeeded();
  const cb = await cancel.boundingBox();
  if (cb) {
    await page.mouse.move(cb.x + cb.width / 2, cb.y + cb.height / 2);
    await page.mouse.down();
    await page.waitForTimeout(300);
    const midway = await cancel.getAttribute("data-phase");
    await page.mouse.up();
    await page.waitForTimeout(250);
    add("cancel hold: early release returns", midway === "holding" && (await cancel.getAttribute("data-phase")) === "idle" && (await cancel.innerText()).includes("Hold to cancel"));
    const colour = await cancel.evaluate((el) => {
      const probe = document.createElement("span");
      probe.style.color = "var(--color-verdict-stop)";
      document.body.append(probe);
      const stop = getComputedStyle(probe).color;
      probe.remove();
      const label = el.querySelector(".os-hold__label") as Element;
      return getComputedStyle(label).color === stop && getComputedStyle(el).boxShadow.includes(stop);
    });
    add("cancel hold: words and ring in the stop hue", colour);
  } else add("cancel hold present", false);

  const sk = await page.evaluate(() => {
    const w = (id: string) => document.querySelector(`[data-testid="${id}"]`)?.getBoundingClientRect();
    const a = w("parts-sk-on");
    const b = w("parts-sk-off");
    const c = w("parts-area-on");
    const d = w("parts-area-off");
    return { a: a?.width ?? -1, b: b?.width ?? -2, c: c?.height ?? -1, d: d?.height ?? -2 };
  });
  add("skeleton: stand-in figure keeps the loaded width", Math.abs(sk.a - sk.b) < 0.5, `${sk.a.toFixed(1)} px and ${sk.b.toFixed(1)} px`);
  add("skeleton: loading area keeps the loaded height", Math.abs(sk.c - sk.d) < 0.5, `${sk.c.toFixed(1)} px and ${sk.d.toFixed(1)} px`);

  const strip = page.locator('[data-testid="parts-strip-3"]');
  const sel = await strip.evaluate((el) => {
    const probe = document.createElement("span");
    probe.style.background = "var(--color-you-wash)";
    document.body.append(probe);
    const wash = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return { current: el.getAttribute("aria-current"), bg: getComputedStyle(el).backgroundColor, wash };
  });
  const wantWash = f.width >= 1100;
  add("strip: selected row is aria-current, on the accent wash beside a detail", sel.current === "true" && (sel.bg === sel.wash) === wantWash, sel.bg);
  const ids = ["parts-strip-3-title", "parts-strip-3-amount", "parts-strip-3-end", "parts-strip-3-check", "parts-row-7Hq3", "parts-row-7Hq3-size"];
  const found = await Promise.all(ids.map((id) => page.locator(`[data-testid="${id}"]`).count()));
  add("test ids: strip slots, chip, table row and cell", found.every((n) => n === 1), ids.filter((_, i) => found[i] !== 1).join(", "));

  const glyphs = await page.locator(".k-glyphs svg").evaluateAll((list) => list.map((s) => { const b = (s as SVGSVGElement).getBBox(); return b.width + b.height > 0; }));
  add("glyphs: every glyph draws", glyphs.length > 0 && glyphs.every(Boolean), `${glyphs.length} glyphs`);

  const widths = await page.evaluate(() => {
    const w = (id: string) => document.querySelector(`[data-testid="${id}"]`)?.getBoundingClientRect().width ?? -1;
    return { dialog: w("parts-dialog-width"), detail: w("parts-detail-width") };
  });
  if (f.width >= 900) add("widths: dialog 560 px, detail column 780 px", Math.abs(widths.dialog - 560) < 0.5 && Math.abs(widths.detail - 780) < 0.5, `${widths.dialog} px, ${widths.detail} px`);
  else add("widths: both take the phone column", widths.dialog === widths.detail && widths.dialog < 390, `${widths.dialog} px`);

  await page.locator('[data-testid="parts-show-toast"]').click();
  await page.waitForTimeout(150);
  const shown = await page.locator('[data-testid="parts-toast"]').count();
  await page.waitForTimeout(2000);
  const gone = await page.locator('[data-testid="parts-toast"]').count();
  add("toast: shows, then leaves after its time", shown === 1 && gone === 0);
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
    for (const f of FRAMES) for (const kp of PAGES) {
      const pageUrl = url + kp.hash;
      const page = await open(browser, pageUrl, f, 1, kp.ready);
      const shot = await page.screenshot({ fullPage: true, animations: "disabled", caret: "hide" });
      const capture = join(outDir, `${kp.name}-${f.name}.png`);
      writeFileSync(capture, shot);
      const base = join(BASELINE, `${kp.name}-${f.name}.png`);
      if (update && existsSync(base) && (await compare(page, readFileSync(base), shot)).same) {
        // Same pixels: keep the baseline file as it is, so an unchanged page stays byte-stable.
        console.log(`UNCHANGED ${base}`);
      } else if (update) {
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
          const diff = join(outDir, `${kp.name}-${f.name}-diff.png`);
          writeFileSync(diff, Buffer.from(r.diff, "base64"));
          note = ` diff ${diff}`;
        }
        console.log(`${ok ? "PASS" : "FAIL"} ${kp.name} ${f.name} px screenshot matches baseline: ${(r.ratio * 100).toFixed(3)}% pixels differ (limit ${(MAX_RATIO * 100).toFixed(1)}%), ${r.width}x${r.height}${note}`);
      }
      await page.context().close();

      if (has("--review")) {
        const rp = await open(browser, pageUrl, f, 2, kp.ready);
        await rp.addStyleTag({ content: ".k-bar{position:static}" });
        const secs = await rp.locator('section[data-testid^="kit-"]').all();
        for (const s of secs) {
          const id = await s.getAttribute("data-testid");
          await s.screenshot({ path: join(outDir, `review-${f.name}-${id}.png`), animations: "disabled", caret: "hide" });
        }
        await rp.context().close();
      }

      const bp = await open(browser, pageUrl, f, 1, kp.ready);
      for (const c of kp.name === "parts" ? await partsBehaviour(bp, f) : await behaviour(bp, f)) {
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
