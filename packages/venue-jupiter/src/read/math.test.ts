import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JUPITER_CUSTODIES } from '../pins.ts';
import { decodeCustody, decodePosition } from './accounts.ts';
import { BPS, USD, borrowFee, cumulativeInterest, exact, fees, hourlyBorrow, imbalance, liquidationPrice, pnl, powerCeil, usd6 } from './math.ts';
import { recording } from './acceptance-inputs.ts';
const base = decodeCustody(recording.accounts[JUPITER_CUSTODIES.SOL]!);
const position = decodePosition(recording.accounts[recording.positionAddresses[1]!]!);
const references = JSON.parse(readFileSync(new URL('fixtures/formulas.json', import.meta.url), 'utf8')) as {
  vectors: ({ kind: 'position'; side: 'long' | 'short'; collateral: string; pnl: string; liquidation: string }
    | { kind: 'borrow'; model: string; hourly: string; cumulative: string; fee: string })[] };
for (const v of references.vectors) {
  test(`IDL equations: ${v.kind} ${v.kind === 'position' ? `${v.side} collateral=${v.collateral}` : v.model}`, () => {
    if (v.kind === 'position') {
      const p = { ...position, side: v.side, price: 90_000_000n, sizeUsd: 5_000_000_000n,
        collateralUsd: BigInt(v.collateral), cumulativeInterestSnapshot: 1_000_000_000n };
      const c = { ...base, fundingRateState: { ...base.fundingRateState, cumulativeInterestRate: 1_000_012_345n },
        pricing: { ...base.pricing, maxLeverage: 5_000_000n, tradeImpactFeeScalar: 1_000_000_000_000n } };
      assert.equal(pnl(p, 100_000_000n).toString(), v.pnl);
      assert.equal(liquidationPrice(p, c, c).toString(), v.liquidation);
    } else {
      const c = { ...base, assets: { ...base.assets, owned: v.model === 'zero-owned' ? 0n : 1_000_000_000n,
        locked: v.model === 'jump-high' ? 900_000_000n : 400_000_000n },
        debt: v.model === 'debt' ? 100_000_000_000_000_000n : 0n, borrowLendInterestsAccured: 0n,
        fundingRateState: { cumulativeInterestRate: 1_000_000_000n, lastUpdate: 1000n, hourlyFundingDbps: v.model === 'linear' ? 100n : 0n },
        jumpRateState: { minRateBps: 100n, maxRateBps: 1000n, targetRateBps: 500n, targetUtilizationRate: 800_000_000n } };
      const p = { ...position, sizeUsd: 5_000_000_000n, cumulativeInterestSnapshot: 1_000_000_000n };
      assert.equal(hourlyBorrow(c).toString(), v.hourly);
      assert.equal(cumulativeInterest(c, 4600n).toString(), v.cumulative);
      assert.equal(borrowFee(p, c, 4600n).toString(), v.fee);
    }
  });
}
test('base + linear impact fee rounds up at the micro-dollar boundary', () => {
  const c = { ...base, increasePositionBps: 6n, pricing: { ...base.pricing, tradeImpactFeeScalar: 1_000_000_000_000n },
    priceImpactBuffer: { ...base.priceImpactBuffer, feeFactor: 0n } };
  assert.deepEqual(fees(c, 11_000_001n, true, 2_000_000_000n), { totalBps: 7n, feeUsd: 7701n, baseFeeUsd: 6600n });
  assert.equal(fees(c, 0n, true, 2_000_000_000n).feeUsd, 0n);
});
test('fractional f32 impact powers use integer amounts and conservative rounding', () => {
  assert.equal(powerCeil(16n, 1n, 1.25), 32n);
  assert.equal(powerCeil(2n, 1n, 1.25), 3n);
  assert.equal(powerCeil(1n, 1n, 1.35), 1n);
  assert.equal(powerCeil(100000000000000000000n, 1n, 2), 10000000000000000000000000000000000000000n);
  assert.throws(() => powerCeil(2n, 0n, 1.25), /Unsupported/);
});
test('rolling impact expires buckets across a minute boundary and caps additive fees', () => {
  const c = { ...base, pricing: { ...base.pricing, tradeImpactFeeScalar: 0n }, priceImpactBuffer: {
    openInterest: Array.from({ length: 60 }, (_, i) => i === 59 ? 100n : i === 0 ? 100000n : 0n),
    lastUpdated: 119n, feeFactor: 1n, exponent: 2, deltaImbalanceThresholdDecimal: 1n, maxFeeBps: 20n } };
  assert.equal(imbalance(c, 2n, true, 120n), 102n);
  assert.equal(imbalance(c, 2n, false, 180n), -2n);
  assert.equal(fees(c, USD, true, 120n).totalBps, 20n);
});
test('protocol amount conversions preserve values above Number.MAX_SAFE_INTEGER', () => {
  assert.equal(usd6('9007199254740.993001'), 9007199254740993001n);
  assert.equal(exact(9007199254740993001n), '9007199254740.993001');
  assert.equal(exact(-1n), '-0.000001');
  assert.equal(exact(10n, 0), '10');
  assert.throws(() => usd6('1.0000001'));
  assert.throws(() => usd6('1e3'));
  assert.throws(() => usd6('18446744073709551616'));
  assert.equal(pnl({ ...position, side: 'long', sizeUsd: 9007199254740993000n, price: 2n }, 3n), 4503599627370496500n);
  assert.equal(BPS, 10000n);
});
test('zero positions and time at/before interest update accrue nothing', () => {
  assert.equal(pnl({ ...position, sizeUsd: 0n }, 0n), 0n);
  assert.equal(borrowFee({ ...position, sizeUsd: 0n }, base, 0n), 0n);
  assert.equal(liquidationPrice({ ...position, sizeUsd: 0n }, base, base), 0n);
  assert.equal(cumulativeInterest(base, base.fundingRateState.lastUpdate - 1n), base.fundingRateState.cumulativeInterestRate);
  assert.throws(() => borrowFee({ ...position, sizeUsd: 1n, cumulativeInterestSnapshot: 2n ** 127n }, base, 0n), /snapshot/);
});
test('signed PnL truncates dust toward zero on either side, including above 2^53', () => {
  for (const side of ['long', 'short'] as const) {
    const p = { ...position, side, sizeUsd: 5n, price: 3n };
    assert.equal(pnl(p, 4n), side === 'long' ? 1n : -1n);
    assert.equal(pnl(p, 2n), side === 'long' ? -1n : 1n);
    assert.equal(pnl({ ...p, sizeUsd: 1n }, 4n), 0n);
  }
  assert.throws(() => pnl({ ...position, sizeUsd: 1n, price: 0n }, 1n), /price/);
});
test('liquidation preserves individual floors, equality and zero clamping', () => {
  const c = { ...base, decreasePositionBps: 0n,
    pricing: { ...base.pricing, maxLeverage: 30_000n, tradeImpactFeeScalar: 0n },
    fundingRateState: { ...base.fundingRateState, cumulativeInterestRate: 0n } };
  for (const side of ['long', 'short'] as const) {
    const p = { ...position, side, price: 7n, sizeUsd: 10n, cumulativeInterestSnapshot: 0n };
    assert.equal(liquidationPrice({ ...p, collateralUsd: 3n }, c, c), 7n);
    assert.equal(liquidationPrice({ ...p, collateralUsd: 0n }, c, c), side === 'long' ? 9n : 5n);
    assert.equal(liquidationPrice({ ...p, collateralUsd: 100n }, c, c), side === 'long' ? 0n : 74n);
  }
});
