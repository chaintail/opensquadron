import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DecodedAction, Exact, Finding, Reading } from '@opensquadron/contracts';
import { FindingSchema } from '@opensquadron/contracts';
import { checkProviderSpread, checkSwapMinimum } from '@opensquadron/intel';
import { createCompositeMarket } from '@opensquadron/market';
import type { MarketSource } from '@opensquadron/market';

const NOW = 1_796_385_600_000;
const MAX_AGE = 120_000;
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const options = { now: NOW, maxAgeMs: MAX_AGE };

function reading(value: Exact, patch: Partial<Reading<Exact>> = {}): Reading<Exact> {
  return { value, source: 'cmc', observedAt: NOW, sourceAt: NOW,
    stale: false, endpoint: '/v2/cryptocurrency/quotes/latest', ...patch };
}

function swap(minBuyAmount: Exact): Extract<DecodedAction, { kind: 'swap' }> {
  return { kind: 'swap', sell: { mint: 'SOL', decimals: 9 }, buy: { mint: USDC, decimals: 6 },
    sellAmount: '1', minBuyAmount, route: 'Orca' };
}

function valid(finding: Finding): Finding {
  assert.deepEqual(FindingSchema.parse(finding), finding);
  return finding;
}

function provider(id: 'cmc' | 'coingecko', value: Exact, at = NOW, sourceAt = at): MarketSource {
  return { id, async prices(mints) {
    return Object.fromEntries(mints.map(mint => [mint, reading(value, { source: id, observedAt: at,
      sourceAt, endpoint: id === 'cmc' ? '/v2/cryptocurrency/quotes/latest' : '/simple/price' })]));
  } };
}

test('discount above tolerance: the frozen minimum must stop', () => {
  const prices = { SOL: reading('130'), [USDC]: reading('1') };
  // Independently tabulated decimal amounts: equality passes, one USDC micro-unit below stops.
  const cases = [
    { minimum: '127.53', tolerance: 50, verdict: 'stop', gap: '1.9' },
    { minimum: '129.87', tolerance: 50, verdict: 'pass', gap: '0.1' },
    { minimum: '129.35', tolerance: 50, verdict: 'pass', gap: '0.5' },
    { minimum: '129.349999', tolerance: 50, verdict: 'stop' },
    { minimum: '129.350001', tolerance: 50, verdict: 'pass' },
    { minimum: '129.675', tolerance: 25, verdict: 'pass' },
    { minimum: '129.674999', tolerance: 25, verdict: 'stop' },
    { minimum: '128.7', tolerance: 100, verdict: 'pass' },
    { minimum: '128.699999', tolerance: 100, verdict: 'stop' },
    { minimum: '127.4', tolerance: 200, verdict: 'pass' },
    { minimum: '127.399999', tolerance: 200, verdict: 'stop' },
    { minimum: '130', tolerance: 50, verdict: 'pass', gap: '0' },
    { minimum: '131', tolerance: 50, verdict: 'pass' },
  ] as const;
  for (const row of cases) {
    const f = valid(checkSwapMinimum(swap(row.minimum), prices, { ...options, toleranceBps: row.tolerance }));
    assert.equal(f.verdict, row.verdict, `minimum=${row.minimum} tolerance=${row.tolerance}`);
    assert.equal(f.code, row.verdict === 'stop' ? 'PRICE_TOLERANCE_EXCEEDED' : undefined);
    assert.equal(f.inputs.referenceMinBuyAmount, '130');
    assert.equal(f.inputs.minBuyAmount, row.minimum);
    if ('gap' in row) assert.equal(f.inputs.underReferencePct, row.gap);
    assert.deepEqual(f.sources, [prices.SOL, prices[USDC]]);
  }
  // A difference below floating-point resolution must retain its direction.
  const precise = { SOL: reading('1'), [USDC]: reading('1') };
  assert.equal(checkSwapMinimum(swap('0.994999999999999999999999'), precise, options).verdict, 'stop');
  assert.equal(checkSwapMinimum(swap('0.995'), precise, options).verdict, 'pass');
});

test('provider spread: two prices two percent apart require review', async () => {
  // CMC is the reference at 100: gaps and whole-bps ceiling are specified without production arithmetic.
  const cases = [
    { other: '102', bps: 200, marked: true, verdict: 'review' },
    { other: '98', bps: 200, marked: true, verdict: 'review' },
    { other: '101', bps: 100, marked: false, verdict: 'pass' },
    { other: '101.000000000000000000001', bps: 101, marked: true, verdict: 'review' },
    { other: '100', bps: 0, marked: false, verdict: 'pass' },
  ] as const;
  for (const row of cases) {
    const market = createCompositeMarket({ providers: [provider('coingecko', row.other), provider('cmc', '100')],
      now: () => NOW, maxAgeMs: MAX_AGE, disagreementBps: 100 });
    const r = (await market.prices(['SOL'])).SOL!;
    // Check the consumer before the metadata: a suppressed gap must visibly lose its Review.
    const f = valid(checkProviderSpread([{ label: 'SOL', reading: r }], options));
    assert.equal(f.verdict, row.verdict, `other=${row.other}`);
    assert.equal(f.code, row.marked ? 'PROVIDER_SPREAD_HIGH' : undefined);
    assert.equal(f.inputs.widestBps, String(row.bps));
    assert.deepEqual(r.disagreement, { bps: row.bps, marked: row.marked, limitBps: 100, compared: ['cmc', 'coingecko'] });
    assert.equal(r.value, '100');
    assert.equal(r.source, 'cmc');
    assert.deepEqual(f.sources, r.readings);
    assert.deepEqual(f.sources.map(s => s.endpoint), ['/v2/cryptocurrency/quotes/latest', '/simple/price']);
  }
  const single = createCompositeMarket({ providers: [provider('cmc', '100')], now: () => NOW });
  const r = (await single.prices(['SOL'])).SOL!;
  assert.equal(r.disagreement.bps, null);
  const unavailable = valid(checkProviderSpread([{ label: 'SOL', reading: r }], options));
  assert.equal(unavailable.verdict, 'review');
  assert.equal(unavailable.code, 'DATA_STALE');
});

test('stale time: an old source timestamp cannot become fresh on receipt', async () => {
  for (const age of [MAX_AGE - 1, MAX_AGE, MAX_AGE + 1]) {
    const sourceAt = NOW - age;
    const market = createCompositeMarket({ providers: [provider('cmc', '130', NOW, sourceAt)],
      now: () => NOW, maxAgeMs: MAX_AGE });
    const r = (await market.prices(['SOL'])).SOL!;
    const expectedStale = age > MAX_AGE;
    assert.equal(r.stale, expectedStale, `source age=${age}, observation age=0`);
    assert.equal(r.readings[0]!.stale, expectedStale);
    assert.equal(r.sourceAt, sourceAt);
    assert.equal(r.observedAt, NOW);
    const f = valid(checkSwapMinimum(swap('129.87'), { SOL: r, [USDC]: reading('1') }, options));
    assert.equal(f.verdict, expectedStale ? 'review' : 'pass');
    assert.equal(f.code, expectedStale ? 'DATA_STALE' : undefined);
  }
  // Cache hits must rejudge age even while the provider cache's TTL has not expired.
  let clock = NOW;
  let calls = 0;
  const cached: MarketSource = { id: 'cmc', async prices() {
    calls++;
    return { SOL: reading('130') };
  } };
  const market = createCompositeMarket({ providers: [cached], now: () => clock, cacheTtlMs: 15_000, maxAgeMs: 1_000 });
  assert.equal((await market.prices(['SOL'])).SOL!.stale, false);
  clock += 1_001;
  const expired = (await market.prices(['SOL'])).SOL!;
  assert.equal(expired.stale, true);
  assert.equal(expired.observedAt, NOW);
  assert.equal(calls, 1);
  // A provider's explicit stale bit stays set, irrespective of the age calculation.
  const flagged: MarketSource = { id: 'cmc', async prices() { return { SOL: reading('130', { stale: true }) }; } };
  const flaggedMarket = createCompositeMarket({ providers: [flagged], now: () => NOW });
  assert.equal((await flaggedMarket.prices(['SOL'])).SOL!.stale, true);
});
