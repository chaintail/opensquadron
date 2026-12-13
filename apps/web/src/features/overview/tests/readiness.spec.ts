import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";

const HOME = "/s/HSVRjSSZULGUDQ5T2MWno47VnNvdXZWp9hSrvUgnDN7a";
const MISSING = "/s/4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf";
const selectors = {
  receive: 'button[data-testid="s05-receive"]:enabled',
  review: '[data-testid="s05-needs-row-0"]',
  treasury: '[data-testid="s05-nav"]',
};

/**
 * Run unchanged on either side of a layout change. A cold sample starts at navigation
 * in a new browser context. A return sample starts at the route change back to a warm
 * in-memory cache, after the second squadron failed. No inference about live RPC time.
 */
for (let sample = 1; sample <= 3; sample++) {
  test(`readiness with a 1200ms venue, fresh context and warm return ${sample}`, async ({ page }, info) => {
    await page.route(/^https?:\/\/(?!localhost:)/, (route) => route.abort());
    await page.addInitScript(({ home, selectors }) => {
      let start = 0;
      let seen = new Set<string>();
      window.addEventListener("popstate", () => {
        if (location.pathname === home) {
          start = performance.now();
          seen = new Set();
        }
      });
      new MutationObserver(() => {
        if (location.pathname !== home) return;
        for (const [key, selector] of Object.entries(selectors)) {
          if (seen.has(key) || !document.querySelector(selector)?.getClientRects().length) continue;
          performance.measure(`overview-${key}`, { start, end: performance.now() });
          seen.add(key);
        }
      }).observe(document, { attributes: true, childList: true, subtree: true });
    }, { home: HOME, selectors });
    const visit = (path: string) => page.evaluate(path => {
      history.pushState(null, "", path);
      window.dispatchEvent(new PopStateEvent("popstate"));
    }, path);
    const collect = async (n: number) => {
      await expect(page.getByTestId("s05-nav")).toHaveAttribute("aria-label", "$16,587.43");
      await expect(page.getByTestId("s05-receive")).toBeEnabled();
      await expect(page.getByTestId("s05-needs-row-0")).toBeVisible();
      const result = await page.evaluate(({ keys, n }) => ({
        ms: Object.fromEntries(keys.map(k => [k, Math.round(performance.getEntriesByName(`overview-${k}`)[n]?.duration ?? -1)])),
        reads: window.__s05.reads,
      }), { keys: Object.keys(selectors), n });
      for (const time of Object.values(result.ms)) expect(time).toBeGreaterThanOrEqual(0);
      expect(result.reads.useBalances ?? 0).toBe(0);
      return result;
    };

    await page.goto("/src/features/overview/tests/harness.html?state=slow-venue");
    const cold = await collect(0);
    expect(cold.ms.treasury).toBeGreaterThanOrEqual(1200);
    await visit(MISSING);
    await expect(page.getByTestId("s05-error")).toBeVisible();
    await expect(page.getByTestId("s05-nav")).toHaveCount(0);
    await expect(page.getByTestId("s05-receive")).toHaveCount(0);
    await expect(page.getByTestId("s05-needs-row-0")).toHaveCount(0);
    await visit(HOME);
    const warm = await collect(1);
    if (process.env.S05_PROOF) {
      mkdirSync(process.env.S05_PROOF, { recursive: true });
      writeFileSync(join(process.env.S05_PROOF, `${info.project.name}-${sample}.json`), JSON.stringify({ sample, cold, warm }));
    }
  });
}
