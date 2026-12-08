/**
 * Captures S09 and S10 in every state at 390 and 1280 px (and 320 px for reflow) into a folder
 * outside the repository, for a person to look at. Starts its own Vite dev server.
 *
 *   node apps/web/src/features/proposals/tests/shots.ts [outDir] [filter]
 */
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "@playwright/test";
import type { Page } from "@playwright/test";
import { KEYS, PINNED_NOW, WALLET_NAME, detailPath, injectWallet, injectWatch, listPath, urlFor } from "./support.ts";
import type { Scenario } from "./support.ts";

const WEB_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const out = process.argv[2] ?? "/tmp/claude-1000/opensquadron-shots/WEB-06";
const only = process.argv[3];

type ShotScenario = Scenario | "flaggedKnown" | "unknownApproved";

function shotUrl(scenario: ShotScenario, at: string): string {
  if (scenario === "flaggedKnown" || scenario === "unknownApproved") {
    return `/src/features/proposals/tests/harness.html?scenario=${scenario}&at=${encodeURIComponent(at)}`;
  }
  return urlFor(scenario, at);
}

interface Shot {
  name: string;
  scenario: ShotScenario;
  at: string;
  who?: keyof typeof KEYS | "watch";
  widths: number[];
  wait: string;
  act?: (page: Page) => Promise<void>;
  full?: boolean;
}

const both = [390, 1280];
const shots: Shot[] = [
  { name: "S09-{w}-day-default", scenario: "default", at: listPath(), widths: [...both, 320], wait: "s09-row-7" },
  { name: "S09-{w}-day-active", scenario: "default", at: listPath("active"), widths: both, wait: "s09-row-5" },
  { name: "S09-{w}-day-history", scenario: "default", at: listPath("history"), widths: both, wait: "s09-row-4" },
  { name: "S09-{w}-day-needs4", scenario: "needs4", at: listPath(), widths: both, wait: "s09-row-9" },
  { name: "S09-{w}-day-empty", scenario: "needsEmpty", at: listPath(), widths: both, wait: "s09-empty" },
  { name: "S09-{w}-day-loading", scenario: "loading", at: listPath(), widths: both, wait: "s09" },
  { name: "S09-{w}-day-error", scenario: "error", at: listPath(), widths: both, wait: "s09-error" },
  { name: "S09-{w}-day-watch", scenario: "default", at: listPath(), who: "watch", widths: both, wait: "s09-row-6" },
  { name: "S09-{w}-day-stalestrip", scenario: "staleStrip", at: listPath("active"), widths: both, wait: "s09-row-6-stale" },
  { name: "S10-{w}-{theme}-default", scenario: "default", at: detailPath("6"), widths: [...both, 320], wait: "s10-dock", full: true },
  { name: "S10-{w}-{theme}-flagged", scenario: "flaggedKnown", at: detailPath("7"), widths: both, wait: "s10-ack", full: true },
  { name: "S10-{w}-{theme}-unknown-dock", scenario: "default", at: detailPath("7"), widths: both, wait: "s10-unknown", full: true },
  { name: "S10-{w}-{theme}-unknown-approved", scenario: "unknownApproved", at: detailPath("5"), widths: both, wait: "s10-unknown" },
  { name: "S10-{w}-day-mismatch", scenario: "mismatch", at: detailPath("6"), widths: both, wait: "s10-nothing" },
  { name: "S10-{w}-day-waiting", scenario: "default", at: detailPath("6"), who: "treasurer", widths: both, wait: "s10-waiting" },
  { name: "S10-{w}-day-locked", scenario: "default", at: detailPath("5"), widths: both, wait: "s10-cancel", full: true },
  { name: "S10-{w}-day-ready", scenario: "ready", at: detailPath("5"), widths: both, wait: "s10-execute" },
  { name: "S10-{w}-day-exec-failed", scenario: "execFailed", at: detailPath("5"), widths: both, wait: "s10-nothing" },
  { name: "S10-{w}-day-repropose", scenario: "repropose", at: detailPath("5"), widths: both, wait: "s10-repropose" },
  { name: "S10-{w}-day-keeper-wait", scenario: "keeperWait", at: detailPath("4"), widths: both, wait: "s10-settlement", full: true },
  { name: "S10-{w}-day-filled", scenario: "default", at: detailPath("4"), widths: both, wait: "s10-settlement" },
  { name: "S10-{w}-day-rejected", scenario: "default", at: detailPath("3"), widths: both, wait: "s10-finished" },
  { name: "S10-{w}-day-approve-execute", scenario: "approveExecute", at: detailPath("6"), widths: both, wait: "s10-approve" },
  { name: "S10-{w}-day-watch", scenario: "default", at: detailPath("6"), who: "watch", widths: both, wait: "s10-watch" },
  { name: "S10-{w}-day-unknown", scenario: "default", at: detailPath("7"), widths: both, wait: "s10-actions", act: async (p) => p.getByTestId("s10-actions").scrollIntoViewIfNeeded() },
  {
    name: "S10-{w}-day-raw", scenario: "default", at: detailPath("7"), widths: both, wait: "s10-raw-toggle",
    act: async (p) => {
      await p.getByTestId("s10-raw-toggle").getByRole("button", { name: "Raw" }).click();
      await p.getByTestId("s10-raw").scrollIntoViewIfNeeded();
    },
  },
  { name: "S10-{w}-day-draft", scenario: "default", at: detailPath("8"), widths: both, wait: "s10-panel-venue", full: true },
  { name: "S10-{w}-day-loading", scenario: "loading", at: detailPath("6"), widths: both, wait: "s10-loading" },
];

mkdirSync(out, { recursive: true });
const server = await createServer({ root: WEB_ROOT, logLevel: "error", server: { port: 5198, strictPort: false } });
await server.listen();
const base = server.resolvedUrls?.local[0] ?? "http://localhost:5198/";
const browser = await chromium.launch();
const themes: ("day" | "night")[] = process.env.THEMES === "both" ? ["day", "night"] : ["day"];
let failed = 0;
try {
  for (const theme of themes) {
    for (const s of shots) {
      for (const w of s.widths) {
        const name = s.name.replace("{w}", String(w)).replace("{theme}", theme).replace("-day-", `-${theme}-`);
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
        else await page.addInitScript(injectWallet, { key: KEYS[s.who ?? "controller"], name: WALLET_NAME });
        try {
          await page.goto(new URL(shotUrl(s.scenario, s.at), base).toString());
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
  }
} finally {
  await browser.close();
  await server.close();
}
process.exit(failed ? 1 : 0);
