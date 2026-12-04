/**
 * Live check for the Phoenix read path. It reads the public Phoenix API and one chain account from a
 * public mainnet RPC endpoint (no key; set PHOENIX_RPC_URL to use another endpoint) and sends nothing.
 *
 *   node packages/venue-phoenix/src/read/live-check.ts            run the reader and print the comparison
 *   node packages/venue-phoenix/src/read/live-check.ts --record   also replace fixtures/recording
 *
 * It is not part of the offline test command.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { SolanaRpc } from '@opensquadron/solana';
import { VenueStatusSchema, PerpMarketSchema } from '@opensquadron/contracts';
import { PHOENIX_API_URL, PHOENIX_PERP_ASSET_MAP, createPhoenixApi, createPhoenixReader } from './index.ts';

const endpoint = process.env.PHOENIX_RPC_URL ?? 'https://api.mainnet-beta.solana.com/';
const allowed = new Set(['getAccountInfo', 'getMultipleAccounts']);
const readonlyFetch: typeof fetch = (url, init) => {
  const body: unknown = JSON.parse(String(init?.body));
  const batch = Array.isArray(body) ? body : [body];
  assert.ok(batch.every((r: { method: string }) => allowed.has(r.method)), 'Read-only RPC method required');
  return fetch(url, init);
};
const rpc = new SolanaRpc([endpoint], { fetch: readonlyFetch, retries: 1, timeoutMs: 30000 });
const raw: Record<string, string> = {};
const api = createPhoenixApi({
  fetch: async (url, init) => {
    assert.ok(url.startsWith(PHOENIX_API_URL) && (init?.redirect ?? 'error') === 'error');
    const response = await fetch(url, init);
    const text = await response.text();
    raw[new URL(url).pathname] = text;
    return { ok: response.ok, status: response.status, text: async () => text };
  },
});
const reader = createPhoenixReader({ api });
const c = { rpc, now: Date.now() };
const read = await reader.read(c);
const markets = await reader.markets(c);
const status = await reader.status(c);
for (const m of markets) PerpMarketSchema.parse(m);
VenueStatusSchema.parse(status);
assert.equal(status.tradable, false);
for (const m of read.markets)
  console.log(m.symbol, m.confirmed ? 'agree' : 'DISAGREE', m.checks.filter((k) => !k.ok).map((k) => `${k.name}: ${k.detail}`).join('; '));
console.log(JSON.stringify({ observedAt: c.now, chainSlot: read.chainSlot, markets: markets.map((m) => ({ symbol: m.symbol, mark: m.mark.value, carryAprPct: m.carryAprPct.value, stale: m.mark.stale, feeBps: m.feeBps, maxSizeUsd: m.maxSizeUsd, maxLeverage: m.maxLeverage })), status }, null, 1));

if (process.argv.includes('--record')) {
  const account = await rpc.getAccount(PHOENIX_PERP_ASSET_MAP);
  assert.ok(account, 'perp asset map missing');
  const dir = new URL('./fixtures/recording/', import.meta.url);
  await mkdir(dir, { recursive: true });
  const files: Record<string, string> = {
    'stats.json': raw['/v1/markets/stats/latest']!, 'markets.json': raw['/v1/view/exchange/markets']!,
    'perp-asset-map.json': JSON.stringify(account),
  };
  const hashes: Record<string, string> = {};
  for (const [name, text] of Object.entries(files)) {
    hashes[name] = createHash('sha256').update(text).digest('hex');
    await writeFile(new URL(`${name}.gz`, dir), gzipSync(Buffer.from(text), { level: 9, mtime: 0 } as never));
  }
  // The reader's own read, at the recorded time, is the reference the tests compare against.
  await writeFile(new URL('meta.json', dir), JSON.stringify({ observedAt: c.now, apiUrl: PHOENIX_API_URL, rpcSlot: account.slot, sha256: hashes }, null, 2) + '\n');
  console.log('recorded', Object.keys(files).join(', '));
}
