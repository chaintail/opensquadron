/**
 * Captures the screen at 390 and 1280 px in each state, against the development server and the
 * fixture data. Usage: node shot.ts <base-url> <out-dir>. The browser is the installed Chrome; the
 * wallet is the test double of fakeWallet.ts.
 */
import { chromium } from "playwright-core";
import type { Browser, Page } from "playwright-core";
import { MULTISIG, READ_AT, RECIPIENT, TREASURER } from "./constants.ts";
import { walletInit } from "./fakeWallet.ts";

const base = process.argv[2] ?? "http://localhost:5237";
const selection = new Set(process.argv.slice(4));
const out = process.argv[3] ?? "/tmp/claude-1000/opensquadron-shots/WEB-08";

interface Go {
  case?: string;
  wallet?: boolean;
  watch?: boolean;
  scan?: boolean;
  book?: boolean;
  refuse?: boolean;
}

async function go(page: Page, o: Go = {}) {
  if (o.wallet !== false && !o.watch) await page.addInitScript(walletInit, { address: TREASURER, payerMark: true, refuse: o.refuse ?? false });
  if (o.watch) await page.addInitScript((k) => localStorage.setItem("opensquadron.watch.v1", k), "4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf");
  if (o.scan) await page.addInitScript(() => { (window as unknown as { BarcodeDetector: unknown }).BarcodeDetector = class { async detect() { return []; } }; });
  await page.clock.setFixedTime(READ_AT + 4_000);
  await page.goto(`${base}/src/features/send/check/harness.html?case=${o.case ?? "default"}`);
  await page.waitForSelector('[data-testid="s07"]');
  if (o.wallet !== false && !o.watch) {
    await page.locator("header").getByRole("button", { name: /connect(?!ion)/i }).first().click();
    await page.getByRole("dialog").getByRole("button", { name: /Solflare/ }).click();
    await page.getByRole("dialog").getByText("Connected").waitFor();
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.querySelector("dialog[open]"));
  }
}

async function fill(page: Page, amount: string, recipient: string | null = RECIPIENT) {
  await page.getByTestId("s07-amount").fill(amount);
  if (recipient !== null) await page.getByTestId("s07-recipient").fill(recipient);
}

async function settle(page: Page) {
  await page.waitForTimeout(900);
}

async function pickSol(page: Page) {
  await page.getByTestId("s07-asset").locator("button").click();
  await page.getByRole("option", { name: /SOL/ }).click();
  await page.getByTestId("s07-asset-sheet").waitFor({ state: "hidden" });
}

type Scenario = { name: string; sizes?: string[]; run: (page: Page) => Promise<void>; go?: Go };

const scenarios: Scenario[] = [
  { name: "default", run: async (p) => { await p.waitForSelector('[data-state="ready"]'); } },
  { name: "filled", run: async (p) => { await fill(p, "25"); await settle(p); } },
  { name: "filled-sol", run: async (p) => { await pickSol(p); await fill(p, "1.5"); await settle(p); } },
  { name: "max", run: async (p) => { await pickSol(p); await p.getByTestId("s07-quick-max").click(); await p.getByTestId("s07-recipient").fill(RECIPIENT); await settle(p); } },
  { name: "over", run: async (p) => { await fill(p, "12230.01", null); await settle(p); } },
  { name: "bad-address", run: async (p) => { await fill(p, "25", "7xKXtg2CW87d97"); await settle(p); } },
  { name: "not-simulated", run: async (p) => {
      await p.waitForFunction(() => ((window as unknown as { __opensquadronBanks?: Map<string, unknown> }).__opensquadronBanks?.size ?? 0) > 0);
      await p.evaluate(() => { for (const b of (window as unknown as { __opensquadronBanks: Map<string, { rpc: { simulate: unknown } }> }).__opensquadronBanks.values()) b.rpc.simulate = async () => { throw new Error("down"); }; });
      await fill(p, "25"); await settle(p);
    } },
  { name: "creating", run: async (p) => {
      await fill(p, "25"); await settle(p);
      await p.getByTestId("s07-create").click();
      await p.getByTestId("s07-hold").waitFor();
    } },
  { name: "holding", run: async (p) => {
      await fill(p, "25"); await settle(p);
      await p.getByTestId("s07-create").click();
      const hold = p.getByTestId("s07-hold");
      await hold.waitFor();
      const box = (await hold.boundingBox())!;
      await p.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await p.mouse.down();
      await p.waitForTimeout(550);
    } },
  { name: "failed", go: { refuse: true }, run: async (p) => {
      await fill(p, "25"); await settle(p);
      await p.getByTestId("s07-create").click();
      const hold = p.getByTestId("s07-hold");
      await hold.waitFor();
      const box = (await hold.boundingBox())!;
      await p.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await p.mouse.down();
      await p.getByTestId("s07-sign-failed").waitFor({ timeout: 4000 });
      await p.mouse.up();
    } },
  { name: "scan", go: { scan: true }, run: async (p) => { await p.waitForSelector('[data-state="ready"]'); } },
  { name: "watch-only", go: { watch: true }, run: async (p) => { await fill(p, "25"); await settle(p); } },
  { name: "no-wallet", go: { wallet: false }, run: async (p) => { await p.waitForSelector('[data-state="ready"]'); } },
  { name: "loading", go: { case: "loading", wallet: false }, run: async (p) => { await p.waitForTimeout(300); } },
  { name: "error", go: { case: "error", wallet: false }, run: async (p) => { await p.getByTestId("s07-error").waitFor({ timeout: 15000 }); } },
  { name: "empty", go: { case: "empty", wallet: false }, run: async (p) => { await p.getByTestId("s07-empty").waitFor(); } },
  { name: "stale", go: { case: "stale" }, run: async (p) => { await p.waitForSelector('[data-state="ready"]'); await fill(p, "25"); await settle(p); } },
];

async function main(browser: Browser) {
  const sizes = [
    { name: "390", width: 390, height: 844, zoom: 1 },
    { name: "1280", width: 1280, height: 800, zoom: 1 },
    { name: "320", width: 320, height: 640, zoom: 1, only: ["filled"] },
    { name: "390", width: 390, height: 844, zoom: 1.3, tag: "scale130", only: ["filled"] },
  ];
  for (const size of sizes) {
    for (const s of scenarios) {
      if (size.only && !size.only.includes(s.name)) continue;
      const label = `${size.name}-${size.tag ?? s.name}`;
      if (selection.size && !selection.has(label)) continue;
      const theme = process.env.SEND_THEME === "night" ? "night" : "day";
      const ctx = await browser.newContext({ colorScheme: theme === "night" ? "dark" : "light", viewport: { width: size.width, height: size.height }, deviceScaleFactor: 1, hasTouch: size.width < 900, isMobile: size.width < 900 });
      const page = await ctx.newPage();
      try {
        await go(page, s.go);
        if (size.zoom !== 1) await page.evaluate((z) => { document.body.style.zoom = String(z); }, size.zoom);
        await s.run(page);
        await page.screenshot({ animations: "disabled", path: `${out}/S07-${size.name}-${theme}-${size.tag ?? s.name}.png` });
        if (!selection.size && size.width < 900 && !size.tag && ["filled", "max", "not-simulated", "stale", "watch-only", "no-wallet", "loading", "error", "empty"].includes(s.name)) {
          await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
          await page.waitForTimeout(150);
          await page.screenshot({ path: `${out}/S07-${size.name}-day-${s.name}-preview.png` });
        }
        console.log("ok", size.name, size.tag ?? s.name);
      } catch (e) {
        process.exitCode = 1;
        console.log("FAIL", size.name, s.name, String(e).split("\n")[0]);
      }
      await ctx.close();
    }
  }
}

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || chromium.executablePath(), args: ["--no-sandbox"] });
await main(browser);
await browser.close();
void MULTISIG;
