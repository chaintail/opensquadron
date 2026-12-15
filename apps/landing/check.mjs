/** Offline acceptance of the static home page. No production clicks or uploads. */
import assert from 'node:assert/strict';
import { readFile, readdir, lstat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { chromium, webkit } from 'playwright';

const site = new URL('./site/', import.meta.url);
const file = new URL('index.html', site);
assert.deepEqual(await readdir(site), ['index.html']);
assert.ok((await lstat(file)).isFile());
const body = await readFile(file);
const digest = createHash('sha256').update(body).digest('hex');
const url = 'https://landing.invalid/';
const origin = 'https://app.opensquadron.com/';
const project = 'https://github.com/chaintail/opensquadron';
const sizes = [[320, 568], [375, 667], [390, 844], [768, 1024], [1280, 800], [1440, 900]];
const modes = ['reduce', 'no-preference'];

for (const engine of [chromium, webkit]) {
  const executablePath = engine === chromium && process.env.CHROME_PATH;
  const browser = await engine.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  try {
    for (const reducedMotion of modes) {
      const context = await browser.newContext({ reducedMotion, serviceWorkers: 'block', permissions: [] });
      const unexpected = [];
      await context.route('**/*', route => {
        if (route.request().url() === url) return route.fulfill({ contentType: 'text/html', body });
        unexpected.push(route.request().resourceType());
        return route.abort();
      });
      const page = await context.newPage();
      page.setDefaultTimeout(6_000);
      page.on('pageerror', () => unexpected.push('script error'));
      await page.goto(url);
      const splash = page.locator('.os-splash');
      assert.equal(await page.getByRole('img', { name: 'OpenSquadron', exact: true }).count(), 1);
      const primary = page.getByRole('link', { name: 'Open app', exact: true });
      assert.equal(await page.getByRole('heading', { level: 1 }).count(), 1);
      assert.equal(await primary.getAttribute('href'), origin.slice(0, -1));
      const targets = await page.locator('a').evaluateAll(nodes => nodes.map(a => a.href).sort());
      assert.deepEqual(targets, [origin, project, project, 'https://tryfolio.io/',
        origin + 'squadrons', project + '#the-agent-key', project + '/tree/main/apps/android'].sort());
      if (reducedMotion === 'reduce') {
        assert.ok(await splash.isHidden());
        assert.equal(await page.evaluate(() => document.getAnimations().length), 0);
      } else {
        await splash.waitFor({ state: 'hidden' });
        await page.reload();
        assert.ok(await splash.isHidden(), 'returning within a tab should skip the intro');
        await page.addInitScript(() => {
          Object.defineProperty(window, 'sessionStorage', {
            get() { throw new DOMException('Unavailable', 'SecurityError'); },
          });
        });
        await page.reload();
        assert.ok(await splash.isVisible());
        await page.keyboard.press('Tab');
        assert.ok(await splash.isHidden(), 'keyboard entry should skip the intro');
        assert.ok(await page.evaluate(() => {
          const first = document.querySelector('.star');
          const r = first.getBoundingClientRect();
          return document.activeElement === first &&
            first.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
        }), 'focused link must be visible and clickable');
        await page.reload();
        await page.mouse.click(20, 20);
        assert.ok(await splash.isHidden(), 'one click clears the intro');
        assert.equal(page.url(), url);
        await page.reload();
        await page.keyboard.press('Escape');
        assert.ok(await splash.isHidden(), 'Escape clears the intro');
      }
      for (const [width, height] of sizes) {
        await page.setViewportSize({ width, height });
        await page.evaluate(() => new Promise(res => requestAnimationFrame(() => requestAnimationFrame(res))));
        const layout = await page.evaluate(() => ({
          width: document.documentElement.scrollWidth,
          hits: [...document.querySelectorAll('a')].map(el => {
            const r = el.getBoundingClientRect();
            return [r.width, r.height, r.left, r.right, r.bottom];
          }),
        }));
        assert.ok(layout.width <= width + 1, 'horizontal overflow at ' + width);
        for (const [w, h, left, right] of layout.hits) {
          assert.ok(left >= -1 && right <= width + 1, 'a link is clipped at ' + width);
          assert.ok(w >= 44 && h >= 44, 'undersized link at ' + width + ', height ' + h);
        }
        if (height >= 568) {
          const cta = await primary.boundingBox();
          assert.ok(cta && cta.height + cta.y <= height, 'entry below fold at ' + width);
        }
        await primary.click({ trial: true });
        await page.evaluate(() => scrollTo(0, 0));
        assert.deepEqual(unexpected, []);
        console.log('✔', engine.name(), reducedMotion, width);
      }
      await context.close();
    }
  } finally { await browser.close(); }
}
console.log('sha256=' + digest);
