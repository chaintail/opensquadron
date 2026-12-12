/**
 * Captures the screen at 390 and 1280 px in each state, against the development server and the
 * fixture chain. Usage: node shot.ts <base-url> <out-dir>. The browser is the installed Chrome; the
 * signing bridge uses an ephemeral test key only inside the Node process.
 */
import { chromium } from "playwright-core";
import type { Page } from "playwright-core";
import { READ_AT, SECOND, THIRD } from "./constants.ts";
import { Keypair } from "@solana/web3.js";
import { attachEd25519Wallet } from "../../../../e2e/support/wallet.ts";

const base = process.argv[2] ?? "http://localhost:5248";
const out = process.argv[3] ?? "/tmp/claude-1000/opensquadron-shots/WEB-20a";
const only = process.argv[4];

interface Go {
  query?: string;
  wallet?: boolean;
  watch?: boolean;
  refuse?: boolean;
}

async function go(page: Page, o: Go = {}) {
  if (o.wallet !== false && !o.watch) {
    const host = await attachEd25519Wallet(page, Keypair.generate(), { autoConnect: false, name: "Solflare" });
    host.setReject(o.refuse ?? false);
  }
  if (o.watch) await page.addInitScript((k) => localStorage.setItem("opensquadron.watch.v1", k), THIRD);
  await page.clock.setFixedTime(READ_AT + 4_000);
  await page.goto(`${base}/src/features/create/e2e/harness.html${o.query ?? ""}`);
  await page.waitForSelector('[data-testid="s04"]');
  if (o.wallet !== false && !o.watch) {
    await page.locator("header").getByRole("button", { name: /connect(?!ion)/i }).first().click();
    await page.getByRole("dialog").getByRole("button", { name: /Solflare/ }).click();
    await page.getByRole("dialog").getByText("Connected").waitFor();
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.querySelector("dialog[open]"));
  }
}

const settle = (page: Page) => page.waitForTimeout(500);
async function fillMembers(page: Page) {
  await page.getByTestId("s04-member-2-address").fill(SECOND);
  await page.getByTestId("s04-add-member").click();
  await page.getByTestId("s04-member-3-address").fill(THIRD);
  await settle(page);
}
async function hold(page: Page, testId: string) {
  const box = (await page.getByTestId(testId).boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
}

type Scenario = { name: string; run: (page: Page) => Promise<void>; go?: Go; full?: boolean };

const scenarios: Scenario[] = [
  { name: "default", run: async (p) => { await p.waitForSelector('[data-state="ready"]'); await settle(p); } },
  { name: "filled", run: async (p) => { await p.getByTestId("s04-name").fill("Treasury"); await fillMembers(p); } },
  { name: "threshold-one", run: async (p) => { await fillMembers(p); await p.getByTestId("s04-threshold-less").click(); await settle(p); } },
  { name: "timelock-zero", run: async (p) => { await fillMembers(p); await p.getByTestId("s04-timelock-custom").click(); await p.getByTestId("s04-timelock-seconds").fill("0"); await settle(p); } },
  { name: "rent-none", run: async (p) => { await fillMembers(p); await p.getByTestId("s04-rent-collector-none").click(); await settle(p); } },
  { name: "invalid-address", run: async (p) => { await p.getByTestId("s04-member-2-address").fill("7xKXtg2CW87d97"); await settle(p); } },
  { name: "loading", go: { query: "?chain=hang" }, run: async (p) => { await settle(p); } },
  { name: "error", go: { query: "?chain=down" }, run: async (p) => { await p.getByTestId("s04-error").waitFor(); await settle(p); } },
  { name: "mismatch", go: { query: "?chain=split" }, run: async (p) => { await p.getByTestId("s04-error").waitFor(); await settle(p); } },
  { name: "stale", go: { query: "?chain=flaky" }, run: async (p) => { await fillMembers(p); await p.getByTestId("s04-retry").waitFor({ state: "detached" }).catch(() => undefined); await p.evaluate(() => undefined); await settle(p); } },
  { name: "watch-only", go: { watch: true }, run: async (p) => { await settle(p); } },
  { name: "no-wallet", go: { wallet: false }, run: async (p) => { await settle(p); } },
  { name: "creating", run: async (p) => { await fillMembers(p); await p.getByTestId("s04-create").click(); await p.getByTestId("s04-hold").waitFor(); await settle(p); } },
  { name: "holding", run: async (p) => { await fillMembers(p); await p.getByTestId("s04-create").click(); await p.getByTestId("s04-hold").waitFor(); await hold(p, "s04-hold"); await p.waitForTimeout(600); } },
  { name: "refused", go: { refuse: true }, run: async (p) => {
      await fillMembers(p); await p.getByTestId("s04-create").click(); await p.getByTestId("s04-hold").waitFor(); await hold(p, "s04-hold");
      await p.getByTestId("s04-sign-failed").waitFor({ timeout: 10_000 }); await p.mouse.up(); await settle(p);
    } },
  { name: "created", run: async (p) => {
      await fillMembers(p); await p.getByTestId("s04-create").click(); await p.getByTestId("s04-hold").waitFor(); await hold(p, "s04-hold");
      await p.getByTestId("s04-result").waitFor({ timeout: 10_000 }); await p.mouse.up(); await settle(p);
    } },
];

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? "/usr/bin/google-chrome", args: ["--no-sandbox"] });
const sizes = [
  { frame: "390", width: 390, height: 844, mobile: true },
  { frame: "1280", width: 1280, height: 800, mobile: false },
];
for (const size of sizes) {
  for (const s of scenarios) {
    if (only && !s.name.includes(only)) continue;
    for (const theme of ["day", "night"] as const) {
      const ctx = await browser.newContext({ viewport: { width: size.width, height: size.height }, hasTouch: size.mobile, isMobile: size.mobile,
        colorScheme: theme === "night" ? "dark" : "light", deviceScaleFactor: 2, serviceWorkers: "block" });
      await ctx.route(/^https?:\/\/(?!localhost:\d+\/|127\.0\.0\.1:\d+\/)/, (route) => route.abort());
      const page = await ctx.newPage();
      try {
        await go(page, { ...s.go });
        await s.run(page);
        await page.screenshot({ path: `${out}/S04-${size.frame}-${theme}-${s.name}.png`, fullPage: false });
        if (theme === "day" && (s.name === "default" || s.name === "filled")) await page.screenshot({ path: `${out}/S04-${size.frame}-${theme}-${s.name}-full.png`, fullPage: true });
      } catch (error) {
        console.error(`${size.frame} ${s.name} ${theme}: ${(error as Error).message.split("\n")[0]}`);
      }
      await ctx.close();
    }
  }
}
// 320 px reflow of the filled state. Type roles are in px, so a root font scale changes nothing; font scale 1.3 is a device check.
for (const extra of [{ name: "320-day-filled", width: 320, scale: 1 }]) {
  if (only) break;
  const ctx = await browser.newContext({ viewport: { width: extra.width, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2, serviceWorkers: "block" });
  await ctx.route(/^https?:\/\/(?!localhost:\d+\/|127\.0\.0\.1:\d+\/)/, (route) => route.abort());
  const page = await ctx.newPage();
  await go(page);
  await fillMembers(page);
  if (extra.scale !== 1) await page.addStyleTag({ content: `html{font-size:${extra.scale * 100}% !important}` });
  await settle(page);
  await page.screenshot({ path: `${out}/S04-${extra.name}.png`, fullPage: true });
  await ctx.close();
}
await browser.close();
