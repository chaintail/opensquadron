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
  try { return await renderCard(browser, resource, treasury); }
  finally { await browser.close(); }
}

/** Render the actual resource bytes returned by the host with the tool's structured result. */
export async function renderCard(browser, resource, result, draftCheck) {
  const proposal = result.kind === 'proposal';
  const draft = result.kind === 'draft';
  const id = draft ? 'c4' : proposal ? 'c2' : 'c1';
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' });
  const errors = [];
  try {
    page.setDefaultTimeout(8_000);
    await page.route('**/*', route => { errors.push('unexpected request'); return route.abort(); });
    for (const event of ['pageerror', 'popup', 'dialog', 'download', 'websocket']) page.on(event, () => errors.push(event));
    if (draft) await page.clock.setFixedTime(new Date(result.observedAt));
    await page.evaluate(({ html, draft }) => {
      const view = document.createElement('iframe');
      view.title = 'OpenSquadron result';
      view.setAttribute('sandbox', 'allow-scripts');
      view.style.cssText = 'display:block;border:0;width:390px;height:900px';
      const post = packet => view.contentWindow.postMessage({ jsonrpc: '2.0', ...packet }, '*');
      window.requests = [];
      window.show = params => post({ method: 'ui/notifications/tool-result', params });
      addEventListener('message', event => {
        if (event.source !== view.contentWindow || event.origin !== 'null') return;
        const msg = event.data;
        if (msg?.jsonrpc !== '2.0') return;
        if (msg.method === 'ui/initialize') {
          post({ id: msg.id, result: {
            protocolVersion: '2026-01-26',
            hostInfo: { name: 'OpenSquadron local review', version: '1' },
            hostCapabilities: draft ? { openLinks: {} } : {}, hostContext: { theme: 'light' },
          } });
        } else if (msg.method === 'ui/notifications/initialized') window.ready = true;
        else if ('id' in msg) {
          window.requests.push({ method: msg.method, url: msg.params?.url });
          if (draft && msg.method === 'ui/open-link') post({ id: msg.id, result: {} });
        }
      });
      view.srcdoc = html;
      document.body.appendChild(view);
    }, { html: resource.text, draft });
    await page.waitForFunction(() => window.ready);
    const frame = page.frames()[1];
    assert.ok(frame);
    await page.evaluate(data => window.show(data), draft ? draftCheck.reply : { structuredContent: result, content: [] });
    await frame.getByTestId(id).waitFor({ state: 'visible' });
    await frame.evaluate(() => document.fonts.ready);
    for (const width of [320, 390, 640]) {
      await page.locator('iframe').evaluate((el, px) => { el.style.width = px + 'px'; }, width);
      await frame.waitForFunction(px => window.innerWidth === px, width);
      await frame.evaluate(() => new Promise(res => requestAnimationFrame(() => requestAnimationFrame(res))));
      if (draft) {
        assert.equal(await frame.getByTestId('c4-hold').count(), 0);
        assert.ok(await frame.getByTestId('c4-wallet-link').isVisible());
        assert.ok(await frame.getByTestId('c4-wallet-link').getAttribute('href') === result.link);
        assert.equal(await frame.getByTestId('c4-expiry').innerText(), 'Expires in 5:00');
        await draftCheck.inspect(frame);
      } else if (proposal) {
        const text = async name => {
          const line = frame.getByTestId('c2-' + name);
          assert.ok(await line.isVisible(), name + ' hidden');
          return (await line.innerText()).replace(/\s+/g, ' ').trim();
        };
        assert.equal(await text('index'), '#' + result.index);
        assert.match(await text('title'), /\b0\.10* SOL\b/);
        assert.equal(await text('status'), 'Voting');
        assert.ok((await text('approvals')).includes(result.approvals.approved + ' of ' + result.approvals.threshold));
      } else {
        for (const key of ['c1-nav', 'c1-reserves', 'c1-pending']) {
          const line = frame.getByTestId(key);
          assert.ok(await line.isVisible(), key + ' hidden');
          const text = (await line.innerText()).replace(/\s+/g, '');
          if (key === 'c1-pending') assert.equal(text.replace(/\D/g, ''), String(result.pendingCount));
          else {
            const observed = /−?\$[0-9,.]+/.exec(text)?.[0];
            const expected = amount(key === 'c1-nav' ? result.navUsd : result.liquidReservesUsd);
            assert.equal(observed, expected, key + ' differs from the tool result');
          }
        }
      }
      if (!draft && result.link.startsWith('https://')) {
        assert.equal(await frame.getByTestId(id + '-open').getAttribute('href'), result.link);
      }
      assert.ok(await frame.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), id + ' overflow');
    }
    assert.deepEqual(await page.evaluate(() => window.requests), []);
    let opened;
    if (draft) {
      const review = frame.getByTestId('c4-wallet-link');
      await review.press('Enter');
      await page.waitForFunction(() => window.requests.length > 0);
      const requests = await page.evaluate(() => window.requests);
      assert.ok(requests.length === 1 && requests[0].method === 'ui/open-link' && requests[0].url === result.link);
      opened = requests[0].url;
      await page.clock.setFixedTime(new Date(result.expiresAt));
      await frame.getByText('Draft expired', { exact: true }).waitFor();
      assert.equal(await review.count() + await frame.getByTestId('c4-hold').count(), 0);
      assert.ok(await frame.getByTestId('c4-redraft').isVisible());
      assert.equal(await page.evaluate(() => window.requests.length), 1);
    }
    assert.deepEqual(errors, []);
    return { component: id.toUpperCase(), widths: [320, 390, 640], source: 'local MCP Apps host', ...(opened && { opened }) };
  } finally { await page.close(); }
}
