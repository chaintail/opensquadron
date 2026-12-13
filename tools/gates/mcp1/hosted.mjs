/** Hosted connector acceptance. This entry point accepts a verified web bundle, never an external URL. */
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { chromium } from 'playwright';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
import { ProposalCardSchema, TreasuryCardSchema, TOOL_NAMES } from '@opensquadron/contracts/agentic';
import { loopback, multisig, index } from './loopback.mjs';
import { consentPage, identity, layout, manage, openMember, privateStorage, restrictBrowser } from './browser.mjs';
import { renderCard } from './card.mjs';
import { afterRemoval, beforeRemoval, drafts } from './drafts.mjs';

let phase = 'setup';
function pass(label) { console.log('ok', label); }

function assistant(fixture, endpoint) {
  const callback = fixture.assistant + '/callback';
  const secrets = new Set();
  const remember = v => { assert.ok(v); secrets.add(v); return v; };
  let registration, tokens, verifier, state, redirect;
  const provider = {
    redirectUrl: callback,
    clientMetadata: { client_name: 'Local assistant', redirect_uris: [callback],
      token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'], scope: 'read' },
    state: () => state = remember(randomBytes(32).toString('hex')),
    clientInformation: () => registration,
    saveClientInformation: info => { registration = info; },
    tokens: () => tokens,
    saveTokens: value => {
      assert.equal(value.scope, 'read');
      assert.equal(value.token_type, 'Bearer');
      assert.equal(value.expires_in, 900);
      assert.ok(value.issuer === fixture.origin);
      remember(value.access_token);
      remember(value.refresh_token);
      tokens = value;
    },
    saveCodeVerifier: value => { verifier = remember(value); },
    codeVerifier: () => verifier,
    redirectToAuthorization: value => { redirect = new URL(value); },
    invalidateCredentials: kind => {
      if (kind === 'all' || kind === 'tokens') tokens = undefined;
      if (kind === 'all' || kind === 'client') registration = undefined;
      if (kind === 'all' || kind === 'verifier') verifier = undefined;
    },
  };
  const transport = () => new StreamableHTTPClientTransport(new URL(endpoint), { authProvider: provider, fetch: fixture.fetch });
  const client = () => new Client({ name: 'local-assistant', version: '1' });
  return {
    secrets,
    get tokens() { return tokens; },
    get id() { return registration.client_id; },
    async start() {
      const app = client(), connection = transport();
      const prior = state;
      redirect = undefined;
      try { await assert.rejects(app.connect(connection), UnauthorizedError); }
      finally { await app.close(); }
      assert.ok(redirect && !tokens && state !== prior);
      const p = redirect.searchParams;
      assert.equal(redirect.origin + redirect.pathname, fixture.origin + '/oauth/authorize');
      assert.ok(p.get('client_id') === registration.client_id && p.get('redirect_uri') === callback);
      assert.ok(p.get('scope') === 'read' && p.get('state') === state && p.get('resource') === endpoint);
      assert.ok(p.get('response_type') === 'code' && p.get('code_challenge_method') === 'S256');
      assert.ok(p.get('code_challenge') === createHash('sha256').update(verifier).digest('base64url'));
      assert.equal(fixture.grants(), 0);
      return redirect.href;
    },
    async returned(page, declined) {
      await page.waitForURL(fixture.assistant + '/done');
      assert.equal(fixture.callbacks.length, 1);
      const { params, headers } = fixture.callbacks.shift();
      assert.ok(!headers.cookie && !headers.authorization && !headers.referer);
      assert.ok(params.get('state') === state);
      if (declined) {
        assert.equal(params.get('error'), 'access_denied');
        assert.ok(!params.has('code') && !tokens && fixture.grants() === 0);
        return;
      }
      assert.ok(!params.has('error') && params.has('code'));
      const code = remember(params.get('code'));
      assert.equal(fixture.grants(), 1);
      await transport().finishAuth(code);
      const app = client();
      await app.connect(transport());
      return app;
    },
  };
}

async function approve(page, fixture, who, remote) {
  const consent = { mode: 'reject' };
  await who.install(page, fixture, consent);
  phase = 'discovery';
  const url = await remote.start();
  consent.current = remote.id;
  pass('SDK discovery, public registration, read scope, state, resource and PKCE S256');

  phase = 'decline';
  await page.emulateMedia({ colorScheme: 'dark' });
  await layoutAfterConsent(page, url, fixture, remote, 320);
  await page.keyboard.press('Enter');
  await page.getByText(/Sign-in didn’t finish/).waitFor();
  assert.ok(!(await page.locator('body').innerText()).includes('Private test wallet details'));
  assert.equal(who.proofs.length, 0);
  assert.equal(fixture.grants(), 0);
  pass('wallet refusal stays private and leaves no grant');
  consent.mode = 'pending';
  await page.locator('#connect').click();
  await page.getByText('Review the connection permissions in your wallet.').waitFor();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await remote.returned(page, true);
  assert.ok(consent.release);
  consent.release();
  assert.equal(who.proofs.length, 0);
  pass('Cancel during the prompt returns access_denied and the original state without credentials');

  phase = 'approval';
  const retry = await remote.start();
  assert.equal(consent.current, remote.id);
  await page.emulateMedia({ colorScheme: 'light' });
  await layoutAfterConsent(page, retry, fixture, remote, 1280);
  await layout(page, 390);
  pass('named wallet, callback and read permissions at 320 dark, 390 and 1280 light, touch and keyboard');
  consent.mode = 'allow';
  await page.keyboard.press('Enter');
  const app = await remote.returned(page, false);
  assert.equal(who.proofs.length, 1);
  assert.deepEqual(fixture.exchanges, [['authorization_code', 200]]);
  await privateStorage(page, remote.secrets);
  pass('fresh consent, exact signed wallet message, authorization code exchange and read-only grant');
  return app;
}

async function layoutAfterConsent(page, url, fixture, remote, width) {
  await page.setViewportSize({ width, height: 800 });
  await consentPage(page, url, fixture, remote.id);
  await layout(page, width);
  await privateStorage(page, remote.secrets);
}

async function results(browser, app, fixture, remote) {
  phase = 'catalog';
  const { tools } = await app.listTools();
  assert.deepEqual(tools.map(t => t.name), TOOL_NAMES);
  const visible = tools.filter(t => t._meta.ui.visibility.includes('model'));
  assert.equal(visible.length, 12);
  assert.deepEqual(tools.find(t => t.name === 'submit_proposal')._meta.ui.visibility, ['app']);
  const { resources } = await app.listResources();
  assert.equal(resources.length, 4);
  pass('13 hosted tools, 12 model-visible and four UI resources');
  const read = async (name, args) => {
    phase = name;
    const reply = await app.callTool({ name, arguments: args });
    assert.ok(!reply.isError && reply.structuredContent);
    const text = JSON.stringify(reply);
    for (const value of remote.secrets) assert.ok(!text.includes(value));
    return reply.structuredContent;
  };
  const { squadrons } = await read('list_squadrons', {});
  assert.deepEqual(squadrons.map(row => row.multisig), [multisig]);
  const treasury = TreasuryCardSchema.parse(await read('get_treasury', { multisig }));
  assert.equal(treasury.multisig, multisig);
  assert.equal(treasury.link, fixture.origin + '/s/' + multisig);
  assert.equal(treasury.navUsd, '296.25');
  assert.equal(treasury.pendingCount, 1);
  const { proposals } = await read('list_proposals', { multisig });
  assert.deepEqual(proposals.map(row => row.index), [index]);
  const proposal = ProposalCardSchema.parse(await read('analyze_proposal', { multisig, index }));
  assert.equal(proposal.link, treasury.link + '/proposals/' + index);
  assert.ok(proposal.status === 'active' && proposal.index === index && proposal.multisig === multisig);
  assert.ok(proposal.actions[0].amount === '0.1' && proposal.actions[0].asset.mint === 'SOL');
  pass('one consented treasury, exact synthetic NAV, pending count and decoded proposal');
  for (const [name, result] of [['get_treasury', treasury], ['analyze_proposal', proposal]]) {
    phase = 'render ' + name;
    const uri = tools.find(t => t.name === name)._meta.ui.resourceUri;
    assert.ok(resources.some(r => r.uri === uri && r.mimeType === 'text/html;profile=mcp-app'));
    const { contents } = await app.readResource({ uri });
    assert.equal(contents.length, 1);
    assert.equal(contents[0].uri, uri);
    assert.deepEqual(contents[0]._meta.ui.csp, { connectDomains: [], resourceDomains: [] });
    const { component, widths } = await renderCard(browser, contents[0], result);
    pass(`${component} from resources/read in an isolated iframe at ${widths.join(', ')} px`);
  }
  phase = 'permission bounds';
  for (const [name, args] of [
    ['get_treasury', { multisig: '11111111111111111111111111111111' }],
    ['submit_proposal', { multisig, draftId: 'no-such-draft', confirmCode: 'x'.repeat(32) }],
  ]) {
    const denied = await app.callTool({ name, arguments: args });
    assert.ok(denied.isError && !denied.structuredContent && !denied._meta);
    assert.ok(JSON.stringify(denied.content).includes('permissions'));
  }
  pass('cross-squadron read and private submission are refused at invocation');
}

async function check(browser, fixture, who) {
  const context = await browser.newContext({ viewport: { width: 390, height: 800 }, serviceWorkers: 'block' });
  const stats = await restrictBrowser(context, fixture);
  phase = 'web discovery';
  const web = await openMember(context, fixture, who);
  assert.equal(stats.sessions, 0);
  const endpoint = await web.getByTestId('s27-address').textContent();
  const remote = assistant(fixture, endpoint);
  pass('web AI apps verifies its server before first use without signing');
  const page = await context.newPage();
  const app = await approve(page, fixture, who, remote);
  try {
    await results(browser, app, fixture, remote);
    const env = { app, browser, context, fixture, remote, stats, who, pass, stage: label => { phase = label; } };
    await drafts(env);
    phase = 'member login';
    await manage(web, fixture, remote.id, who, stats, 'sign-out');
    assert.equal(fixture.grants(), 1);
    assert.ok((await app.listTools()).tools.length);
    pass('member sign-in lists one Read grant and sign-out leaves its separate OAuth connection intact');
    phase = 'member expiry';
    await manage(web, fixture, remote.id, who, stats, 'expire');
    assert.equal(fixture.grants(), 1);
    pass('ten-minute member expiry hides the paired list without removing the app');

    phase = 'token expiry';
    const first = remote.tokens;
    fixture.advance(301_000);
    await web.clock.setSystemTime(new Date(fixture.now()));
    await app.listTools();
    assert.deepEqual(fixture.exchanges.slice(1), [['refresh_token', 200]]);
    assert.ok(remote.tokens.access_token !== first.access_token && remote.tokens.refresh_token !== first.refresh_token);
    assert.equal(remote.tokens.scope, 'read');
    pass('expired 15-minute access token refreshes through the SDK with rotated credentials and unchanged scope');
    phase = 'draft immediately before removal';
    const shared = await beforeRemoval(env);
    phase = 'disconnect';
    await manage(web, fixture, remote.id, who, stats, 'remove');
    assert.equal(stats.tokens.size, 3);
    assert.equal(who.proofs.length, 4);
    pass('fresh member session, short press retained access, deliberate keyboard removal, web sign-out');
    await afterRemoval(env, shared);
    phase = 'reconnect';
    const next = await remote.start();
    assert.deepEqual(fixture.exchanges.slice(2), [['refresh_token', 400]]);
    await page.bringToFront();
    await consentPage(page, next, fixture, remote.id);
    assert.equal(fixture.grants(), 0);
    pass('revoked credentials cannot reconnect or refresh without new consent');
    phase = 'expired interaction';
    fixture.advance(301_000);
    await page.keyboard.press('Enter');
    await page.getByText('This request is no longer valid.', { exact: false }).waitFor();
    assert.equal(fixture.grants(), 0);
    assert.equal(who.proofs.length, 4);
    pass('expired five-minute consent prompts a fresh request before signing');
    phase = 'fresh request';
    const retry = await remote.start();
    await consentPage(page, retry, fixture, remote.id);
    await page.getByRole('button', { name: 'Cancel' }).click();
    await remote.returned(page, true);
    assert.equal(who.proofs.length, 4);
    pass('fresh connection after timeout can be declined before wallet use');
    const privateValues = [...remote.secrets, ...stats.tokens, ...who.proofs];
    for (const tab of [web, page]) await privateStorage(tab, privateValues);
    assert.equal(stats.rejected, 0);
    assert.equal(who.attempts.transaction, 0);
    fixture.chain.unchanged();
    pass('zero wallet transaction requests, zero submissions, no change to either balance or the proposal counter');
    pass('no credential or proof in browser storage or active URLs, no external connections or page errors');
  } finally { await app.close(); await context.close(); }
}

const [path, digest] = process.argv.slice(2);
if (process.argv.length !== 4 || !/^[a-f0-9]{64}$/.test(digest)) {
  throw new Error('Usage: node tools/gates/mcp1/hosted.mjs RELEASE_DIRECTORY MANIFEST_SHA256');
}
const who = identity();
try {
  await loopback(path, digest, who.wallet, async fixture => {
    const browser = await chromium.launch({ headless: true, args: [
      '--no-proxy-server', '--host-resolver-rules=MAP localhost 127.0.0.1, EXCLUDE 127.0.0.1, MAP * ~NOTFOUND',
      '--ignore-certificate-errors-spki-list=' + fixture.pin,
    ] });
    try { await check(browser, fixture, who); }
    finally { await browser.close(); }
  });
} catch (error) {
  // Raw assertion output and browser logs can include OAuth URLs, codes or proofs.
  const lines = error.stack?.match(/(?:hosted|browser|card|loopback|drafts|ledger)\.mjs:\d+:\d+/g) ?? [];
  console.error('not ok', phase, error.name, ...lines);
  process.exitCode = 1;
}
