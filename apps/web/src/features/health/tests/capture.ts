/**
 * Renders S13 in every state the spec lists.
 *
 *   node apps/web/src/features/health/tests/capture.ts [directory]
 *
 * Writes the spec's render set (docs/design/screens/cut1/S13-health.md, "Renders") at 1280 and
 * 390 px, plus the loading, error, stale, watch and empty states, to the directory
 * (default: the system temp folder, opensquadron-shots/WEB-12). Starts its own Vite dev server.
 * Night renders wait for the night palette in packages/ui-tokens.
 */
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DESKTOP, NARROW, PHONE, chromium, serve, shot, zoom } from "../../members/tests/frames.ts";
import type { Page } from "../../members/tests/frames.ts";

const OUT = process.argv[2] ?? join(tmpdir(), "opensquadron-shots", "WEB-12");
const PORT = 5329;
const BASE = `http://localhost:${PORT}/src/features/health/tests/harness.html`;

const stale = async (p: Page) => {
  await p.evaluate(() => window.__s12.failNow());
  await p.getByTestId("s13-error").waitFor();
};

async function main(): Promise<void> {
  mkdirSync(OUT, { recursive: true });
  const stop = await serve(PORT, "/src/features/health/tests/harness.html");
  const browser = await chromium.launch();
  try {
    const o = (name: string) => join(OUT, name);
    await shot(browser, BASE, DESKTOP, "pass", [o("S13-1280-day-default.png")]);
    await shot(browser, BASE, PHONE, "pass", [o("S13-390-day-default.png")]);
    const names: Record<string, string> = { warn: "warn", danger: "danger", lingering: "lingering" };
    for (const state of ["warn", "danger", "lingering", "stale-approved", "all", "empty", "loading", "error", "watch", "nonmember"]) {
      const n = names[state] ?? state;
      await shot(browser, BASE, PHONE, state, [o(`S13-390-day-${n}.png`)]);
      await shot(browser, BASE, DESKTOP, state, [o(`S13-1280-day-${n}.png`)]);
    }
    await shot(browser, BASE, PHONE, "danger", [o("S13-390-day-stale.png")], stale);
    await shot(browser, BASE, DESKTOP, "danger", [o("S13-1280-day-stale.png")], stale);
    await shot(browser, BASE, NARROW, "lingering", [o("S13-320-day-default.png")]);
    await shot(browser, BASE, PHONE, "lingering", [o("S13-390-day-scale130.png")], zoom);
    console.log(`renders: ${OUT}`);
  } finally {
    await browser.close();
    stop();
  }
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
