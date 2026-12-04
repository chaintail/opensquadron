/**
 * Captures the address book at 390 and 1280 px in each state against the development server.
 * Usage: node shot.ts <base-url> <out-dir>.
 */
import { chromium } from "playwright-core";
import type { Page } from "playwright-core";

const base = process.argv[2] ?? "http://localhost:5252";
const out = process.argv[3] ?? "/tmp/claude-1000/opensquadron-shots/WEB-22";
const KEY = "opensquadron.addressbook.v1";
const A = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const B = "EZJDf8Rnm4bXgJvTLfwYWZvdfe6X3w46Xbx8Ghnbv7qL";
const C = "4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf";
const THREE = [{ label: "Payroll", address: A }, { label: "Landlord", address: B }, { label: "Accountant with a long firm name", address: C }];

type Scenario = { name: string; saved?: string; blocked?: boolean; run?: (p: Page) => Promise<void> };
const scenarios: Scenario[] = [
  { name: "empty" },
  { name: "list", saved: JSON.stringify(THREE) },
  { name: "problem", saved: JSON.stringify(THREE), run: async (p) => { await p.getByTestId("ab-label").fill("New"); await p.getByTestId("ab-address").fill("7xKXtg2CW87"); await p.getByTestId("ab-submit").click(); } },
  { name: "edit", saved: JSON.stringify(THREE), run: async (p) => { await p.getByRole("button", { name: "Edit Landlord" }).click(); await p.waitForTimeout(500); } },
  { name: "removed", saved: JSON.stringify(THREE), run: async (p) => { await p.getByRole("button", { name: "Edit Landlord" }).click(); await p.getByTestId("ab-remove").click(); await p.waitForTimeout(500); } },
  { name: "unreadable", saved: "{not json" },
  { name: "blocked", blocked: true },
];

const browser = await chromium.launch({ executablePath: "/usr/bin/google-chrome", args: ["--no-sandbox"] });
for (const size of [{ n: "390", w: 390, h: 844, zoom: 1 }, { n: "1280", w: 1280, h: 800, zoom: 1 }, { n: "320", w: 320, h: 640, zoom: 1, only: ["list"] }, { n: "390", w: 390, h: 844, zoom: 1.3, tag: "scale130", only: ["list"] }]) {
  for (const s of scenarios) {
    if (size.only && !size.only.includes(s.name)) continue;
    const ctx = await browser.newContext({ viewport: { width: size.w, height: size.h }, deviceScaleFactor: 2, hasTouch: size.w < 900, isMobile: size.w < 900 });
    const page = await ctx.newPage();
    try {
      if (s.saved !== undefined) await page.addInitScript(([k, v]) => localStorage.setItem(k as string, v as string), [KEY, s.saved]);
      if (s.blocked) await page.addInitScript(() => Object.defineProperty(window, "localStorage", { get() { throw new Error("blocked"); } }));
      await page.goto(`${base}/src/features/addressbook/check/harness.html`);
      await page.getByTestId("ab").waitFor();
      if (size.zoom !== 1) await page.evaluate((z) => { document.body.style.zoom = String(z); }, size.zoom);
      await s.run?.(page);
      await page.waitForTimeout(300);
      await page.screenshot({ path: `${out}/S14-book-${size.n}-day-${size.tag ?? s.name}.png` });
      console.log("ok", size.n, size.tag ?? s.name);
    } catch (e) {
      console.log("FAIL", size.n, s.name, String(e).split("\n")[0]);
    }
    await ctx.close();
  }
}
await browser.close();
