/**
 * Captures every state of S16 and S17 at both widths for review. With SHOTS_DIR set the pictures are
 * written there (one folder per task); without it the spec only checks that every state draws.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { TAIL } from "./scenarios.ts";

const NOW = 1_796_385_604_000;
const DIR = process.env.SHOTS_DIR;
const WATCH_KEY = "opensquadron.watch.v1";
const VAULT_0 = "B2wZWpHvpAuEioYqaYx1LKEnpipNKxuUzZdSrH7vHfFL";

interface Shot {
  name: string;
  scenario?: string;
  page?: "market" | "asset" | "sources";
  symbol?: string;
  ready: string;
  after?: (page: Page) => Promise<void>;
  watch?: boolean;
}

const SHOTS: Shot[] = [
  { name: "S16-default", ready: "s16-cell-SOL" },
  { name: "S16-old", scenario: "old", ready: "s16-cell-SOL" },
  { name: "S16-offpeg", scenario: "offpeg", ready: "s16-peg-USDC" },
  { name: "S16-coingecko", scenario: "coingecko", ready: "s16-attribution" },
  { name: "S16-nofear", scenario: "nofear", ready: "s16-global-dominance" },
  { name: "S16-noglobal", scenario: "noglobal", ready: "s16-cell-SOL" },
  { name: "S16-empty", scenario: "empty", ready: "s16-empty" },
  { name: "S16-error", scenario: "error", ready: "s16-error" },
  { name: "S16-loading", scenario: "loading", ready: "s16-strip" },
  { name: "S16-watch", ready: "s16-cell-SOL", watch: true },
  { name: "S16-stats-sol", page: "asset", symbol: "SOL", ready: "s16-stats-pools" },
  { name: "S16-stats-longtail", scenario: "longtail", page: "asset", symbol: TAIL, ready: "s16-stats-liquidity-value" },
  { name: "S16-stats-loading", scenario: "loading", page: "asset", symbol: "SOL", ready: "s16-stats-loading" },
  { name: "S17-default", page: "sources", ready: "s17-group-pyth" },
  { name: "S17-refused", scenario: "refused", page: "sources", ready: "s17-group-cmc" },
  { name: "S17-limited", scenario: "limited", page: "sources", ready: "s17-group-cmc" },
  { name: "S17-not-in-plan", scenario: "notinplan", page: "sources", ready: "s17-group-cmc" },
  { name: "S17-down", scenario: "down", page: "sources", ready: "s17-group-cmc" },
  { name: "S17-cached", scenario: "cached", page: "sources", ready: "s17-group-cmc" },
  { name: "S17-slow", scenario: "slow", page: "sources", ready: "s17-group-cmc" },
  { name: "S17-no-server", scenario: "noserver", page: "sources", ready: "s17-group-pyth" },
  { name: "S17-error", scenario: "callsdown", page: "sources", ready: "s17-error" },
  { name: "S17-loading", scenario: "loading", page: "sources", ready: "s17-loading" },
  {
    name: "S17-log",
    scenario: "many",
    page: "sources",
    ready: "s17-log",
    after: async (page) => {
      await page.getByTestId("s17-log-toggle").click();
      await expect(page.getByTestId("s17-log-table")).toBeVisible();
    },
  },
];

for (const shot of SHOTS) {
  test(`draws ${shot.name}`, async ({ page }, info) => {
    if (shot.watch) await page.addInitScript(([k, v]) => localStorage.setItem(k as string, v as string), [WATCH_KEY, VAULT_0]);
    await page.clock.setFixedTime(NOW);
    const q = new URLSearchParams({ case: shot.scenario ?? "default", page: shot.page ?? "market", ...(shot.symbol ? { symbol: shot.symbol } : {}) });
    await page.goto(`/src/features/market/e2e/harness.html?${q}`);
    await expect(page.getByTestId(shot.ready)).toBeVisible();
    await page.waitForTimeout(450);
    if (shot.after) await shot.after(page);
    if (!DIR) return;
    mkdirSync(DIR, { recursive: true });
    const frame = info.project.name === "phone" ? "390" : "1280";
    await page.screenshot({ path: join(DIR, `${shot.name.replace(/^(S\d+)-/, `$1-${frame}-day-`)}.png`), fullPage: shot.page !== "sources" });
  });
}
