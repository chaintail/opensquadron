#!/usr/bin/env node
// Exercise the generated page with all outbound traffic blocked.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium, webkit } from 'playwright';

const file = resolve(process.argv[2], 'iPhone.html');
const url = pathToFileURL(file).href;
const report = JSON.parse(readFileSync(resolve(process.argv[2], 'measurements.json')));
assert.equal(createHash('sha256').update(readFileSync(file)).digest('hex'), report.sha256);
assert.equal(report.sizes.length, 54);

async function geometry(page) {
  return page.evaluate(() => {
    const shown = [...document.querySelectorAll('h1, h2, p, label, select, summary, dt, dd, code')].filter(
      element => element.getBoundingClientRect().width > 0);
    const out = shown.filter(element => {
      const rect = element.getBoundingClientRect();
      return rect.left < -1 || rect.right > innerWidth + 1 || element.scrollWidth > element.clientWidth + 1;
    }).map(item => item.id || item.tagName);
    for (const select of document.querySelectorAll('select')) {
      const canvas = document.createElement('canvas').getContext('2d');
      const style = getComputedStyle(select);
      canvas.font = [style.fontWeight, style.fontSize, style.fontFamily].join(' ');
      const needed = canvas.measureText(select.selectedOptions[0].text).width
        + parseFloat(style.paddingLeft) + parseFloat(style.paddingRight) + 18;
      if (needed > select.clientWidth) out.push(select.id + ' selected text');
    }
    if (document.documentElement.scrollWidth > innerWidth) out.push('horizontal scroll');
    return out;
  });
}

for (const [name, engine, width, colorScheme] of [
  ['desktop', chromium, 1024, 'light'], ['phone', webkit, 390, 'dark'], ['compact', chromium, 320, 'light'],
]) {
  const browser = await engine.launch({ headless: true, ...(engine === chromium ? { executablePath: process.env.CHROME } : {}) });
  try {
    const context = await browser.newContext({
      viewport: { width, height: width > 800 ? 800 : 844 }, colorScheme,
      serviceWorkers: 'block', offline: true,
    });
    const attempts = [];
    const errors = [];
    const page = await context.newPage();
    page.setDefaultTimeout(4500);
    await context.route('**/*', route => {
      if (route.request().url().startsWith(url)) return route.continue();
      attempts.push(route.request().method());
      return route.abort();
    });
    page.on('pageerror', error => errors.push(error.name));
    page.on('popup', () => errors.push('popup'));
    page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text().slice(0, 95)); });
    await page.goto(url);
    assert.equal(await page.locator('#rehearsal').isVisible(), true, JSON.stringify(errors));
    assert.equal(await page.locator('input:not([type=radio]),a,button,form,iframe').count(), 0);
    assert.equal(await page.locator('#status').textContent(), 'Fits this example');
    assert.deepEqual(await geometry(page), []);
    if (engine === chromium) {
      await page.keyboard.press('Tab');
      assert.equal(await page.evaluate(() => document.activeElement.value), 'phantom');
      await page.keyboard.press('ArrowRight');
      assert.equal(await page.evaluate(() => document.activeElement.value), 'solflare');
      await page.keyboard.press('Tab');
      assert.equal(await page.evaluate(() => document.activeElement.id), 'action');
      assert.equal(await page.evaluate(() => document.activeElement.matches(':focus-visible')), true);
    }
    await page.locator('summary').click();
    for (const row of report.sizes) {
      await page.locator('input[value=' + row.provider + ']').check();
      await page.selectOption('#action', row.id);
      await page.selectOption('#session', String(row.chars));
      assert.equal(await page.locator('#estimate').textContent(), row.upper.toLocaleString('en-US'));
      assert.equal(await page.locator('#status').textContent(), row.upper > 2048
        ? 'Over the app limit' : 2048 - row.upper < 32 ? 'Very little room' : 'Fits this example');
      assert.equal(await page.locator('#payload').textContent(), row.payload.toLocaleString('en-US'));
      assert.deepEqual(await geometry(page), [], name + ' ' + row.id);
    }
    await page.selectOption('#action', 'four');
    assert.match(await page.locator('#advice').textContent(), /earlier submission/);
    await page.selectOption('#action', 'long');
    assert.match(await page.locator('#advice').textContent(), /existing proposal/);
    await page.goto(url + '?transaction=untrusted');
    assert.equal(await page.locator('#rehearsal').isVisible(), false);
    // Neither a scriptless preview nor a non-file document can activate the controls.
    const other = await context.newPage();
    await other.setContent(readFileSync(file, 'utf8'));
    assert.equal(await other.locator('#rehearsal').isVisible(), false);
    assert.equal(await other.locator('#blocked').isVisible(), true);
    const noScript = await browser.newPage({ javaScriptEnabled: false, offline: true });
    await noScript.goto(url);
    assert.equal(await noScript.locator('#rehearsal').isVisible(), false);
    assert.equal(await noScript.locator('#blocked').isVisible(), true);
    await noScript.close();
    assert.equal(await page.locator('#blocked').isVisible(), true);
    await page.goto(url);
    await page.evaluate(() => { location.hash = 'untrusted'; });
    await page.locator('#blocked').waitFor();
    assert.equal(await page.locator('#rehearsal').isVisible(), false);
    assert.deepEqual(attempts, []);
    assert.deepEqual(errors, []);
    console.log('ok', name, width, '54 combinations, geometry, no network and unexpected inputs refused');
    await context.close();
  } finally {
    await browser.close();
  }
}
