import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildClose, buildMarketOrder, buildOpen, marketsFromChain, positions, quote, status } from './builders.ts';
import { assetMapAccount, env, makeChainCtx, makeOrderbookHeaderAccount, makeTraderAccount, MULTISIG, VAULT } from './testing.ts';

const request = { symbol: 'SOL' as const, side: 'short' as const, notionalUsd: '0.65', collateralUsd: '5', maxSlippageBps: 300 };
const healthy = makeChainCtx();
const sol = makeOrderbookHeaderAccount('SOL');
const btc = makeOrderbookHeaderAccount('BTC');

const keyMismatch = Buffer.from(sol.dataB64, 'base64');
keyMismatch.write('BTC', 40);
const tickMismatch = Buffer.from(sol.dataB64, 'base64');
tickMismatch.writeBigUInt64LE(999n, 56);
for (const [cause, book] of [
  ['absent', null],
  ['inactive', makeOrderbookHeaderAccount('SOL', 0)],
  ['unreadable', { ...sol, dataB64: 'Aw==' }],
  ['foreign owner', { ...sol, owner: VAULT }],
  ['foreign address', btc],
  ['foreign symbol', { ...sol, dataB64: keyMismatch.toString('base64') }],
  ['foreign terms', { ...sol, dataB64: tickMismatch.toString('base64') }],
] as const) {
  test(`${cause} book leaves positions readable and blocks every order path`, async () => {
    const c = makeChainCtx({ extraAccounts: { [sol.address]: book } });
    const q = await quote(healthy, request);
    const [current] = await positions(c, VAULT);
    assert.equal(current!.symbol, request.symbol);
    const markets = await marketsFromChain(c);
    assert.equal(markets.some(m => m.symbol === 'BTC' && m.active), true);
    assert.equal(markets.some(m => m.symbol === 'SOL' && m.active), false);
    const state = await status(c, VAULT);
    assert.equal(state.tradable, false);
    assert.equal(state.closePath, false);
    await assert.rejects(quote(c, request), /book|market|owner|account/i);
    await assert.rejects(buildOpen(c, q, env), /book|market|owner|account/i);
    await assert.rejects(buildClose(c, current!, '1', 300, env), /book|market|owner|account/i);
    await assert.rejects(buildMarketOrder(c, {
      symbol: 'SOL', side: 'short', reduceOnly: false, sizeBase: q.sizeBase,
      limitPrice: q.limitPrice, referencePrice: q.expectedPrice, bandBps: 300,
    }, env), /book|market|owner|account/i);
  });
}

test('a stale market map prevents fresh quotes and any order with an older quote', async () => {
  const q = await quote(healthy, request);
  const [current] = await positions(healthy, VAULT);
  const stale = makeChainCtx({ extraAccounts: { [assetMapAccount.address]: { ...assetMapAccount, slot: assetMapAccount.slot + 301 } } });
  assert.equal((await status(stale, VAULT)).tradable, false);
  await assert.rejects(quote(stale, request), /stale/);
  await assert.rejects(buildOpen(stale, q, env), /stale/);
  await assert.rejects(buildClose(stale, current!, '1', 300, env), /stale/);
});

test('a fresh header fixes the exact fee and any price, size or fee change requires a new review', async () => {
  const q = await quote(healthy, request);
  assert.equal(q.sizeBase, '0.01');
  assert.equal(q.feeUsd, '0.000226');
  const expensive = makeChainCtx({ extraAccounts: { [sol.address]: makeOrderbookHeaderAccount('SOL', 1, 500) } });
  assert.equal((await quote(expensive, request)).feeUsd, '0.000323');
  await assert.rejects(buildOpen(expensive, q, env), /fee changed/);
  await assert.rejects(buildOpen({ ...healthy, now: q.observedAt + 60_000 }, q, env), /Refresh/);
  await assert.rejects(buildOpen({ ...healthy, now: q.observedAt - 1 }, q, env), /Refresh/);
  await assert.rejects(buildOpen(healthy, { ...q, sizeBase: '0.02' }, env), /size/);
  const [current] = await positions(healthy, VAULT);
  await assert.rejects(buildClose(healthy, { ...current!, sizeBase: '0.02' }, '1', 300, env), /position size changed/);
});

test('a real capability repair requires the pinned trader identity', async () => {
  const restricted = makeTraderAccount({ flags: 0, collateralQuoteLots: 5_000_000n });
  const state = await status(makeChainCtx({ trader: restricted }), VAULT);
  assert.equal(state.ok, true);
  assert.equal(state.tradable, false);
  assert.deepEqual(state.reasons, ['Vault Phoenix trader account lacks required trading capabilities']);
  const wrong = makeTraderAccount({ authority: MULTISIG, flags: 0, collateralQuoteLots: 5_000_000n });
  const foreign = await status(makeChainCtx({ trader: wrong }), VAULT);
  assert.equal(foreign.ok, false);
  assert.equal(foreign.tradable, false);
  assert.match(foreign.reasons.join(' '), /does not belong/);
});
