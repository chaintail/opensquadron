import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { PublicKey } from '@solana/web3.js';
import { PerpMarketSchema, VenueStatusSchema } from '@opensquadron/contracts';
import type { AccountInfo, Ctx, Rpc } from '@opensquadron/contracts';
import { PHOENIX_ASSET_IDS, PHOENIX_MARKETS, PHOENIX_PERP_ASSET_MAP, createPhoenixApi, createPhoenixReader, decodePerpAssetMap } from './index.ts';
import * as pins from '../pins.ts';
import type { FetchFn } from './index.ts';
import { ASSET_MAP_DISCRIMINATOR, ASSET_MAP_SIZE } from './chain.ts';
import { numberTextToExact, scaled, ticksToUsd } from './exact.ts';

const dir = new URL('fixtures/recording/', import.meta.url);
const file = (name: string) => gunzipSync(readFileSync(new URL(`${name}.gz`, dir))).toString('utf8');
const meta = JSON.parse(readFileSync(new URL('meta.json', dir), 'utf8')) as { observedAt: number; sha256: Record<string, string> };
const statsText = file('stats.json'), marketsText = file('markets.json');
const account = JSON.parse(file('perp-asset-map.json')) as AccountInfo;

function fetchOf(stats = statsText, markets = marketsText): FetchFn {
  return async (url) => {
    const path = new URL(url).pathname;
    const body = path === '/v1/markets/stats/latest' ? stats : path === '/v1/view/exchange/markets' ? markets : undefined;
    return { ok: body !== undefined, status: body === undefined ? 404 : 200, text: async () => body ?? '' };
  };
}
function rpcOf(a: AccountInfo | null | Error): Rpc {
  return { endpoint: 'recording', getAccount: async () => { if (a instanceof Error) throw a; return a; } } as unknown as Rpc;
}
const ctx = (a: AccountInfo | null | Error = account, now = meta.observedAt): Ctx => ({ rpc: rpcOf(a), now });
const reader = (stats?: string, markets?: string) => createPhoenixReader({ fetch: fetchOf(stats, markets) });
function withBytes(edit: (b: Uint8Array, view: DataView) => void): AccountInfo {
  const b = Uint8Array.from(Buffer.from(account.dataB64, 'base64'));
  edit(b, new DataView(b.buffer));
  return { ...account, dataB64: Buffer.from(b).toString('base64') };
}
// First slot of the asset map: 48 header bytes, then a 16-byte symbol and the state; funding state starts 1280 bytes in.
const SOL_FUNDING = 48 + 16 + 1280;

test('the recording matches its recorded hashes', () => {
  for (const [name, hash] of Object.entries(meta.sha256)) assert.equal(createHash('sha256').update(file(name)).digest('hex'), hash, name);
});
test('the pins are addresses and the discriminator is the account name hash', () => {
  for (const [name, value] of Object.entries(pins)) if (typeof value === 'string' && name !== 'PHOENIX_API_URL') new PublicKey(value);
  assert.equal(createHash('sha256').update('account:perp_asset_map').digest('hex').slice(0, 16), ASSET_MAP_DISCRIMINATOR);
  assert.equal(account.address, PHOENIX_PERP_ASSET_MAP);
  assert.equal(account.owner, pins.PHOENIX_ETERNAL_PROGRAM_ID);
  assert.equal(Buffer.from(account.dataB64, 'base64').length, ASSET_MAP_SIZE);
});
test('chain decode reads SOL, BTC and ETH and agrees with the API snapshot', async () => {
  const map = decodePerpAssetMap(account);
  const configs = await createPhoenixApi({ fetch: fetchOf() }).markets(['SOL', 'BTC', 'ETH']);
  for (const symbol of ['SOL', 'BTC', 'ETH'] as const) {
    const a = map.assets.get(symbol)!, config = configs.get(symbol)!;
    assert.equal(a.marketAccount, PHOENIX_MARKETS[symbol]);
    assert.equal(a.assetId, PHOENIX_ASSET_IDS[symbol]);
    assert.equal(a.funding.cumulativeFundingRate, config.snapshot!.cumulativeFundingRate);
    assert.equal(a.funding.maxFundingRate, config.maxFundingRatePerInterval);
    assert.match(a.markPrice, /^[1-9][0-9]*(\.[0-9]+)?$/);
  }
  assert.ok(map.assets.size > 3);
});
test('markets returns SOL, BTC and ETH with funding as readings from phoenix', async () => {
  const markets = await reader().markets(ctx());
  assert.deepEqual(markets.map((m) => m.symbol), ['SOL', 'BTC', 'ETH']);
  const stats = await createPhoenixApi({ fetch: fetchOf() }).stats(['SOL', 'BTC', 'ETH']);
  for (const m of markets) {
    PerpMarketSchema.parse(m);
    assert.equal(m.venue, 'phoenix');
    for (const r of [m.mark, m.carryAprPct]) { assert.equal(r.source, 'phoenix'); assert.equal(r.stale, false); assert.equal(r.observedAt, meta.observedAt); assert.equal(r.endpoint, pins.PHOENIX_API_URL); }
    assert.equal(m.mark.value, stats.get(m.symbol)!.markPrice);
    assert.equal(m.carryAprPct.value, stats.get(m.symbol)!.annualizedFundingPct);
    assert.equal(m.active, true);
    assert.equal(m.feeBps, 4);
    assert.equal(m.minCollateral?.state, 'unknown');
    const [long, short] = m.sides!;
    assert.equal(short!.carryAprPct.value, m.carryAprPct.value);
    assert.equal(long!.carryAprPct.value, m.carryAprPct.value.startsWith('-') ? m.carryAprPct.value.slice(1) : `-${m.carryAprPct.value}`);
  }
});
test('status is never tradable and reports the pins', async () => {
  const s = VenueStatusSchema.parse(await reader().status(ctx()));
  assert.equal(s.ok, true);
  assert.equal(s.tradable, false);
  assert.equal(s.closePath, false);
  assert.equal(s.pins.SOL, PHOENIX_MARKETS.SOL);
  assert.equal(s.pins.eternal, pins.PHOENIX_ETERNAL_PROGRAM_ID);
});
test('a chain value that disagrees with the API makes the readings stale and the venue not ok', async () => {
  const changed = withBytes((_b, v) => v.setBigInt64(SOL_FUNDING + 32, 1n, true));
  const r = reader();
  const markets = await r.markets(ctx(changed));
  const sol = markets.find((m) => m.symbol === 'SOL')!, btc = markets.find((m) => m.symbol === 'BTC')!;
  assert.equal(sol.mark.stale, true);
  assert.equal(sol.carryAprPct.stale, true);
  assert.equal(sol.active, false);
  assert.equal(btc.mark.stale, false);
  const s = await r.status(ctx(changed));
  assert.equal(s.ok, false);
  assert.ok(s.reasons.some((x) => x.startsWith('SOL cumulative funding')));
});
test('a mark price far from the API mark disagrees', async () => {
  const changed = withBytes((_b, v) => v.setBigUint64(48 + 16 + 24, 99999n, true));
  const read = await reader().read(ctx(changed));
  assert.equal(read.markets[0]!.checks.find((k) => k.name === 'mark price')!.ok, false);
  assert.equal(read.markets[0]!.confirmed, false);
});
test('an unreadable chain account leaves the API figures stale', async () => {
  for (const a of [new Error('endpoint down'), null, { ...account, owner: pins.PHOENIX_EMBER_PROGRAM_ID }, { ...account, dataB64: account.dataB64.slice(0, 1000) }]) {
    const r = reader();
    const markets = await r.markets(ctx(a));
    assert.ok(markets.every((m) => m.mark.stale && m.carryAprPct.stale && !m.active));
    assert.equal((await r.status(ctx(a))).ok, false);
    assert.equal((await r.read(ctx(a))).markets[0]!.chain, null);
  }
});
test('API figures older than two minutes are stale', async () => {
  const markets = await reader().markets(ctx(account, meta.observedAt + 10 * 60_000));
  assert.ok(markets.every((m) => m.mark.stale));
  const early = await reader().markets(ctx(account, meta.observedAt - 60_000));
  assert.ok(early.every((m) => m.mark.stale));
});
test('the API parser keeps numbers exact and ignores markets it does not use', async () => {
  const list = JSON.parse(marketsText) as Record<string, unknown>[];
  list.push({ symbol: 'ODD', baseLotsDecimals: 'x' });
  const text = JSON.stringify(list);
  const configs = await createPhoenixApi({ fetch: fetchOf(statsText, text) }).markets(['SOL', 'BTC', 'ETH']);
  assert.equal(configs.get('SOL')!.takerFee, '0.00035');
  assert.deepEqual([...configs.keys()].sort(), ['BTC', 'ETH', 'SOL']);
  await assert.rejects(createPhoenixApi({ fetch: fetchOf(statsText, text) }).markets(['ODD']), /leverageTiers/);
  await assert.rejects(createPhoenixApi({ fetch: fetchOf('{"markets":[{"symbol":"SOL","mark_price":"64"}]}') }).stats(['SOL']), /mark_price/);
  await assert.rejects(createPhoenixApi({ fetch: async () => ({ ok: false, status: 503, text: async () => '' }) }).stats(['SOL']), /503/);
});
test('a market missing from the API fails the read', async () => {
  const list = (JSON.parse(statsText) as { markets: { symbol: string }[] }).markets.filter((m) => m.symbol !== 'ETH');
  await assert.rejects(reader(JSON.stringify({ markets: list })).markets(ctx()), /no ETH market/);
});
test('exact conversions', () => {
  assert.equal(numberTextToExact('64.43'), '64.43');
  assert.equal(numberTextToExact('5e-05'), '0.00005');
  assert.equal(numberTextToExact('1.5E+3'), '1500');
  assert.equal(numberTextToExact('-0.0010'), '-0.001');
  assert.equal(numberTextToExact('100.0'), '100');
  assert.throws(() => numberTextToExact('NaN'));
  assert.equal(ticksToUsd(6445n, 100n, 2), '64.45');
  assert.equal(ticksToUsd(50542n, 100n, 4), '50542');
  assert.equal(ticksToUsd(7n, 10n, 8), '7000');
  assert.equal(scaled(-12345n, 3), '-12.345');
  assert.equal(scaled(0n, 3), '0');
});
