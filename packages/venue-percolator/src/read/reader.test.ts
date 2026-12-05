import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PublicKey } from '@solana/web3.js';
import { PerpMarketSchema, PerpPositionSchema, PerpQuoteSchema, VenueStatusSchema } from '@opensquadron/contracts';
import type { AccountInfo, ProgramAccountFilter, Rpc, Ctx } from '@opensquadron/contracts';
import { createPercolatorReader } from './index.ts';
import * as pins from '../pins.ts';
import { ADL_ONE, K_ZERO, MAX_PRICE, PflOff, LegOff, MktOff, AmmOff, SIDE } from '../../vendor/constants.ts';
import { oracleAmmQuote, parsePortfolio, OracleAmmQuoteError } from '../../vendor/parsers.ts';
import type { OracleAmmQuoteInput, OracleAmmQuote } from '../../vendor/parsers.ts';
import { legEffQty, marginWithFloor, unsettledPnl } from '../../vendor/settlement.ts';
import type { LegState, MktState, PflState } from '../../vendor/settlement.ts';
import { closePath, snapshot } from './state.ts';
import { atPrice, exact, isWithinSlippageBand, liquidationPrice, marginAt, slippageLimitAtoms } from './math.ts';

const recording = JSON.parse(readFileSync(new URL('./fixtures/mainnet.json', import.meta.url), 'utf8')) as {
  slot: number; blockTime: number; accounts: Record<string, { owner: string; data: string; executable: boolean; lamports: string }> };
const reader = createPercolatorReader();
class FixtureRpc {
  endpoint = 'fixture://percolator-mainnet';
  accounts = new Map(Object.entries(recording.accounts).map(([address, a]) => [address, { address, owner: a.owner, dataB64: a.data, executable: a.executable, lamports: a.lamports, slot: recording.slot }]));
  filters: ProgramAccountFilter[] = [];
  accountReads = 0;
  async getAccounts(addresses: string[], options?: { minContextSlot?: number }) {
    this.accountReads++;
    assert.ok(options?.minContextSlot === undefined || options.minContextSlot <= recording.slot);
    return addresses.map(a => this.accounts.get(a) ?? null);
  }
  async getProgramAccounts(program: string, filters: ProgramAccountFilter[]) {
    assert.equal(program, pins.PERCOLATOR_PROGRAM_ID); this.filters = filters;
    return [...this.accounts.values()].filter(a => a.owner === program && filters.every(f => {
      const b = Buffer.from(a.dataB64, 'base64');
      return 'dataSize' in f ? b.length === f.dataSize : b.subarray(f.memcmp.offset, f.memcmp.offset + 32).equals(new PublicKey(f.memcmp.bytesB58).toBuffer());
    }));
  }
  mutate(key: string, edit: (b: Buffer) => void) {
    const a = this.accounts.get(key)!; const b = Buffer.from(a.dataB64, 'base64'); edit(b); a.dataB64 = b.toString('base64');
  }
}
function context() { const rpc = new FixtureRpc(); return { rpc, c: { rpc: rpc as unknown as Rpc, now: recording.blockTime * 1000 } satisfies Ctx }; }
const request = { symbol: 'BTC' as const, side: 'short' as const, notionalUsd: '5', collateralUsd: '3', maxSlippageBps: 200 };

test('reads both recorded mainnet markets, source metadata, AMM and LP', async () => {
  const { c } = context(); const markets = await reader.markets(c), s = await snapshot(c);
  assert.deepEqual(markets.map(m => m.symbol), ['BTC', 'ETH']);
  for (const m of markets) { PerpMarketSchema.parse(m); assert.equal(m.mark.stale, false); assert.equal(m.mark.endpoint, c.rpc.endpoint); assert.equal(m.mark.slot, recording.slot); assert.equal(m.mark.source, 'percolator'); }
  assert.equal(s.lp.matcherCtx.toBase58(), pins.PERCOLATOR_AMM_CTX);
  assert.equal(s.amm.percolatorProgram?.toBase58(), pins.PERCOLATOR_PROGRAM_ID);
  assert.equal(s.lp.legs.length, 1); assert.equal(s.lp.legs[0]!.side, SIDE.SHORT);
  assert.equal(s.markets[0]!.market.adlShort < ADL_ONE, true);
  assert.equal(s.markets[1]!.market.adlShort < ADL_ONE, true);
});
test('discovery filters by owner and DEX, returns LP positions and excludes unrelated owner', async () => {
  const { c, rpc } = context(), s = await snapshot(c);
  const positions = await reader.positions(c, s.lp.owner.toBase58());
  assert.equal(positions.length, 1); PerpPositionSchema.parse(positions[0]);
  assert.equal(positions[0]!.account, pins.PERCOLATOR_LP);
  assert.equal(positions[0]!.owner, s.lp.owner.toBase58()); assert.equal(positions[0]!.side, 'short');
  assert.deepEqual(rpc.filters, [{ dataSize: 976 }, { memcmp: { offset: 24, bytesB58: pins.PERCOLATOR_DEX } }, { memcmp: { offset: 56, bytesB58: s.lp.owner.toBase58() } }]);
  const reads = rpc.accountReads;
  assert.deepEqual(await reader.positions(c, pins.PERCOLATOR_USDC), []);
  assert.equal(rpc.accountReads, reads);
});
test('below ADL_ONE, short close is false when the AMM is short; reducing closes stay available', async () => {
  const { c } = context(), s = await snapshot(c), m = s.markets[0]!.market;
  const status = await reader.status(c); VenueStatusSchema.parse(status);
  assert.equal(status.closePath, false); assert.equal(status.tradable, false);
  assert.equal(closePath(m, s.amm, s.lp, s.slot, 'short'), false);
  assert.equal(closePath(m, s.amm, s.lp, s.slot, 'long', 1n), true);
  assert.equal(closePath(m, s.amm, s.lp, s.slot, 'long', s.lp.legs[0]!.rawBasis + 1n), false);
  assert.equal(closePath(m, { ...s.amm, paused: true }, s.lp, s.slot, 'long'), true);
});
test('ADL on either side and the inclusive 150-slot cooldown block increasing closes', async () => {
  const { c } = context(), s = await snapshot(c), m = s.markets[0]!.market;
  const healthy = { ...m, adlLong: ADL_ONE, adlShort: ADL_ONE, lastRampSlot: 0n };
  assert.equal(closePath(healthy, { ...s.amm, paused: false }, s.lp, s.slot, 'short'), true);
  assert.equal(closePath({ ...healthy, adlLong: ADL_ONE - 1n }, s.amm, s.lp, s.slot, 'short'), false);
  assert.equal(closePath({ ...healthy, lastRampSlot: s.slot - 150n }, s.amm, s.lp, s.slot, 'short'), false);
  assert.equal(closePath({ ...healthy, lastRampSlot: s.slot - 151n }, { ...s.amm, paused: false }, s.lp, s.slot, 'short'), true);
});
test('a new long LP leg enables the inventory-reducing close of a short during ADL', async () => {
  const { c } = context(), s = await snapshot(c);
  const longLp = { ...s.lp, legs: s.lp.legs.map(l => ({ ...l, side: SIDE.LONG })) };
  assert.equal(closePath(s.markets[0]!.market, s.amm, longLp, s.slot, 'short', 100n), true);
  assert.equal(closePath(s.markets[0]!.market, s.amm, longLp, s.slot, 'short', 100000n), false);
});

type CliVector = { symbol: 'BTC' | 'ETH'; scenario: string; input: Record<string, unknown>; quote?: unknown; errorCode?: number };
const vectors = JSON.parse(readFileSync(new URL('./fixtures/cli-quotes.json', import.meta.url), 'utf8')) as { commit: string; vectors: CliVector[] };
const stringify = (v: unknown) => JSON.parse(JSON.stringify(v, (_, v: unknown) => typeof v === 'bigint' ? v.toString() : v)) as unknown;
for (const v of vectors.vectors) test(`CLI parity ${v.symbol} ${String(v.input.takerIsLong)} ${v.scenario}`, async () => {
  const { c } = context(), s = await snapshot(c);
  assert.equal(vectors.commit, pins.PERCOLATOR_ROUND.cliCommit);
  const input = Object.fromEntries(Object.entries(v.input).map(([k, x]) => [k, typeof x === 'string' && /^\d+$/.test(x) ? BigInt(x) : x]));
  const feed = v.input.feed as { price: string; conf: string };
  const q = { ...input, feed: { price: BigInt(feed.price), conf: BigInt(feed.conf) } } as unknown as OracleAmmQuoteInput;
  const run = () => oracleAmmQuote({ ...s.amm, paused: v.scenario === 'paused' }, s.lp, q);
  if (v.errorCode !== undefined) assert.throws(run, (e: unknown) => e instanceof OracleAmmQuoteError && e.code === v.errorCode);
  else assert.deepEqual(stringify(run()), v.quote);
});
test('contract quote matches the pinned CLI price, fill size and protocol fee; it warns about no close', async () => {
  const { c } = context(), s = await snapshot(c);
  const q = await reader.quote(c, request); PerpQuoteSchema.parse(q);
  const vector = vectors.vectors.find(v => v.symbol === 'BTC' && v.scenario === 'recorded' && v.input.takerIsLong === false)!;
  // Use the same rounded position atoms as the CLI predictor.
  const m = s.markets[0]!;
  const expected = oracleAmmQuote(s.amm, s.lp, { mode: 4, takerIsLong: false, marketId: m.market.marketId,
    maxQty: 5000000n * 1000000n / m.market.markPrice, markPrice: m.market.markPrice, maxMoveBps: m.market.maxMoveBps,
    isRamping: true, feed: m.feed!, slot: s.slot, lpLegFresh: true, rev: pins.PERCOLATOR_ROUND.matcherRevision });
  assert.ok(vector.quote);
  assert.equal(q.expectedPrice, exact(expected.execPrice)); assert.equal(q.sizeBase, exact(expected.fillQty));
  assert.ok(q.warnings.some(w => w.includes('closePath: false')));
  const feeBase = (expected.fillQty * m.market.markPrice + 999999n) / 1000000n;
  assert.equal(q.feeUsd, exact((feeBase * m.market.tradeFeeBps + 9999n) / 10000n));
  const limitAtoms = slippageLimitAtoms(expected.execPrice, request.maxSlippageBps, false);
  assert.equal(q.limitPrice, exact(limitAtoms));
  assert.equal(isWithinSlippageBand(limitAtoms, expected.execPrice, request.maxSlippageBps, false), true);
  assert.equal(isWithinSlippageBand(limitAtoms - 1n, expected.execPrice, request.maxSlippageBps, false), false);
  // Odd price boundary: buy rounds down (floor), sell rounds up (ceil) so neither exceeds the bps band.
  assert.equal(slippageLimitAtoms(45_669_456_772n, 200, false), 44_756_067_637n);
  assert.equal(slippageLimitAtoms(45_669_456_772n, 200, true), 46_582_845_907n);
});
test('quote refuses an increasing fill during ADL, stale feeds, excess precision and insufficient margin', async () => {
  const { c } = context();
  await assert.rejects(reader.quote(c, { ...request, side: 'long' }), (e: unknown) => e instanceof OracleAmmQuoteError && e.code === 600);
  await assert.rejects(reader.quote({ ...c, now: c.now + 61000 }, request), /Oracle unavailable/);
  await assert.rejects(reader.quote(c, { ...request, notionalUsd: '5.0000001' }), /six decimal/);
  await assert.rejects(reader.quote(c, { ...request, collateralUsd: '0.1' }), /initial margin/);
  await assert.rejects(reader.quote(c, { ...request, symbol: 'SOL' }), /not supported/);
});
test('readings mark stale data and status stays read-only', async () => {
  const { c } = context(); const aged = { ...c, now: c.now + 61000 };
  for (const market of await reader.markets(aged)) { assert.equal(market.mark.stale, true); assert.equal(market.active, false); }
  assert.equal((await reader.status(aged)).ok, false);
});
for (const bad of ['owner', 'magic', 'size', 'dex', 'feed-owner', 'feed-id', 'lp-binding', 'slot'] as const) test(`rejects invalid ${bad}`, async () => {
  const { c, rpc } = context(), key = pins.PERCOLATOR_MARKETS.BTC;
  if (bad === 'owner') rpc.accounts.get(key)!.owner = pins.PERCOLATOR_USDC;
  if (bad === 'magic') rpc.mutate(key, b => b.writeUInt32LE(0, 0));
  if (bad === 'size') rpc.accounts.get(key)!.dataB64 = Buffer.alloc(415).toString('base64');
  if (bad === 'dex') rpc.mutate(key, b => new PublicKey(pins.PERCOLATOR_USDC).toBuffer().copy(b, MktOff.dex));
  if (bad === 'feed-owner') rpc.accounts.get(pins.PERCOLATOR_FEEDS.BTC)!.owner = pins.PERCOLATOR_USDC;
  if (bad === 'feed-id') rpc.mutate(pins.PERCOLATOR_FEEDS.BTC, b => { b[41] = b[41]! ^ 1; });
  if (bad === 'lp-binding') rpc.mutate(pins.PERCOLATOR_LP, b => b.fill(0, PflOff.matcherCtx, PflOff.matcherCtx + 32));
  if (bad === 'slot') rpc.accounts.get(key)!.slot--;
  if (bad === 'feed-id') assert.equal((await reader.status(c)).ok, false);
  else await assert.rejects(reader.markets(c));
});

function synthetic(long: boolean) {
  const m: MktState = { key: 'market', marketId: 1n, status: 0, markPrice: 100000000n, lastOracleSlot: 1n, maxStaleness: 9000n, lastRampSlot: 0n,
    imBps: 1000n, mmBps: 600n, liqFeeBps: 50n, maxMoveBps: 100n, minMm: 0n, maxFrontBps: 0n, realizedPool: 0n, insurance: 0n, insFronted: 0n,
    totalPosPnl: 0n, oiLong: 1000000n, oiShort: 1000000n, rawBasisLong: 1000000n, rawBasisShort: 1000000n, adlLong: ADL_ONE, adlShort: ADL_ONE,
    kLong: K_ZERO, kShort: K_ZERO, deficitMode: 0 };
  const leg: LegState = { index: 0, side: long ? SIDE.LONG : SIDE.SHORT, market: m.key, marketId: 1n, rawBasis: 1000000n, entryK: K_ZERO,
    posPnl: 0n, cachedMm: 6000000n, cachedIm: 10000000n, lastRefreshSlot: 1n, lockedMm: 6000000n, bankruptMark: 0 };
  const portfolio: PflState = { key: 'portfolio', owner: 'owner', dex: 'dex', capital: 14000000n, totalLockedMm: 6000000n, totalMm: 6000000n, totalIm: 10000000n, legs: [leg] };
  return { m, leg, portfolio, map: new Map([[m.key, m]]) };
}
for (const long of [true, false]) test(`liquidation bisection finds the atom boundary for ${long ? 'long' : 'short'}`, () => {
  const { m, leg, portfolio, map } = synthetic(long);
  const price = liquidationPrice(portfolio, leg, map, 1n);
  // Independent analytical boundary: e = 20 +/- (P - 100); MM = ceil(P * 0.06), USD6.
  assert.equal(price, long ? 85106382n : 113207548n);
  assert.ok(long ? price < m.markPrice : price > m.markPrice);
  assert.equal(marginAt(portfolio, 0, map, 1n, price).liquidatable, true);
  assert.equal(marginAt(portfolio, 0, map, 1n, long ? price + 1n : price - 1n).liquidatable, false);
  assert.equal(marginAt(portfolio, 0, map, 1n).equity, 20000000n);
  assert.equal(portfolio.capital, 14000000n); assert.equal(m.markPrice, 100000000n);
});
test('ADL quantity, gain floor, loss ceil and margin floor follow protocol arithmetic', () => {
  const { m, leg } = synthetic(true);
  m.adlLong = ADL_ONE - 1n; leg.rawBasis = 3n;
  assert.equal(legEffQty(m, leg), 2n);
  m.kLong = K_ZERO + 1n; assert.equal(unsettledPnl(m, leg), 0n);
  m.kLong = K_ZERO - 1n; assert.equal(unsettledPnl(m, leg), -1n);
  assert.equal(marginWithFloor(1n, 1n, 1n, 10n), 10n);
  assert.equal(marginWithFloor(0n, 1n, 1n, 10n), 0n);
  assert.equal(atPrice(m, m.markPrice - 1n).kLong, m.kLong - 1n);
});
test('liquidation returns current mark when already unsafe, 0 when there is no crossing', () => {
  const { m, leg, portfolio, map } = synthetic(true);
  portfolio.capital = 0n; leg.lockedMm = 1n; portfolio.totalLockedMm = 1n;
  assert.equal(liquidationPrice(portfolio, leg, map, 1n), m.markPrice);
  portfolio.capital = MAX_PRICE * 1000000n;
  assert.equal(liquidationPrice(portfolio, leg, map, 1n), 0n);
});
test('sibling locked margin is isolated and missing sibling state fails closed', () => {
  const { m, leg, portfolio, map } = synthetic(true);
  const sibling = { ...leg, index: 1, market: 'sibling', marketId: 2n, lockedMm: 100000000n, cachedMm: 100000000n };
  portfolio.legs.push(sibling); portfolio.totalLockedMm += sibling.lockedMm; portfolio.totalMm += sibling.cachedMm;
  assert.throws(() => marginAt(portfolio, 0, map, 1n), /Sibling/);
  map.set('sibling', { ...m, key: 'sibling', marketId: 2n, mmBps: 10000n });
  assert.equal(marginAt(portfolio, 0, map, 1n).equity, 20000000n);
});
test('discovery accepts off-curve owners and multiple portfolios and rejects unfiltered RPC rows', async () => {
  const { c, rpc } = context();
  const owner = PublicKey.findProgramAddressSync([Buffer.from('ven03-owner')], new PublicKey(pins.PERCOLATOR_PROGRAM_ID))[0];
  assert.equal(PublicKey.isOnCurve(owner.toBytes()), false);
  rpc.mutate(pins.PERCOLATOR_LP, b => owner.toBuffer().copy(b, PflOff.owner));
  const another = { ...rpc.accounts.get(pins.PERCOLATOR_LP)!, address: pins.PERCOLATOR_USDC };
  rpc.accounts.set(another.address, another);
  const positions = await reader.positions(c, owner.toBase58());
  assert.equal(positions.length, 2); assert.ok(positions.every(p => p.owner === owner.toBase58()));
  rpc.getProgramAccounts = async () => [rpc.accounts.get(pins.PERCOLATOR_LP)!];
  await assert.rejects(reader.positions(c, pins.PERCOLATOR_USDC), /ownership mismatch/);
});
test('a snapshot older than portfolio discovery is refused even if an RPC ignores minContextSlot', async () => {
  const { c, rpc } = context();
  const s = await snapshot(c), owner = s.lp.owner.toBase58();
  const portfolio = { ...rpc.accounts.get(pins.PERCOLATOR_LP)!, slot: recording.slot + 1 };
  rpc.getProgramAccounts = async () => [portfolio];
  rpc.getAccounts = async addresses => addresses.map(a => rpc.accounts.get(a) ?? null);
  await assert.rejects(reader.positions(c, owner), /predates portfolio discovery/);
});
