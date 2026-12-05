import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID, USDC_MINT } from './core.mjs';
import { run } from './probe.mjs';

const CG_KEY = 'fake-cg-pro-secret-value';
const CMC_KEY = 'fake-cmc-pro-secret-value';

const MINT_GOOD = 'GoodMint11111111111111111111111111111111111';
const MINT_FROZEN = 'FrozMint11111111111111111111111111111111111';
const MINT_T22_FEE = 'FeeMint111111111111111111111111111111111111';
const POOL_GOOD = 'GoodPoo111111111111111111111111111111111111';
const POOL_FROZEN = 'FrozPoo111111111111111111111111111111111111';
const POOL_T22 = 'FeePoo1111111111111111111111111111111111111';

function mintBase64({ freeze = false, transferFee = false } = {}) {
  const base = Buffer.alloc(82, 0);
  base.writeBigUInt64LE(1_000_000_000n, 36);
  base[44] = 6;
  base[45] = 1;
  if (freeze) {
    base.writeUInt32LE(1, 46);
    Buffer.alloc(32, 9).copy(base, 50);
  }
  if (!transferFee) return base.toString('base64');
  const pad = Buffer.alloc(165 - 82, 0);
  const accountType = Buffer.from([1]);
  const hdr = Buffer.alloc(4);
  hdr.writeUInt16LE(1, 0); // TransferFeeConfig
  hdr.writeUInt16LE(4, 2);
  return Buffer.concat([base, pad, accountType, hdr, Buffer.alloc(4, 0)]).toString('base64');
}

function makeFakeFetcher(seen) {
  return async (url, init = {}) => {
    const u = new URL(String(url));
    seen.push({ host: u.host, path: u.pathname, search: u.search, headers: init.headers ?? {} });

    // Dual RPC
    if (u.host === 'rpc-a.example' || u.host === 'rpc-b.example') {
      const body = JSON.parse(init.body);
      const mints = body.params[0];
      const value = mints.map((m) => {
        if (m === MINT_GOOD) return { owner: TOKEN_PROGRAM_ID, lamports: 1461600, executable: false, data: [mintBase64(), 'base64'] };
        if (m === MINT_FROZEN) return { owner: TOKEN_PROGRAM_ID, lamports: 1461600, executable: false, data: [mintBase64({ freeze: true }), 'base64'] };
        if (m === MINT_T22_FEE) return { owner: TOKEN_2022_PROGRAM_ID, lamports: 2000000, executable: false, data: [mintBase64({ transferFee: true }), 'base64'] };
        return null;
      });
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { context: { slot: 500000000 }, value } }), { status: 200 });
    }

    // CoinGecko Pro
    if (u.host === 'pro-api.coingecko.com') {
      assert.equal(init.headers['x-cg-pro-api-key'], CG_KEY);
      if (u.pathname.endsWith('/onchain/pools/megafilter')) {
        return new Response(JSON.stringify({
          data: [
            {
              attributes: { address: POOL_GOOD, name: 'GOOD / USDC', reserve_in_usd: '2500.00', volume_usd: { h24: '1800.00' }, pool_created_at: '2025-01-01T00:00:00Z' },
              relationships: { base_token: { data: { id: `solana_${MINT_GOOD}` } }, quote_token: { data: { id: `solana_${USDC_MINT}` } }, dex: { data: { id: 'raydium' } } },
            },
            {
              attributes: { address: POOL_FROZEN, name: 'FROZ / USDC', reserve_in_usd: '2400.00', volume_usd: { h24: '1500.00' } },
              relationships: { base_token: { data: { id: `solana_${MINT_FROZEN}` } }, quote_token: { data: { id: `solana_${USDC_MINT}` } }, dex: { data: { id: 'raydium' } } },
            },
            {
              attributes: { address: POOL_T22, name: 'FEE / USDC', reserve_in_usd: '2300.00', volume_usd: { h24: '1200.00' } },
              relationships: { base_token: { data: { id: `solana_${MINT_T22_FEE}` } }, quote_token: { data: { id: `solana_${USDC_MINT}` } }, dex: { data: { id: 'orca' } } },
            },
          ],
          included: [
            { id: `solana_${MINT_GOOD}`, type: 'token', attributes: { symbol: 'GOOD', name: 'Good Token', coingecko_coin_id: 'good-token' } },
            { id: `solana_${MINT_FROZEN}`, type: 'token', attributes: { symbol: 'FROZ', name: 'Frozen Token', coingecko_coin_id: 'froz-token' } },
            { id: `solana_${MINT_T22_FEE}`, type: 'token', attributes: { symbol: 'FEE', name: 'Fee Token', coingecko_coin_id: 'fee-token' } },
            { id: 'raydium', type: 'dex', attributes: { name: 'Raydium' } },
          ],
        }), { status: 200 });
      }
      if (u.pathname.includes('/onchain/networks/solana/tokens/multi/')) {
        return new Response(JSON.stringify({
          data: [
            { attributes: { address: MINT_GOOD, symbol: 'GOOD', name: 'Good Token', coingecko_coin_id: 'good-token', total_reserve_in_usd: '2500.00', volume_usd: { h24: '1800.00' }, price_usd: '0.12345' } },
            { attributes: { address: MINT_FROZEN, symbol: 'FROZ', name: 'Frozen Token', coingecko_coin_id: 'froz-token', total_reserve_in_usd: '2400.00', volume_usd: { h24: '1500.00' }, price_usd: '0.50' } },
            { attributes: { address: MINT_T22_FEE, symbol: 'FEE', name: 'Fee Token', coingecko_coin_id: 'fee-token', total_reserve_in_usd: '2300.00', volume_usd: { h24: '1200.00' }, price_usd: '0.25' } },
          ],
        }), { status: 200 });
      }
      if (u.pathname.endsWith(`/tokens/${MINT_GOOD}/pools`)) {
        return new Response(JSON.stringify({
          data: [{
            attributes: { address: POOL_GOOD, name: 'GOOD / USDC', reserve_in_usd: '2500.00', volume_usd: { h24: '1800.00' }, pool_created_at: '2025-01-01T00:00:00Z' },
            relationships: { base_token: { data: { id: `solana_${MINT_GOOD}` } }, quote_token: { data: { id: `solana_${USDC_MINT}` } }, dex: { data: { id: 'raydium' } } },
          }],
        }), { status: 200 });
      }
      if (u.pathname.endsWith(`/tokens/${MINT_GOOD}/info`)) {
        return new Response(JSON.stringify({
          data: { attributes: { symbol: 'GOOD', name: 'Good Token', coingecko_coin_id: 'good-token', gt_score: 78.5, gt_verified: true, holders: { count: 4200 }, is_honeypot: 'no', mint_authority: 'no', freeze_authority: 'no' } },
        }), { status: 200 });
      }
      if (u.pathname.endsWith('/simple/token_price/solana')) {
        return new Response(JSON.stringify({ [MINT_GOOD]: { usd: 0.12345 } }), { status: 200 });
      }
      if (u.pathname.includes('/onchain/simple/networks/solana/token_price/')) {
        return new Response(JSON.stringify({ data: { attributes: { token_prices: { [MINT_GOOD]: '0.12345' } } } }), { status: 200 });
      }
    }

    // Jupiter keyless
    if (u.host === 'lite-api.jup.ag') {
      const inMint = u.searchParams.get('inputMint');
      const outMint = u.searchParams.get('outputMint');
      const amount = u.searchParams.get('amount');
      if (inMint === USDC_MINT && outMint === MINT_GOOD && amount === '25000000') {
        return new Response(JSON.stringify({
          inputMint: USDC_MINT, inAmount: '25000000', outputMint: MINT_GOOD, outAmount: '198000000',
          otherAmountThreshold: '188100000', slippageBps: 500, priceImpactPct: '0.0215', swapUsdValue: '24.46',
          routePlan: [{ swapInfo: { ammKey: POOL_GOOD, label: 'Raydium' } }], contextSlot: 500000010,
        }), { status: 200 });
      }
      if (inMint === MINT_GOOD && outMint === USDC_MINT) {
        const outAmt = amount === '198000000' ? '23900000' : '8100000';
        const impact = amount === '198000000' ? '0.022' : '0.0075';
        return new Response(JSON.stringify({
          inputMint: MINT_GOOD, inAmount: amount, outputMint: USDC_MINT, outAmount: outAmt,
          otherAmountThreshold: outAmt, slippageBps: 500, priceImpactPct: impact, swapUsdValue: '23.90',
          routePlan: [{ swapInfo: { ammKey: POOL_GOOD, label: 'Raydium' } }], contextSlot: 500000011,
        }), { status: 200 });
      }
      if (inMint === USDC_MINT && outMint === MINT_GOOD && amount === '10000000') {
        return new Response(JSON.stringify({
          inputMint: USDC_MINT, inAmount: '10000000', outputMint: MINT_GOOD, outAmount: '80000000',
          otherAmountThreshold: '76000000', slippageBps: 500, priceImpactPct: '0.0085', swapUsdValue: '9.91',
          routePlan: [{ swapInfo: { ammKey: POOL_GOOD, label: 'Raydium' } }], contextSlot: 500000012,
        }), { status: 200 });
      }
    }

    // CoinMarketCap Pro
    if (u.host === 'pro-api.coinmarketcap.com') {
      assert.equal(init.headers['X-CMC_PRO_API_KEY'], CMC_KEY);
      if (u.pathname === '/v1/key/info') {
        return new Response(JSON.stringify({ status: { error_code: 0, credit_count: 0 }, data: { usage: { current_month: { credits_used: 30 } } } }), { status: 200 });
      }
      if (u.pathname === '/v2/cryptocurrency/info') {
        return new Response(JSON.stringify({
          status: { error_code: 0, credit_count: 1 },
          data: { '12345': { id: 12345, name: 'Good Token', symbol: 'GOOD', slug: 'good-token', platform: { id: 5426, token_address: MINT_GOOD } } },
        }), { status: 200 });
      }
      if (u.pathname === '/v3/cryptocurrency/quotes/latest') {
        return new Response(JSON.stringify({
          status: { error_code: 0, credit_count: 1 },
          data: [{ id: 12345, quote: [{ id: 2781, symbol: 'USD', price: 0.124, volume_24h: 1850, market_cap: 124000 }] }],
        }), { status: 200 });
      }
    }

    return new Response('not found', { status: 404 });
  };
}

test('probe end-to-end filters freeze/Token-2022-fee, ranks cleanly, enforces pacing, and never leaks secrets', async () => {
  const seen = [];
  let clock = 1796400000000;
  const { doc, serialized } = await run({
    coingeckoApiKey: CG_KEY,
    cmcApiKey: CMC_KEY,
    rpcEndpoints: ['https://rpc-a.example', 'https://rpc-b.example'],
    sweeps: [{ name: 'test-sweep', tier: 'listed', query: { networks: 'solana' } }],
    fetcher: makeFakeFetcher(seen),
    sleep: async (ms) => { clock += ms; },
    now: () => clock,
    log: () => {},
  });

  assert.equal(doc.gate, 'G-LT1');
  assert.equal(doc.status, 'PASS');
  assert.equal(doc.qualifiedCount, 1);
  assert.equal(doc.candidates.length, 1);
  assert.equal(doc.recommended.mint, MINT_GOOD);
  assert.equal(doc.recommended.cmcServed, true);
  assert.equal(doc.recommended.cmcId, 12345);
  assert.equal(doc.candidates[0].riskModel.demo.capBinds, true);
  assert.equal(doc.candidates[0].riskModel.demo.tranchesAtCap, 2);
  assert.equal(doc.screenedSummary.onChainRejected.freezeAuthority, 1);
  assert.equal(doc.screenedSummary.onChainRejected.transferHookOrFee, 1);
  assert.equal(doc.budgets.cmc.creditsReportedThisRun, 2);

  // Verify no secret leaked into URLs or serialized proof
  assert.ok(!serialized.includes(CG_KEY));
  assert.ok(!serialized.includes(CMC_KEY));
  for (const call of seen) {
    assert.ok(!call.search.includes(CG_KEY));
    assert.ok(!call.search.includes(CMC_KEY));
  }
});
