/** Exercise the shipped MCP Apps resource in an isolated, offline host. */
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { cardResources } from '@opensquadron/mcp/server';

// Format the schema's decimal strings independently. Converting through Number loses cents.
const dollars = new Intl.NumberFormat('en-US', {
  style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2, roundingMode: 'halfEven',
});
const amount = value => dollars.format(value).replace('-', '−');

export async function checkCard(treasury) {
  const resource = cardResources().find(r => r.name === 'Treasury card');
  assert.ok(resource?.uri.startsWith('ui://'));
  const executablePath = process.env.CHROME_PATH;
  const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  const errors = [];
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(8_000);
    await page.route('**/*', route => { errors.push('unexpected request'); return route.abort(); });
    for (const event of ['pageerror', 'popup', 'dialog', 'download', 'websocket']) page.on(event, () => errors.push(event));
    await page.evaluate(html => {
      const view = document.createElement('iframe');
      view.title = 'OpenSquadron treasury';
      view.setAttribute('sandbox', 'allow-scripts');
      view.style.cssText = 'display:block;border:0;width:390px;height:900px';
      const post = packet => view.contentWindow.postMessage({ jsonrpc: '2.0', ...packet }, '*');
      window.requests = [];
      window.show = result => post({ method: 'ui/notifications/tool-result', params: { structuredContent: result, content: [] } });
      addEventListener('message', event => {
        if (event.source !== view.contentWindow || event.origin !== 'null') return;
        const msg = event.data;
        if (msg?.jsonrpc !== '2.0') return;
        if (msg.method === 'ui/initialize') {
          post({ id: msg.id, result: {
            protocolVersion: '2026-01-26',
            hostInfo: { name: 'OpenSquadron local review', version: '1' },
            hostCapabilities: {}, hostContext: { theme: 'light' },
          } });
        } else if (msg.method === 'ui/notifications/initialized') window.ready = true;
        else if ('id' in msg) window.requests.push(msg.method);
      });
      view.srcdoc = html;
      document.body.appendChild(view);
    }, resource.text);
    await page.waitForFunction(() => window.ready);
    const frame = page.frames()[1];
    assert.ok(frame);
    await page.evaluate(data => window.show(data), treasury);
    await frame.getByTestId('c1').waitFor({ state: 'visible' });
    await frame.evaluate(() => document.fonts.ready);
    for (const width of [320, 390, 640]) {
      await page.locator('iframe').evaluate((el, px) => { el.style.width = px + 'px'; }, width);
      await frame.waitForFunction(px => window.innerWidth === px, width);
      await frame.evaluate(() => new Promise(res => requestAnimationFrame(() => requestAnimationFrame(res))));
      for (const id of ['c1-nav', 'c1-reserves', 'c1-pending']) {
        const line = frame.getByTestId(id);
        assert.ok(await line.isVisible(), id + ' hidden');
        const text = (await line.innerText()).replace(/\s+/g, '');
        if (id === 'c1-pending') assert.equal(text.replace(/\D/g, ''), String(treasury.pendingCount));
        else {
          const observed = /−?\$[0-9,.]+/.exec(text)?.[0];
          const expected = amount(id === 'c1-nav' ? treasury.navUsd : treasury.liquidReservesUsd);
          assert.equal(observed, expected, id + ' differs from the tool result');
        }
      }
      assert.ok(await frame.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'treasury overflow');
    }
    assert.deepEqual(await page.evaluate(() => window.requests), []);
    assert.deepEqual(errors, []);
    return { component: 'C1', widths: [320, 390, 640], source: 'local MCP Apps host' };
  } finally { await browser.close(); }
}
