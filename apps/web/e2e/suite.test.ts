/**
 * Offline structural verification for QA-01:
 * - Every route in `FIXTURE_ROUTES` points to a real `apps/web/src/features/<name>/route.tsx`
 *   and its `rootTestId` exists in that feature's source tree.
 * - The CI workflow `.github/workflows/web-e2e.yml` uses only self-hosted runners
 *   `[self-hosted, linux, x64, opensquadron-ci]`, runs `npm -w @opensquadron/web run e2e`,
 *   schedules the rehearsal approve job, and loads its voter key exclusively from a CI secret.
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
  assert.ok(FIXTURE_ROUTES.length >= 18, `Expected at least 18 merged feature routes, got ${FIXTURE_ROUTES.length}`);
});

test("CI workflow targets self-hosted runners only and wires fixture e2e plus scheduled rehearsal secret", () => {
  const workflowPath = join(WEB_ROOT, "../../.github/workflows/web-e2e.yml");
  const yaml = readFileSync(workflowPath, "utf8");

  const runsOnLines = [...yaml.matchAll(/^\s*runs-on:\s*(.+)$/gm)].map((m) => m[1]!.trim());
  assert.equal(runsOnLines.length, 3, "Expected three CI jobs (fixtures, testkit rehearsal, scheduled mainnet rehearsal)");
  for (const line of runsOnLines) {
    assert.equal(line, "[self-hosted, linux, x64, opensquadron-ci]");
  }
  assert.doesNotMatch(yaml, /ubuntu-latest|ubuntu-24\.04|ubuntu-22\.04|macos-|windows-/i);
  assert.match(yaml, /npm -w @opensquadron\/web run e2e/);
  assert.match(yaml, /^\s*schedule:\s*$/m);
  assert.match(yaml, /cron:/);
  assert.match(yaml, /OSQ_REHEARSAL_VOTER_KEY:\s*\$\{\{\s*secrets\.REHEARSAL_VOTER_KEY\s*\}\}/);
  assert.match(yaml, /playwright\.rehearsal\.config\.ts/);
  assert.doesNotMatch(yaml, /fast\.yml|cancel-stale\.yml|android-release\.yml/);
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
