/**
 * Renders S12 in every state the spec lists.
 *
 *   node apps/web/src/features/members/tests/capture.ts [directory]
 *
 * Writes the spec's render set (docs/design/screens/cut1/S12-members.md, "Renders") at 1280 and
 * 390 px, plus the loading, error, stale, watch and long states, to the directory
 * (default: the system temp folder, opensquadron-shots/WEB-12). Starts its own Vite dev server.
 * Night renders wait for the night palette in packages/ui-tokens.
 */
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DESKTOP, NARROW, PHONE, chromium, serve, shot, zoom } from "./frames.ts";
import type { Page } from "./frames.ts";

const OUT = process.argv[2] ?? join(tmpdir(), "opensquadron-shots", "WEB-12");
const PORT = 5328;
const BASE = `http://localhost:${PORT}/src/features/members/tests/harness.html`;

const stale = async (p: Page) => {
  await p.evaluate(() => window.__s12.failNow());
  await p.getByTestId("s12-error").waitFor();
};

async function main(): Promise<void> {
  mkdirSync(OUT, { recursive: true });
  const stop = await serve(PORT, "/src/features/members/tests/harness.html");
  const browser = await chromium.launch();
  try {
    const o = (name: string) => join(OUT, name);
    await shot(browser, BASE, DESKTOP, "default", [o("S12-1280-day-default.png")]);
    await shot(browser, BASE, PHONE, "default", [o("S12-390-day-default.png")]);
    for (const state of ["agent", "authority", "limits", "long", "loading", "error", "watch"]) {
      await shot(browser, BASE, PHONE, state, [o(`S12-390-day-${state}.png`)]);
      await shot(browser, BASE, DESKTOP, state, [o(`S12-1280-day-${state}.png`)]);
    }
    await shot(browser, BASE, PHONE, "agent", [o("S12-390-day-stale.png")], stale);
    await shot(browser, BASE, DESKTOP, "agent", [o("S12-1280-day-stale.png")], stale);
    await shot(browser, BASE, NARROW, "limits", [o("S12-320-day-default.png")]);
    await shot(browser, BASE, NARROW, "long", [o("S12-320-day-long.png")]);
    await shot(browser, BASE, PHONE, "agent", [o("S12-390-day-scale130.png")], zoom);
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
