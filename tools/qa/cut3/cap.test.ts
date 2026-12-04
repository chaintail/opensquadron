import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MarketRead, SaleContext } from '@opensquadron/agent';
import { assessTreasury, sizeRunwaySales, USDC } from '@opensquadron/agent';
import { observation, policy, snapshot } from './fixtures.ts';

test('pool-impact cap: each raw tranche stays within the signed policy cap', () => {
  const now = 1800000000000;
  const s = snapshot();
  const mint = s.createKey;
  const price = { value: '1', source: 'coingecko' as const, observedAt: now, stale: false, endpoint: 'https://prices.invalid/recorded' };
  const market: MarketRead = { provider: 'coingecko', observedAt: now, gaps: [],
    prices: { [mint]: price, [USDC.mint]: price }, pools: { [mint]: [{
      pool: s.multisig, dex: 'raydium', baseMint: mint, quoteMint: USDC.mint,
      reserveUsd: '2000', volume24hUsd: '10000', source: 'coingecko', observedAt: now,
    }] } };
  for (const cap of [100, 1, 2500, 4999, 5000, 5001, 10000, 0]) {
    const p = policy({ maxPoolImpactBps: cap });
    const assessed = assessTreasury(p, { snapshot: s, observedAt: now, positions: [], balances: [
      { holder: 'vault', vaultIndex: 0, owner: s.vaults[0]!.address, asset: { mint, symbol: 'ASSET', decimals: 2 }, amount: '200000' },
      { holder: 'vault', vaultIndex: 0, owner: s.vaults[0]!.address, asset: USDC, amount: '100000000' },
    ] }, market, { now, maxAgeMs: 120000 });
    assert.ok(assessed.ok);
    const context: SaleContext = { policy: p, assessment: assessed.assessment, market, quote: USDC,
      slippageBps: 50, now, maxAgeMs: 120000 };
    const result = sizeRunwaySales(context);
    if (cap === 0) { assert.equal(result.sales.length, 0); continue; }
    assert.equal(result.sales.length, 1);
    const sale = result.sales[0]!;
    // At price $1, raw units are cents. CoinGecko's $2,000 pool has $1,000 token-side depth.
    const raw = BigInt(sale.sellAmount), reserve = 100000n;
    const withinCap = raw * 10000n <= BigInt(cap) * (reserve + raw);
    observation('pool-impact-cap', { cap, raw: String(raw), tranches: sale.tranches, withinCap });
    assert.ok(withinCap, 'QA09C_CAP: independent constant-product fraction exceeds the signed cap');
    assert.ok(raw > 0n && raw <= 200000n);
    assert.equal(sale.saleUsd, '1000'); // $500 proceeds = s * 1000 / (1000 + s).
    const [whole, fraction = ''] = sale.trancheUsd.split('.');
    assert.ok(fraction.length <= 2);
    assert.equal(BigInt(whole!) * 100n + BigInt(fraction.padEnd(2, '0')), raw);
    if (cap < 5000) assert.ok(sale.tranches > 1);
    else assert.equal(sale.tranches, 1);
  }
});
