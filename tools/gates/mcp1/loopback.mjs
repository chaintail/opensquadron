/** Single-use HTTPS issuer, separate callback origin and verified browser bundle. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, createPrivateKey, randomBytes, X509Certificate } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { createServer, request } from 'node:https';
import { extname, join } from 'node:path';
import { once } from 'node:events';
import { createApp } from '../../../apps/server/src/core/app.ts';
import { loadConfig } from '../../../apps/server/src/core/config.ts';
import { installOfflineNetworkGuard } from '../../../apps/server/src/core/test-offline-guard.ts';
import { createHostedTools } from '../../../apps/server/src/core/mcpServices.ts';
import { ProposalViewSchema, SquadronSnapshotSchema } from '@opensquadron/contracts';
import { ledger, multisig, vault } from './ledger.mjs';
import snapshot from '@opensquadron/contracts/fixtures/core/snapshot.json' with { type: 'json' };
import proposals from '@opensquadron/contracts/fixtures/core/proposals.json' with { type: 'json' };

const sha256 = data => createHash('sha256').update(data).digest('hex');
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json' };

// Keep a verified copy in memory so a changed or unlisted file can never run in the test browser.
function bundle(path, digest) {
  const root = realpathSync(join(path, 'www'));
  const input = readFileSync(join(path, 'SHA256SUMS'));
  assert.equal(sha256(input), digest);
  const files = new Map();
  for (const line of input.toString().trimEnd().split('\n')) {
    const [, hash, name] = /^([0-9a-f]{64})  (?:\.\/)?([A-Za-z0-9._/-]+)$/.exec(line) ?? [];
    assert.ok(name && !name.startsWith('/') && !name.split('/').includes('..'));
    const filename = join(root, name);
    assert.ok(realpathSync(filename) === filename && !files.has('/' + name));
    const bytes = readFileSync(filename);
    assert.equal(sha256(bytes), hash);
    files.set('/' + name, bytes);
  }
  assert.ok(files.has('/index.html'));
  return files;
}

export { multisig };
export const index = '5';

function application(origin, wallet, now, chain, refuseNetwork) {
  const state = SquadronSnapshotSchema.parse(snapshot);
  state.multisig = multisig;
  state.slot = chain.slot;
  state.members[0].key = wallet;
  for (const member of state.members) member.kind = 'human';
  state.vaults = [{ index: 0, address: vault }];
  const row = ProposalViewSchema.parse({
    ...proposals[1], index, multisig, creator: wallet, status: 'active', statusAt: now() - 3_200,
    approved: [wallet], rejected: [], threshold: state.threshold, stale: false, flags: [], simulation: undefined,
    actions: [{ kind: 'transfer', from: vault, to: state.members[1].key, asset: { mint: 'SOL', decimals: 9 }, amount: '0.1' }],
  });
  const price = () => ({ value: '98.75', observedAt: now(), stale: false, source: 'pyth' });
  const source = {
    snapshot: async key => {
      assert.equal(key, multisig);
      return chain.member ? state : { ...state, members: state.members.slice(1) };
    },
    balances: async () => [{ holder: 'vault', vaultIndex: 0, owner: vault, amount: '3000000000',
      price: price(), asset: { mint: 'SOL', decimals: 9 } }],
    positions: async () => [],
    proposals: async () => [row],
    health: async () => [{ check: 'offline', title: 'Rehearsal data', verdict: 'review', inputs: {}, sources: [] }],
  };
  // Use the production proposal evaluator with decoded synthetic history in place of chain RPC.
  // All other reads are the unmodified core services with the same treasury source.
  const { analyze_proposal, draft_transfer, draft_swap } = createHostedTools({
    source, now, appOrigin: origin, readAgent: async () => null, rpc: chain.rpc, quoteSwap: chain.quoteSwap,
    intel: { proposal: async (_, id) => id === index ? row : null,
      history: async () => ({ proposals: [row], unreadable: 0 }) },
    market: { prices: async () => ({ SOL: price() }), pools: async () => [] },
  });
  const env = { READ_RPC_SECONDARY: 'https://secondary.invalid' };
  const config = loadConfig({ PORT: new URL(origin).port, SIWS_ORIGIN: origin,
    DATABASE_PATH: ':memory:', RPC_URL: 'https://primary.invalid' });
  return createApp(config, {
    now, fetcher: refuseNetwork, agent: { env },
    readMember: async (ms, key) => chain.member && ms === multisig && key === wallet
      ? { key, initiate: true, vote: true, execute: true } : null,
    mcp: { cookieKeys: [randomBytes(32).toString('hex')], env, readSource: source,
      services: { analyze_proposal, draft_transfer, draft_swap } },
  });
}

// Fetch adapter for the stock SDK. Trust only this run's certificate and refuse all remote URLs.
function localFetch(origin, cert, exchanges) {
  return async (input, init) => {
    const msg = new Request(input, init);
    const url = new URL(msg.url);
    assert.ok(url.origin === origin && !url.username && !url.password && !msg.headers.has('cookie'));
    const body = msg.body ? Buffer.from(await msg.arrayBuffer()) : null;
    return new Promise((resolve, reject) => {
      const req = request(url, { method: msg.method, headers: Object.fromEntries(msg.headers),
        signal: msg.signal, ca: cert, agent: false, timeout: 10_000 }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () => {
          if (url.pathname === '/oauth/token') {
            const grant = new URLSearchParams(body.toString()).get('grant_type');
            exchanges.push([grant, res.statusCode]);
          }
          resolve(new Response([204, 304].includes(res.statusCode) ? null : Buffer.concat(chunks),
            { status: res.statusCode, headers: res.headers }));
        });
      });
      req.on('timeout', () => req.destroy(new Error('Local transport timeout')));
      req.on('error', reject);
      req.end(body);
    });
  };
}

export async function loopback(path, digest, wallet, run) {
  installOfflineNetworkGuard();
  const files = bundle(path, digest);
  // Neither key material nor OAuth credentials go to disk or process arguments.
  const pem = execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-noenc', '-keyout', '-', '-out', '-', '-days', '1', '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost'], { stdio: ['ignore', 'pipe', 'ignore'] });
  const key = createPrivateKey(pem);
  const certificate = new X509Certificate(pem);
  pem.fill(0);
  assert.ok(certificate.checkPrivateKey(key));
  const cert = certificate.toString();
  const spki = certificate.publicKey.export({ format: 'der', type: 'spki' });
  const pin = createHash('sha256').update(spki).digest('base64');
  const callbacks = [], exchanges = [];
  let offset = 0, rejected = 0, runtime;
  const now = () => Date.now() + offset;
  const server = createServer({ key: key.export({ type: 'pkcs8', format: 'pem' }), cert }, (req, res) => {
    const url = new URL(req.url, origin);
    if ('https://' + req.headers.host === assistant) {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Referrer-Policy', 'no-referrer');
      if (req.method === 'GET' && url.pathname === '/callback') {
        callbacks.push({ params: url.searchParams, headers: req.headers });
        res.writeHead(303, { location: '/done' }).end();
      } else if (url.pathname === '/done') {
        res.writeHead(200, { 'content-type': 'text/plain' }).end('Return to the local client.');
      } else res.writeHead(404).end();
      return;
    }
    if ('https://' + req.headers.host !== origin || !runtime) return res.writeHead(403).end();
    if (/^\/(?:\.well-known|oauth|mcp|v1)(?:\/|$)/.test(url.pathname)) return runtime.app(req, res);
    const asset = ['/connect', '/ai-apps', '/s/' + multisig + '/draft'].includes(url.pathname) ? '/index.html' : url.pathname;
    if (req.method !== 'GET' || !files.has(asset)) return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': types[extname(asset)] ?? 'application/octet-stream' }).end(files.get(asset));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'https://127.0.0.1:' + server.address().port;
  const assistant = 'https://localhost:' + server.address().port;
  try {
    const chain = ledger(wallet, now);
    runtime = await application(origin, wallet, now, chain, async () => {
      rejected++;
      throw new Error('No network in the hosted rehearsal');
    });
    await run({
      origin, assistant, pin, now, callbacks, exchanges, chain, fetch: localFetch(origin, cert, exchanges),
      advance: ms => { offset += ms; },
      grants: () => runtime.core.store.db.prepare('SELECT COUNT(*) AS n FROM mcp_grants').get().n,
    });
    assert.equal(rejected, 0);
    chain.unchanged();
    console.log('ok pinned loopback HTTPS and offline API with', files.size, 'web files under', digest);
  } finally {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
    await runtime?.close();
  }
}
