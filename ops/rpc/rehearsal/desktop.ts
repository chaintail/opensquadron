/**
 * Isolated public desktop. Run with node --test against a verified local release.
 * Only numeric aggregates and fixed phase labels leave memory.
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { chromium, expect as playwrightExpect, type Page } from "@playwright/test";
import { multisig, type LedgerSize } from "./capacityLedger.ts";
import { origin, serve } from "./capacityProxy.ts";

export const expect = playwrightExpect.configure({ timeout: 18_000 });
export const home = `/s/${multisig}`;
type Site = Awaited<ReturnType<typeof serve>>;
export type Visit = {
  page: Page; site: Site; size: LedgerSize;
  record: (phase: string) => Promise<ReturnType<Site["collect"]>>;
  advance: (ms: number) => Promise<void>;
};

export function rehearsal(scenario: string, size: LedgerSize, check: (visit: Visit) => Promise<void>) {
  test(`${scenario} ${size}`, { timeout: 180_000 }, async () => {
    const { OSQ_CAPACITY_WWW: www, OSQ_CAPACITY_PIN: pin, OSQ_CAPACITY_OUTPUT: output } = process.env;
    assert.ok(www && output && pin && /^[a-f0-9]{64}$/.test(pin), "Use the offline capacity runner");
    const browser = await chromium.launch({
      headless: true, args: ["--no-proxy-server", "--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
    });
    try {
      const context = await browser.newContext({ baseURL: origin, viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
      const history = scenario === "keyless" || scenario === "temporary" || scenario === "delayed" ? scenario : "available";
      const wall = scenario === "archive";
      const site = await serve(context, www, size, history, wall ? "wall" : "fixed");
      const phases: object[] = [];
      try {
        const { rateLimitMax, rateLimitWindowMs } = site.config;
        assert.equal(rateLimitMax, 120);
        assert.equal(rateLimitWindowMs, 60_000);
        const page = await context.newPage();
        let errors = 0;
        page.on("pageerror", () => { errors++; });
        page.setDefaultTimeout(15_000);
        const started = site.now();
        if (!wall) await page.clock.setFixedTime(started);
        const advance = async (ms: number) => {
          site.advance(ms);
          await page.clock.setFixedTime(site.now());
        };
        const record = async (phase: string) => {
          await expect.poll(site.idle).toBe(true);
          const row = site.collect();
          phases.push({ phase, ms: site.now() - started, ...row });
          assert.equal(errors, 0);
          assert.equal(row.faults, 0, phase);
          assert.equal(row.secondaryDenied, 0);
          assert.equal(row.auxiliaryLimited, 0);
          assert.equal(row.marketHistory, row.historyAbsent + row.historyUnavailable + row.historyBusy + row.historyOk);
          assert.equal(row.auxiliary, row.agentLookups + row.marketPrices + row.marketComposite + row.marketHistory);
          assert.equal(row.primary, row.replies + row.publicLimit + row.proxyLimit + row.busy + row.unavailable);
          assert.ok(row.primaryKeys <= 100 && row.secondaryKeys <= 10);
          return row;
        };
        try {
          await check({ page, site, size, record, advance });
        } catch (error) {
          const visible = await page.locator("[data-testid$='-error'], [role='alert'], [data-testid$='-empty']").evaluateAll(
            els => els.slice(0, 6).map(el => el.getAttribute("data-testid")),
          ).catch(() => []);
          console.error("First issue", JSON.stringify({ phases: phases.length, visible, current: site.metrics(), errors }));
          throw error;
        }
        writeFileSync(join(output, `${scenario}-${size}.json`), JSON.stringify({
          version: 1, scenario, pin, size, rateLimitMax, rateLimitWindowMs, phases,
        }) + "\n", { flag: "wx", mode: 0o600 });
      } finally {
        try { await context.close(); }
        finally { await site.close(); }
      }
    } finally { await browser.close(); }
  });
}

export async function exportsReady({ page, size, site }: Visit, latestExecuted = false) {
  await expect(page.getByTestId("s15-row-2")).toBeVisible({ timeout: 45_000 });
  const rows = page.getByTestId(/^s15-row-[0-9]+$/);
  const latest = latestExecuted ? size : size - 1;
  await expect(rows).toHaveCount(latest - 1);
  const indexes = await rows.evaluateAll(els => els.map(el => Number(el.getAttribute("data-testid")!.split("-").at(-1))));
  assert.ok(indexes.every((index, i) => index === latest - i));
  for (const ext of ["csv", "json"]) await expect(page.getByTestId(`s15-export-${ext}`)).toBeEnabled();
  // The SDK group has no rent collector. Its rent status appears only with a verified ledger.
  await expect(page.getByTestId("s15-rent-none")).toBeVisible();
  for (const endpoint of Object.values(site.seen)) {
    assert.equal(endpoint.proposals.size, size);
    assert.equal(endpoint.transactions.size, size);
  }
}

export async function held(page: Page) {
  for (const ext of ["csv", "json"]) await expect(page.getByTestId(`s15-export-${ext}`)).toBeDisabled();
}

export async function paused(page: Page) {
  await held(page);
  assert.equal(await page.getByTestId("s15-rent-none").count(), 0);
  assert.equal(await page.locator('[data-testid^="s15-reclaim-"]:enabled').count(), 0);
}
