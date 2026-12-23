import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DecodedAction, Exact, Finding, Reading } from '@opensquadron/contracts';
import { FindingSchema } from '@opensquadron/contracts';
import { checkSwapMinimum } from '@opensquadron/intel';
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

function provider(id: 'cmc' | 'keyless', value: Exact, at = NOW, sourceAt = at): MarketSource {
  return { id, async prices(mints) {
    return Object.fromEntries(mints.map(mint => [mint, reading(value, { source: id === 'cmc' ? id : 'jupiter', observedAt: at,
      sourceAt, endpoint: id === 'cmc' ? '/v2/cryptocurrency/quotes/latest' : '/price/v3' })]));
  } };
}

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
