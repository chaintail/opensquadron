/**
 * Captures the intelligence panel and S18 in every state at 390 and 1280 px (and 320 px for
 * reflow) into a folder outside the repository, for a person to look at. Starts its own Vite dev
 * server.
 *
 *   node apps/web/src/features/intel/tests/shots.ts [outDir] [filter]
 */
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "@playwright/test";
import type { Page } from "@playwright/test";
import { KEYS, MULTISIG, PINNED_NOW, WALLET_NAME, detailPath, injectWallet, injectWatch } from "../../proposals/tests/support.ts";
import type { Scenario } from "./data.ts";

const WEB_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const out = process.argv[2] ?? "/tmp/claude-1000/opensquadron-shots/WEB-16";
const only = process.argv[3];

const checksPath = (i: string) => `/s/${MULTISIG}/proposals/${i}/checks`;
const urlFor = (scenario: Scenario, at: string) => `/src/features/intel/tests/harness.html?scenario=${scenario}&at=${encodeURIComponent(at)}`;

interface Shot {
  name: string;
  scenario: Scenario;
  at: string;
  who?: keyof typeof KEYS | "watch";
  widths: number[];
  wait: string;
  act?: (page: Page) => Promise<void>;
  full?: boolean;
}

const both = [390, 1280];
const toIntel = async (p: Page) => p.locator("#ik-head").evaluate((el) => el.closest("section")?.scrollIntoView({ block: "start" }));
const shots: Shot[] = [
  { name: "S10-{w}-day-intel-pass", scenario: "default", at: detailPath("10"), widths: [...both, 320], wait: "s10-intel-verdict", act: toIntel },
  { name: "S10-{w}-day-intel-stop", scenario: "default", at: detailPath("9"), widths: [...both, 320], wait: "s10-intel-verdict", act: toIntel },
  {
    name: "S10-{w}-day-intel-stop-ack", scenario: "default", at: detailPath("9"), widths: both, wait: "s10-ack",
    act: async (p) => { await p.getByTestId("s10-ack").check(); await p.getByTestId("s10-dock").scrollIntoViewIfNeeded(); },
  },
  { name: "S10-{w}-day-intel-review", scenario: "default", at: detailPath("11"), widths: both, wait: "s10-intel-verdict", act: toIntel },
  { name: "S10-{w}-day-intel-perp", scenario: "perp", at: detailPath("6"), widths: both, wait: "s10-intel-verdict", act: toIntel },
  { name: "S10-{w}-day-intel-oldprice", scenario: "oldprice", at: detailPath("9"), widths: both, wait: "s10-intel-verdict", act: toIntel },
  { name: "S10-{w}-day-intel-mismatch", scenario: "mismatch", at: detailPath("9"), widths: both, wait: "s10-intel-verdict", act: toIntel },
  { name: "S10-{w}-day-intel-loading", scenario: "loading", at: detailPath("9"), widths: both, wait: "s10-intel-loading", act: toIntel },
  { name: "S10-{w}-day-intel-error", scenario: "error", at: detailPath("9"), widths: both, wait: "s10-intel-error", act: toIntel },
  { name: "S10-{w}-day-intel-watch", scenario: "default", at: detailPath("9"), who: "watch", widths: both, wait: "s10-intel-verdict", act: toIntel },
  { name: "S10-{w}-day-default", scenario: "default", at: detailPath("1"), widths: both, wait: "s10" },
  { name: "S18-{w}-day-default", scenario: "default", at: checksPath("9"), widths: [...both, 320], wait: "s18-verdict", full: true },
  { name: "S18-{w}-day-pass", scenario: "default", at: checksPath("10"), widths: both, wait: "s18-verdict", full: true },
  {
    name: "S18-{w}-day-rerun", scenario: "default", at: checksPath("9"), widths: both, wait: "s18-verdict",
    act: async (p) => { await p.getByTestId("s18-tolerance-200").click(); await p.waitForTimeout(1200); },
  },
  { name: "S18-{w}-day-watch", scenario: "default", at: checksPath("9"), who: "watch", widths: both, wait: "s18-verdict", full: true },
  { name: "S18-{w}-day-loading", scenario: "loading", at: checksPath("9"), widths: both, wait: "s18-loading" },
  { name: "S18-{w}-day-error", scenario: "error", at: checksPath("9"), widths: both, wait: "s18-error" },
  { name: "S18-{w}-day-review", scenario: "default", at: checksPath("11"), widths: both, wait: "s18-verdict", full: true },
  {
    name: "S18-{w}-day-stale", scenario: "stale", at: checksPath("9"), widths: both, wait: "s18-verdict",
    act: async (p) => { await p.evaluate(() => { (window as unknown as { intelDown: boolean }).intelDown = true; }); await p.locator('[data-testid^="s18-run"]:visible').first().click(); await p.getByTestId("s18-stale").waitFor(); },
  },
  {
    name: "S18-{w}-day-scale200", scenario: "default", at: checksPath("9"), widths: [390], wait: "s18-verdict", full: true,
    act: async (p) => { await p.addStyleTag({ content: "html{font-size:200%}" }); await p.waitForTimeout(150); },
  },
];

mkdirSync(out, { recursive: true });
const server = await createServer({ root: WEB_ROOT, logLevel: "error", server: { port: 5200, strictPort: false } });
await server.listen();
const base = server.resolvedUrls?.local[0] ?? "http://localhost:5200/";
const browser = await chromium.launch();
let failed = 0;
try {
  for (const s of shots) {
    for (const w of s.widths) {
      const name = s.name.replace("{w}", String(w));
      if (only && !name.includes(only)) continue;
      const context = await browser.newContext({ viewport: { width: w, height: w >= 900 ? 800 : 844 }, deviceScaleFactor: 2, hasTouch: w < 900, timezoneId: "UTC", locale: "en-GB" });
      const page = await context.newPage();
      await page.clock.setFixedTime(PINNED_NOW);
      if (s.who === "watch") await page.addInitScript(injectWatch, KEYS.director);
      else await page.addInitScript(injectWallet, { key: KEYS[s.who ?? "controller"], name: WALLET_NAME });
      try {
        await page.goto(new URL(urlFor(s.scenario, s.at), base).toString());
        await page.getByTestId(s.wait).first().waitFor({ state: "attached", timeout: 15_000 });
        await page.evaluate(() => document.fonts.ready);
        if (s.act) await s.act(page);
        await page.waitForTimeout(250);
        await page.screenshot({ path: `${out}/${name}.png`, fullPage: s.full === true });
        console.log(`ok ${name}`);
      } catch (e) {
        failed++;
        console.log(`FAIL ${name}: ${(e as Error).message.split("\n")[0]}`);
        await page.screenshot({ path: `${out}/${name}-FAIL.png` }).catch(() => undefined);
      }
      await context.close();
    }
  }
} finally {
  await browser.close();
  await server.close();
}
process.exit(failed ? 1 : 0);
