/**
 * Captures the "Why" panel in S10 in every state at 390 and 1280 px (and 320 px for reflow) into a
 * folder outside the repository, for a person to look at: the whole screen and the panel alone.
 * Starts its own Vite dev server.
 *
 *   node apps/web/src/panels/why/tests/shots.ts [outDir] [filter]
 */
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "@playwright/test";
import type { Page } from "@playwright/test";
import { AGENT_PROPOSAL, HUMAN_PROPOSALS, KEYS, PINNED_NOW, SWAP_PROPOSAL, WALLET_NAME, injectWallet, injectWatch, urlFor } from "./support.ts";
import type { Scenario } from "./support.ts";

const WEB_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const out = process.argv[2] ?? "/tmp/claude-1000/opensquadron-shots/WEB-23";
const only = process.argv[3];

interface Shot {
  name: string;
  scenario: Scenario;
  index: string;
  who?: "watch";
  widths: number[];
  /** Test id that must be attached before the capture. */
  wait: string;
  act?: (page: Page) => Promise<void>;
}

const both = [390, 1280];
const shots: Shot[] = [
  { name: "S10-{w}-day-why", scenario: "default", index: AGENT_PROPOSAL, widths: [...both, 320], wait: "s10-why-rule" },
  { name: "S10-{w}-day-why-swap", scenario: "swap", index: SWAP_PROPOSAL, widths: both, wait: "s10-why-row-impact" },
  {
    name: "S10-{w}-day-why-long",
    scenario: "longReason",
    index: AGENT_PROPOSAL,
    widths: both,
    wait: "s10-why-more",
  },
  {
    name: "S10-{w}-day-why-long-open",
    scenario: "longReason",
    index: AGENT_PROPOSAL,
    widths: both,
    wait: "s10-why-more",
    act: async (p) => {
      await p.getByTestId("s10-why-more").click();
    },
  },
  { name: "S10-{w}-day-why-stale", scenario: "stale", index: AGENT_PROPOSAL, widths: both, wait: "s10-why-stale" },
  { name: "S10-{w}-day-why-loading", scenario: "loading", index: AGENT_PROPOSAL, widths: both, wait: "s10-why-skeleton" },
  { name: "S10-{w}-day-why-error", scenario: "error", index: AGENT_PROPOSAL, widths: both, wait: "s10-why-error" },
  { name: "S10-{w}-day-why-watch", scenario: "default", index: AGENT_PROPOSAL, who: "watch", widths: both, wait: "s10-why-rule" },
  { name: "S10-{w}-day-why-human", scenario: "default", index: HUMAN_PROPOSALS[1], widths: both, wait: "s10-panel-venue" },
];

mkdirSync(out, { recursive: true });
const server = await createServer({ root: WEB_ROOT, logLevel: "error", server: { port: 5224, strictPort: false } });
await server.listen();
const base = server.resolvedUrls?.local[0] ?? "http://localhost:5224/";
const browser = await chromium.launch();
const themes: ("day" | "night")[] = process.env.THEMES === "both" ? ["day", "night"] : ["day"];
let failed = 0;
try {
  for (const theme of themes) {
    for (const s of shots) {
      for (const w of s.widths) {
        const name = s.name.replace("{w}", String(w)).replace("-day-", `-${theme}-`);
        if (only && !name.includes(only)) continue;
        const context = await browser.newContext({
          viewport: { width: w, height: w >= 900 ? 800 : 844 },
          deviceScaleFactor: 2,
          hasTouch: w < 900,
          colorScheme: theme === "day" ? "light" : "dark",
        });
        const page = await context.newPage();
        await page.clock.setFixedTime(PINNED_NOW);
        if (s.who === "watch") await page.addInitScript(injectWatch, KEYS.director);
        else await page.addInitScript(injectWallet, { key: KEYS.controller, name: WALLET_NAME });
        try {
          await page.goto(new URL(urlFor(s.scenario, s.index), base).toString());
          await page.getByTestId(s.wait).first().waitFor({ state: "attached", timeout: 20_000 });
          await page.evaluate(() => document.fonts.ready);
          if (s.act) await s.act(page);
          await page.waitForTimeout(300);
          await page.screenshot({ path: `${out}/${name}.png`, fullPage: true });
          const panel = page.locator("section.wy");
          if ((await panel.count()) > 0) await panel.first().screenshot({ path: `${out}/${name}-panel.png` });
          console.log(`ok ${name}`);
        } catch (e) {
          failed++;
          console.log(`FAIL ${name}: ${(e as Error).message.split("\n")[0]}`);
          await page.screenshot({ path: `${out}/${name}-FAIL.png` }).catch(() => undefined);
        }
        await context.close();
      }
    }
  }
} finally {
  await browser.close();
  await server.close();
}
process.exit(failed ? 1 : 0);
