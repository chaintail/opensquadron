/** node packages/ui-web/kit/sheet-check.mjs. Strict Mode and a real browser top layer, no remote hosts. */
import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { chromium } from "playwright-core";

const css = readFileSync(new URL(import.meta.resolve("@opensquadron/ui-tokens/tokens.css")), "utf8");
const script = (await build({
  stdin: {
    contents: `
    import React, { StrictMode, useState } from "react";
    import { createRoot } from "react-dom/client";
    import { KitStyles, Sheet } from "../src/index.ts";
    function Example() {
      const [outer, setOuter] = useState(false);
      const [inner, setInner] = useState(false);
      const [busy, setBusy] = useState(false);
      const [spare, setSpare] = useState(true);
      window.parentOpen = setOuter;
      window.busy = setBusy;
      window.spare = setSpare;
      return <><KitStyles />
        <button id="launch" onClick={() => setOuter(true)}>Start</button>
        <Sheet open={outer} onClose={() => setOuter(false)} title="Review" label="Review" dismissible={!busy}>
          <button id="verify" onClick={() => setInner(true)}>Check</button>
        </Sheet>
        <Sheet open={inner} onClose={() => setInner(false)} title="Details" label="Details">
          <button id="dismiss" onClick={() => setInner(false)}>Close details</button>
        </Sheet>
        {spare && <Sheet open={false} onClose={() => null} label="Unrelated" />}
      </>;
    }
    createRoot(document.getElementById("root")).render(<StrictMode><Example /></StrictMode>);
    `,
    loader: "tsx", resolveDir: import.meta.dirname,
  }, bundle: true, write: false, format: "iife", platform: "browser",
})).outputFiles[0].text;

for (const [width, reducedMotion] of [[390, "reduce"], [1280, "no-preference"]]) {
  test(`stacked reviews protect document scroll and restore keyboard focus at ${width}`, async t => {
    const browser = await chromium.launch({ executablePath: process.env.CHROME || "/usr/bin/google-chrome" });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width, height: 800 }, reducedMotion });
    page.setDefaultTimeout(3000);
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    await page.route("**/*", r => r.abort());
    await page.setContent('<!doctype html><html style="overflow:auto"><head><style>' + css + '</style></head><body style="min-height:200vh"><div id="root"></div></body></html>');
    await page.addScriptTag({ content: script });
    const overflow = () => page.evaluate(() => getComputedStyle(document.documentElement).overflow);
    const focus = () => page.evaluate(() => document.activeElement.id);
    const outer = page.locator('dialog[aria-label="Review"]');
    const inner = page.locator('dialog[aria-label="Details"]');
    await page.locator("#launch").click();
    await outer.waitFor();
    assert.equal(await overflow(), "hidden", "initial sheet");
    await page.locator("#verify").click();
    await inner.waitFor();
    await page.keyboard.press("Escape");
    await inner.waitFor({ state: "hidden" });
    assert.equal(await focus(), "verify");
    assert.equal(await overflow(), "hidden", "parent stays locked after child closes");
    await page.evaluate(() => window.spare(false));
    await page.locator('dialog[aria-label="Unrelated"]').waitFor({ state: "detached" });
    assert.equal(await overflow(), "hidden", "unmounting another closed sheet must not unlock the page");
    await page.evaluate(() => window.parentOpen(false));
    await page.waitForFunction(() => document.querySelector('dialog[aria-label="Review"]').classList.contains("is-closing"));
    await page.evaluate(() => window.parentOpen(true));
    await page.waitForFunction(() => document.querySelector('dialog[aria-label="Review"]').dataset.settled === "true");
    assert.equal(await outer.isVisible(), true);
    assert.equal(await overflow(), "hidden");
    if (width === 390) {
      const grab = await outer.locator(".os-sheet__grab").boundingBox();
      assert.ok(grab);
      await page.mouse.move(grab.x + 70, grab.y + 8);
      await page.mouse.down();
      await page.mouse.move(grab.x + 70, grab.y + 83, { steps: 3 });
      // A request starts while the finger is still on the handle.
      await page.evaluate(() => window.busy(true));
      await outer.getByLabel("Close").waitFor({ state: "detached" });
      await page.mouse.up();
      await page.evaluate(async () => {
        const panel = document.querySelector('dialog[aria-label="Review"] .os-sheet__panel');
        await Promise.allSettled(panel.getAnimations().map(a => a.finished));
      });
      assert.equal(await outer.evaluate(d => d.open && d.querySelector(".os-sheet__panel").style.opacity !== "0"), true,
        "a drag must stop when a wallet request begins");
    }
    await page.evaluate(() => window.busy(true));
    await outer.getByLabel("Close").waitFor({ state: "detached" });
    await page.keyboard.press("Escape");
    assert.equal(await outer.evaluate(d => d.open && !d.classList.contains("is-closing")), true);
    await page.evaluate(() => window.busy(false));
    await outer.getByLabel("Close").waitFor();
    await page.keyboard.press("Escape");
    await outer.waitFor({ state: "hidden" });
    assert.equal(await overflow(), "auto");
    assert.equal(await focus(), "launch");
    if (width === 390) {
      await page.locator("#launch").click();
      await page.waitForFunction(() => document.querySelector('dialog[aria-label="Review"]').dataset.settled === "true");
      const handle = await outer.locator(".os-sheet__grab").boundingBox();
      assert.ok(handle);
      await page.mouse.move(handle.x + 70, handle.y + 8);
      await page.mouse.down();
      await page.mouse.move(handle.x + 70, handle.y + 83, { steps: 3 });
      await page.mouse.up();
      await outer.waitFor({ state: "hidden" });
      assert.equal(await focus(), "launch");
      assert.equal(await overflow(), "auto");
    }
    assert.deepEqual(errors, []);
  });
}
