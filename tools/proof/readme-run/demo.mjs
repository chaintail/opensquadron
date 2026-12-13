import { createRequire } from "node:module";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";

export async function checkDemo() {
  const repo = process.cwd();
  const require = createRequire(join(repo, "package.json"));
  const { chromium } = require("playwright");
  const snapshot = JSON.parse(await readFile(join(repo, "packages/contracts/fixtures/core/snapshot.json")));
  const base = "http://127.0.0.1:5173";
  const browser = await chromium.launch();
  try {
    for (const [width, height] of [[1280, 800], [390, 844]]) {
      const context = await browser.newContext({ viewport: { width, height }, reducedMotion: "reduce", serviceWorkers: "block" });
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", e => errors.push(e.name));
      await page.route("**/*", route => new URL(route.request().url()).origin === base ? route.continue() : route.abort());
      const squad = base + "/s/" + snapshot.multisig;
      const response = await page.goto(squad);
      assert.equal(response?.status(), 200);
      await page.getByTestId("s05").waitFor({ timeout: 30_000 });
      const link = page.locator('a[href="/s/' + snapshot.multisig + '/proposals"]').filter({ visible: true }).first();
      await link.click({ timeout: 15_000 });
      await page.getByTestId("s09-row-6").waitFor({ timeout: 15_000 });
      assert.equal(new URL(page.url()).pathname, "/s/" + snapshot.multisig + "/proposals");
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      assert.deepEqual(errors, []);
      await context.close();
    }
    console.log("PASS server-health=1 demo-overview=2 demo-proposals=2 wallets=0");
  } finally {
    await browser.close();
  }
}
