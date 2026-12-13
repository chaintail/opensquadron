/** Real wallet discovery and sign-in prompts, backed only by a disposable test key. */
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { JUPITER_BUILD_URL, WSOL_MINT } from '@opensquadron/swap';
import { base58, walletScript } from '../../../apps/web/src/features/connect/e2e/harness/wallet.ts';
import { multisig } from './loopback.mjs';
import { buyMint, transfer, vault } from './ledger.mjs';

export function identity() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const bytes = [...publicKey.export({ format: 'der', type: 'spki' }).subarray(-32)];
  const wallet = base58(bytes);
  const proofs = [];
  const attempts = { message: 0, transaction: 0 };
  return {
    wallet, proofs, attempts,
    async install(page, fixture, consent) {
      const { origin, now } = fixture;
      // Observe the disposable wallet before the application discovers it. There is
      // no key or host function in this browser capable of signing transactions.
      await page.exposeFunction('__refuseTransaction', () => { attempts.transaction++; throw new Error('No transactions'); });
      await page.addInitScript(`
        window.addEventListener('wallet-standard:register-wallet', event => {
          event.detail({ register(wallet) {
            wallet.features['solana:signTransaction'].signTransaction = () => window.__refuseTransaction();
            window.__refusalInstalled = true;
          } });
        }, { once: true });
      ` + walletScript(['Phantom'], bytes));
      await page.exposeFunction('__memberProof', async raw => {
        attempts.message++;
        const message = Buffer.from(raw).toString('utf8');
        const oauth = consent?.current;
        const url = new URL(page.url());
        assert.equal(url.origin, origin);
        assert.ok(oauth ? /^\/oauth\/interaction\/[A-Za-z0-9_-]+$/.test(url.pathname) : url.pathname === '/ai-apps');
        const statement = oauth
          ? `Connect to OpenSquadron with read permission for squadron ${multisig}. Client: ${oauth}.`
          : `Sign in to OpenSquadron for member services at ${origin} in this tab.`;
        const lines = message.split('\n');
        const nonce = lines[8]?.slice('Nonce: '.length);
        const issued = lines[9]?.slice('Issued At: '.length);
        const expires = lines[10]?.slice('Expiration Time: '.length);
        const expected = [
          url.host + ' wants you to sign in with your Solana account:', wallet, '', statement, '',
          'URI: ' + origin + (oauth ? url.pathname : '/'), 'Version: 1', 'Chain ID: mainnet',
          'Nonce: ' + nonce, 'Issued At: ' + issued, 'Expiration Time: ' + expires,
          ...(oauth ? ['Request ID: ' + url.pathname.split('/').at(-1)] : []),
        ].join('\n');
        assert.ok(Buffer.from(expected).equals(Buffer.from(raw)));
        assert.ok((oauth ? /^[a-f0-9]{48}$/ : /^[a-f0-9]{32}$/).test(nonce));
        assert.ok(Math.abs(now() - Date.parse(issued)) < 30_000 && Date.parse(expires) > now());
        assert.ok(Math.abs(Date.parse(expires) - Date.parse(issued) - (oauth ? 300_000 : 600_000)) < 100);
        if (consent?.mode === 'reject') throw new Error('Private test wallet details');
        if (consent?.mode === 'pending') {
          await new Promise(resolve => { consent.release = resolve; });
          throw new Error('Dismissed wallet prompt');
        }
        if (consent) assert.equal(consent.mode, 'allow');
        assert.ok(!proofs.includes(message));
        proofs.push(message);
        return [...sign(null, Buffer.from(raw), privateKey)];
      });
    },
  };
}

export async function layout(page, width) {
  await page.setViewportSize({ width, height: width < 600 ? 760 : 900 });
  assert.ok(await page.evaluate(() => {
    if (document.documentElement.scrollWidth > innerWidth + 1) return false;
    const controls = [...document.querySelectorAll('main button, main select, main textarea')];
    return controls.length > 0 && controls.every(el => {
      const box = el.getBoundingClientRect();
      return !box.width || (box.left >= 0 && box.right <= innerWidth + 1 && box.width >= 44 && box.height >= 44);
    });
  }), 'viewport or touch targets');
}

export async function privateStorage(page, values) {
  const stored = await page.evaluate(() => [location.href, document.cookie, ...Object.values(localStorage), ...Object.values(sessionStorage)].join('\n'));
  for (const value of values) assert.ok(value && !stored.includes(value) && !stored.includes(JSON.stringify(value).slice(1, -1)));
}

export async function consentPage(page, url, fixture, clientId) {
  const response = await page.goto(url);
  assert.equal(response.status(), 200);
  const headers = response.headers();
  assert.equal(headers['referrer-policy'], 'no-referrer');
  assert.equal(headers['cache-control'], 'no-store');
  assert.match(headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.equal(new URL(page.url()).search, '');
  await page.getByRole('heading', { name: 'Allow read access?' }).waitFor();
  const content = await page.locator('main').innerText();
  assert.ok(content.includes('Local assistant') && content.includes(fixture.assistant));
  assert.ok(content.includes(clientId.slice(0, 5) + '…' + clientId.slice(-5)));
  assert.ok(content.includes('prepare drafts') && !content.includes('Propose (write)'));
  assert.ok(content.includes('Signing in creates no proposal') && content.includes('hold Remove'));
  await page.getByRole('combobox', { name: 'Wallet' }).getByText('Phantom').waitFor({ state: 'attached' });
  await page.getByRole('textbox', { name: 'Squadron address' }).fill(multisig);
  assert.ok(await page.locator('#multisig').evaluate(el => el.scrollHeight <= el.clientHeight + 1));
  const button = page.getByRole('button', { name: 'Connect wallet and sign in' });
  await page.keyboard.press('Tab');
  assert.ok(await button.evaluate(el => el === document.activeElement && getComputedStyle(el).outlineStyle !== 'none'));
  return button;
}

export async function configureWeb(page, fixture) {
  await page.addInitScript(origin => {
    if (location.origin === origin) localStorage.setItem('opensquadron.settings.v1', JSON.stringify({
      version: 1, network: 'mainnet-beta', explorer: 'solscan', theme: 'day', serverUrl: origin,
      rpcPrimary: 'https://test-vault-a.invalid', rpcSecondary: 'https://test-vault-b.invalid',
    }));
  }, fixture.origin);
}

export async function openMember(context, fixture, identity) {
  const page = await context.newPage();
  await identity.install(page, fixture);
  await configureWeb(page, fixture);
  await page.clock.install();
  await page.goto(fixture.origin + '/connect');
  await page.getByTestId('s01-wallet-phantom').click();
  await page.getByRole('heading', { name: 'Connected' }).waitFor();
  await page.evaluate(() => {
    history.pushState(null, '', '/ai-apps');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  const address = page.getByTestId('s27-address');
  await address.waitFor();
  assert.equal(await address.textContent(), fixture.origin + '/mcp');
  assert.equal(identity.proofs.length, 0);
  return page;
}

async function hold(page, action, until) {
  await page.bringToFront();
  await action.and(page.locator(':enabled')).waitFor();
  await action.focus();
  assert.ok(await action.evaluate(el => el === document.activeElement && !document.hidden));
  await page.keyboard.down('Space');
  try { await until.waitFor(); } finally { await page.keyboard.up('Space'); }
}

export async function manage(page, fixture, clientId, who, stats, outcome) {
  const count = stats.sessions;
  stats.genesis.clear();
  await page.getByTestId('s27-sign-in').click();
  const dialog = page.getByTestId('member-sign-in');
  await dialog.waitFor();
  assert.ok((await dialog.innerText()).includes(who.wallet));
  assert.equal(stats.sessions, count);
  const row = page.getByTestId('s27-client-' + clientId);
  await hold(page, page.getByTestId('member-sign-hold'), row);
  const content = await row.innerText();
  assert.ok(content.includes('Local assistant') && content.includes('Read') && !content.includes('Propose'));
  assert.equal(stats.sessions, count + 1);
  assert.ok(stats.genesis.size === 2);
  await layout(page, outcome === 'remove' ? 390 : 1280);
  await privateStorage(page, [...who.proofs, ...stats.tokens]);
  if (outcome === 'remove') {
    const button = page.getByTestId('s27-client-remove-' + clientId);
    await button.click();
    assert.equal(stats.deletes, 0);
    await hold(page, button, page.getByTestId('s27-clients-empty'));
    assert.equal(stats.deletes, 1);
    assert.equal(fixture.grants(), 0);
  }
  if (outcome === 'expire') {
    fixture.advance(601_000);
    await page.clock.fastForward(601_000);
  } else {
    await page.getByTestId('s27-sign-out').click();
  }
  await page.getByTestId('s27-session').waitFor();
  assert.equal(await row.count(), 0);
}

export async function restrictBrowser(context, fixture) {
  const stats = { rejected: 0, deletes: 0, sessions: 0, genesis: new Set(), tokens: new Set(), private: new Set(),
    expectedLimit: undefined, quoteLimits: [] };
  context.setDefaultTimeout(10_000);
  await context.routeWebSocket('**/*', socket => { stats.rejected++; return socket.close(); });
  context.on('page', page => {
    for (const event of ['pageerror', 'popup', 'dialog', 'download', 'websocket']) page.on(event, () => stats.rejected++);
  });
  await context.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url());
    const reject = (stage = 'origin') => {
      stats.rejected++;
      console.error('not ok unexpected browser request', stage);
      return route.abort();
    };
    const data = req.url() + '\n' + (req.postData() ?? '') + '\n' + JSON.stringify(req.headers());
    if (data.includes('#d=') || data.includes('expiresAt=') || data.includes(transfer.memo) ||
        [...stats.private].some(value => data.includes(value))) return reject('draft data');
    // A browser quote stays inside this context. Prove the requested limit and fail locally.
    if (url.origin + url.pathname === JUPITER_BUILD_URL) {
      const p = url.searchParams;
      const headers = await req.allHeaders();
      if (stats.expectedLimit === undefined || req.method() !== 'GET' || headers.authorization || headers.cookie ||
          p.get('taker') !== vault || p.get('inputMint') !== WSOL_MINT || p.get('outputMint') !== buyMint ||
          p.get('amount') !== '250000000' || p.getAll('slippageBps').length !== 1 ||
          p.get('slippageBps') !== String(stats.expectedLimit)) return reject('quote terms');
      stats.quoteLimits.push(p.get('slippageBps'));
      return route.fulfill({ status: 400, headers: { 'access-control-allow-origin': fixture.origin }, json: { error: 'Offline' } });
    }
    if (['https://test-vault-a.invalid', 'https://test-vault-b.invalid'].includes(url.origin)) {
      const headers = { 'access-control-allow-origin': fixture.origin, 'access-control-allow-headers': '*', 'access-control-allow-methods': 'POST' };
      if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
      if (req.method() !== 'POST') return reject();
      const payload = req.postDataJSON();
      const reply = call => {
        if (call.method === 'getGenesisHash') stats.genesis.add(url.hostname);
        return { jsonrpc: '2.0', id: call.id, result: fixture.chain.reply(url.hostname, call) };
      };
      try { return route.fulfill({ headers, json: Array.isArray(payload) ? payload.map(reply) : reply(payload) }); }
      catch (error) {
        const line = error.stack?.match(/ledger\.mjs:\d+:\d+/)?.[0] ?? 'rpc';
        return reject(line);
      }
    }
    if (url.origin === fixture.assistant && ['/callback', '/done'].includes(url.pathname)) return route.continue();
    if (url.origin !== fixture.origin) return reject();
    if (url.pathname.startsWith('/v1/')) {
      const headers = await req.allHeaders();
      // Same-origin display reads can include an issuer cookie after OAuth. Answer
      // the public price locally, before any request could hit an upstream service.
      if (url.pathname === '/v1/market/prices' && req.method() === 'GET' && !headers.authorization) {
        const mints = url.searchParams.get('mints')?.split(',') ?? [];
        if (!mints.length || mints.some(key => !['SOL', buyMint].includes(key))) return reject('prices');
        return route.fulfill({ json: Object.fromEntries(mints.map(key => [key,
          { value: key === 'SOL' ? '98.75' : '1', observedAt: fixture.now(), stale: false, source: 'pyth' }])) });
      }
      if (headers.cookie || headers.referer || url.search) return reject();
      if (url.pathname === '/v1/session' && req.method() === 'POST' && !headers.authorization) stats.sessions++;
      else if (url.pathname.startsWith('/v1/mcp/clients') && headers.authorization?.startsWith('Bearer ')) {
        stats.tokens.add(headers.authorization.slice(7));
        if (req.method() === 'DELETE') stats.deletes++;
      } else return reject();
    }
    return route.continue();
  });
  return stats;
}
