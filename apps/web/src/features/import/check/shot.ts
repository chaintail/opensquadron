/**
 * Captures the screen at 390 and 1280 px in each state, against the development server and the
 * fixture data. Usage: node shot.ts <base-url> <out-dir>. The browser is the installed Chrome; the
 * wallet is the test double of send/check/fakeWallet.ts.
 */
import { chromium } from "playwright-core";
import type { Browser, Page } from "playwright-core";
import { Keypair, PublicKey } from "@solana/web3.js";
import { RECIPIENT, READ_AT, TREASURER } from "../../send/check/constants.ts";
import { walletInit } from "../../send/check/fakeWallet.ts";
import { toBase58, transferBytes } from "./transfer.ts";

const base = process.argv[2] ?? "http://localhost:5251";
const out = process.argv[3] ?? "/tmp/claude-1000/opensquadron-shots/WEB-22";

interface Go {
  case?: string;
  wallet?: boolean;
  watch?: boolean;
  refuse?: boolean;
}

async function go(page: Page, o: Go = {}) {
  if (o.wallet !== false && !o.watch) await page.addInitScript(walletInit, { address: TREASURER, refuse: o.refuse ?? false });
  if (o.watch) await page.addInitScript((k) => localStorage.setItem("opensquadron.watch.v1", k), "4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf");
  await page.clock.setFixedTime(READ_AT + 4_000);
  await page.goto(`${base}/src/features/import/check/harness.html?case=${o.case ?? "default"}`);
  await page.waitForSelector('[data-testid="s14"]');
  if (o.wallet !== false && !o.watch) {
    await page.locator("header").getByRole("button", { name: /connect(?!ion)/i }).first().click();
    await page.getByRole("dialog").getByRole("button", { name: /Solflare/ }).click();
    await page.getByRole("dialog").getByText("Connected").waitFor();
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.querySelector("dialog[open]"));
  }
}

async function vault(page: Page): Promise<string> {
  await page.waitForFunction(() => ((window as unknown as { __opensquadronBanks?: Map<string, unknown> }).__opensquadronBanks?.size ?? 0) > 0);
  return page.evaluate(() => [...(window as unknown as { __opensquadronBanks: Map<string, { vault: string }> }).__opensquadronBanks.values()][0]!.vault);
}

async function pasteTransfer(page: Page, o: { lamports?: bigint; computeBudget?: boolean } = {}) {
  const v = await vault(page);
  await page.getByTestId("s14-text").fill(toBase58(transferBytes({ vault: v, to: RECIPIENT, lamports: o.lamports ?? 1_500_000_000n, computeBudget: o.computeBudget ?? false })));
}

const settle = (page: Page) => page.waitForTimeout(900);

async function holdOn(page: Page, ms: number) {
  const hold = page.getByTestId("s14-hold");
  await hold.waitFor();
  const box = (await hold.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(ms);
}

type Scenario = { name: string; run: (page: Page) => Promise<void>; go?: Go };

const scenarios: Scenario[] = [
  { name: "empty", run: async (p) => { await p.waitForSelector('[data-state="empty"]'); } },
  { name: "pasted", run: async (p) => { await pasteTransfer(p); await settle(p); } },
  { name: "compute", run: async (p) => { await pasteTransfer(p, { computeBudget: true }); await settle(p); } },
  { name: "unknown", run: async (p) => {
      const v = await vault(p);
      const unknown = { programId: Keypair.generate().publicKey, keys: [{ pubkey: new PublicKey(RECIPIENT), isSigner: false, isWritable: true }], data: Buffer.from([9]) };
      await p.getByTestId("s14-text").fill(toBase58(transferBytes({ vault: v, to: RECIPIENT, lamports: 5n, extra: [unknown] })));
      await settle(p);
    } },
  { name: "bad", run: async (p) => { await p.getByTestId("s14-text").fill("hello world"); await settle(p); } },
  { name: "other-signer", run: async (p) => {
      await p.getByTestId("s14-text").fill(toBase58(transferBytes({ vault: Keypair.generate().publicKey.toBase58(), to: RECIPIENT, lamports: 5n })));
      await settle(p);
    } },
  { name: "too-large", run: async (p) => {
      const v = await vault(p);
      const filler = Array.from({ length: 22 }, () => ({ programId: new PublicKey("11111111111111111111111111111111"), keys: [{ pubkey: new PublicKey(v), isSigner: true, isWritable: true }, { pubkey: Keypair.generate().publicKey, isSigner: false, isWritable: true }], data: Buffer.from([2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]) }));
      await p.getByTestId("s14-text").fill(toBase58(transferBytes({ vault: v, to: RECIPIENT, lamports: 1n, extra: filler })));
      await settle(p);
    } },
  { name: "sim-failed", run: async (p) => { await pasteTransfer(p, { lamports: 900_000_000_000n }); await settle(p); } },
  { name: "creating", run: async (p) => { await pasteTransfer(p); await settle(p); await p.getByTestId("s14-create").click(); await p.getByTestId("s14-hold").waitFor(); } },
  { name: "holding", run: async (p) => { await pasteTransfer(p); await settle(p); await p.getByTestId("s14-create").click(); await holdOn(p, 550); } },
  { name: "failed", go: { refuse: true }, run: async (p) => {
      await pasteTransfer(p); await settle(p);
      await p.getByTestId("s14-create").click();
      await holdOn(p, 1500);
      await p.getByTestId("s14-sign-failed").waitFor({ timeout: 4000 });
      await p.mouse.up();
    } },
  { name: "watch-only", go: { watch: true }, run: async (p) => { await p.waitForSelector('[data-state="empty"]'); } },
  { name: "no-wallet", go: { wallet: false }, run: async (p) => { await p.waitForSelector('[data-state="empty"]'); } },
  { name: "loading", go: { case: "loading", wallet: false }, run: async (p) => { await p.waitForTimeout(300); } },
  { name: "error", go: { case: "error", wallet: false }, run: async (p) => { await p.getByTestId("s14-error").waitFor({ timeout: 15000 }); } },
  { name: "stale", go: { wallet: false }, run: async (p) => { await p.waitForSelector('[data-state="empty"]'); await p.evaluate(() => window.__s14.failNow()); await p.getByTestId("s14-stale").waitFor(); } },
];

declare global {
  interface Window {
    __s14: { failNow(): Promise<void>; recover(): void };
  }
}

async function main(browser: Browser) {
  const sizes = [
    { name: "390", width: 390, height: 844, zoom: 1 },
    { name: "1280", width: 1280, height: 800, zoom: 1 },
    { name: "320", width: 320, height: 640, zoom: 1, only: ["pasted"] },
    { name: "390", width: 390, height: 844, zoom: 1.3, tag: "scale130", only: ["pasted"] },
  ];
  for (const size of sizes) {
    for (const s of scenarios) {
      if (size.only && !size.only.includes(s.name)) continue;
      const ctx = await browser.newContext({ viewport: { width: size.width, height: size.height }, deviceScaleFactor: 2, hasTouch: size.width < 900, isMobile: size.width < 900 });
      const page = await ctx.newPage();
      try {
        await go(page, s.go);
        if (size.zoom !== 1) await page.evaluate((z) => { document.body.style.zoom = String(z); }, size.zoom);
        await s.run(page);
        await page.screenshot({ path: `${out}/S14-${size.name}-day-${size.tag ?? s.name}.png` });
        if (size.width < 900 && !size.tag && ["pasted", "compute", "unknown", "sim-failed", "loading"].includes(s.name)) {
          await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
          await page.waitForTimeout(150);
          await page.screenshot({ path: `${out}/S14-${size.name}-day-${s.name}-lower.png` });
        }
        console.log("ok", size.name, size.tag ?? s.name);
      } catch (e) {
        console.log("FAIL", size.name, s.name, String(e).split("\n")[0]);
      }
      await ctx.close();
    }
  }
}

const browser = await chromium.launch({ executablePath: "/usr/bin/google-chrome", args: ["--no-sandbox"] });
await main(browser);
await browser.close();
