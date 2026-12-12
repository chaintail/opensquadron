/**
 * Offline structural verification for QA-01:
 * - Every route in `FIXTURE_ROUTES` points to a real `apps/web/src/features/<name>/route.tsx`
 *   and its `rootTestId` exists in that feature's source tree.
 * - The browser suite runs locally with `npm -w @opensquadron/web run e2e`; the public repository
 *   runs only the offline fixture suite, never a funded rehearsal.
 */
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { FIXTURE_ROUTES } from "./support/routes.ts";

const WEB_ROOT = fileURLToPath(new URL("..", import.meta.url));

function walkTs(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (["e2e", "tests", "check", "renders"].includes(entry.name)) continue;
      out.push(...walkTs(full));
    } else if (/\.tsx?$/.test(entry.name) && !entry.name.endsWith(".test.ts")) {
      out.push(full);
    }
  }
  return out;
}

test("FIXTURE_ROUTES maps every entry to a real feature route.tsx and rootTestId", () => {
  const featuresDir = join(WEB_ROOT, "src/features");
  const seen = new Set<string>();

  for (const route of FIXTURE_ROUTES) {
    assert.ok(!seen.has(route.feature), `Duplicate feature in FIXTURE_ROUTES: ${route.feature}`);
    seen.add(route.feature);
    const routeFile = join(featuresDir, route.feature, "route.tsx");
    assert.equal(existsSync(routeFile), true, `Missing feature route: ${routeFile}`);

    const files = walkTs(join(featuresDir, route.feature));
    const combined = files.map((f) => readFileSync(f, "utf8")).join("\n");
    const needle = route.rootTestId.replace(/-\d+$/, "");
    const hasExact = combined.includes(`"${route.rootTestId}"`) || combined.includes(`'${route.rootTestId}'`);
    const hasTemplate = combined.includes(`${needle}-`);
    assert.ok(hasExact || hasTemplate, `Expected rootTestId "${route.rootTestId}" in apps/web/src/features/${route.feature}`);
  }
  const registered = readdirSync(featuresDir).filter((name) => existsSync(join(featuresDir, name, "route.tsx")));
  assert.deepEqual([...seen].sort(), registered.sort(), "Cover every registered feature in the browser suite.");
});

test("Playwright configs pass --bypass-lock and select isolated ports", () => {
  const fixturesCfg = readFileSync(join(WEB_ROOT, "e2e/playwright.config.ts"), "utf8");
  const rehearsalCfg = readFileSync(join(WEB_ROOT, "e2e/playwright.rehearsal.config.ts"), "utf8");

  assert.match(fixturesCfg, /--bypass-lock/);
  assert.match(fixturesCfg, /5501/);
  assert.match(fixturesCfg, /width:\s*1280/);
  assert.match(fixturesCfg, /width:\s*390/);
  assert.match(fixturesCfg, /CHROME_PATH/);
  assert.doesNotMatch(fixturesCfg, /\/usr\/bin\/google-chrome/);

  assert.match(rehearsalCfg, /5502/);
  assert.match(rehearsalCfg, /vite\.js/);
  assert.match(rehearsalCfg, /preview/);
  assert.doesNotMatch(rehearsalCfg, /\/usr\/bin\/google-chrome/);
});
