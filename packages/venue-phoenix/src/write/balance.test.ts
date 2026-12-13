import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Rpc } from '@opensquadron/contracts';
import { createPhoenixVenue, phoenixIdleBalance } from './builders.ts';
import { assetMapAccount, makeChainCtx, makeOrderbookHeaderAccount, makeTraderAccount, MULTISIG, recordingMeta, VAULT } from './testing.ts';
import { PHOENIX_MARKETS, PHOENIX_PERP_ASSET_MAP } from '../pins.ts';
import { phoenixTraderAddress } from './wire.ts';

const venue = createPhoenixVenue();
const account = phoenixTraderAddress(VAULT, 0, 0);

test('paired idle trader equity retains six-decimal precision, account identity and observation time', async () => {
  for (const [lots, amount, valueUsd] of [
    [50_000_000n, '50000000', '50'], [1n, '1', '0.000001'], [-1n, '0', '-0.000001'],
    [9_007_199_254_740_993n, '9007199254740993', '9007199254.740993'],
  ] as const) {
    const ctx = makeChainCtx({ trader: makeTraderAccount({ collateralQuoteLots: lots }) });
    const read = await venue.positionsWithEvidence(ctx, VAULT);
    assert.deepEqual(read.positions, []);
    assert.deepEqual(phoenixIdleBalance(read, VAULT), {
      owner: VAULT, account, slot: recordingMeta.rpcSlot, observedAt: ctx.now, amount, valueUsd,
    });
    assert.throws(() => phoenixIdleBalance(read, MULTISIG), /differs/);
  }
});

test('an unregistered vault or zero allocation contributes no idle margin', async () => {
  for (const trader of [null, makeTraderAccount({ collateralQuoteLots: 0n })]) {
    const read = await venue.positionsWithEvidence(makeChainCtx({ trader }), VAULT);
    assert.deepEqual(read.positions, []);
    assert.equal(phoenixIdleBalance(read, VAULT), null);
  }
});

test('only the active vault needs a second paired snapshot, scoped to its open markets', async () => {
  for (const [vault, active] of [[VAULT, false], [MULTISIG, true]] as const) {
    const trader = makeTraderAccount({
      address: phoenixTraderAddress(vault, 0, 0), authority: vault, collateralQuoteLots: 50_000_000n,
      positions: active ? [{ assetId: 1, baseLotPosition: -2n, virtualQuoteLotPosition: 1_360_000n, cumulativeFundingSnapshot: 0n }] : [],
    });
    const ctx = makeChainCtx({ vault, trader });
    const calls: string[][] = [];
    const rpc: Rpc = { ...ctx.rpc, async readVerified(keys, options) {
      calls.push([...keys]);
      if (calls.length === 2) assert.equal(options?.minContextSlot, trader.slot);
      return ctx.rpc.readVerified(keys, options);
    } };
    const read = await venue.positionsWithEvidence({ ...ctx, rpc }, vault);
    assert.equal(read.positions.length, active ? 1 : 0);
    assert.equal(phoenixIdleBalance(read, vault)?.amount ?? null, active ? null : '50000000');
    assert.deepEqual(calls, active ? [[trader.address], [trader.address, PHOENIX_PERP_ASSET_MAP, PHOENIX_MARKETS.BTC]] : [[trader.address]]);
  }
});

test('a missing trader never reads any busy exchange account and does not need a fallback RPC', async () => {
  const ctx = makeChainCtx({ trader: null });
  let calls = 0;
  const rpc: Rpc = { ...ctx.rpc,
    async getAccounts() { return assert.fail('No single-source reads'); },
    async readVerified(keys, opts) {
      calls++;
      assert.deepEqual(keys, [account]);
      return ctx.rpc.readVerified(keys, opts);
    },
  };
  const read = await venue.positionsWithEvidence({ ...ctx, rpc }, VAULT);
  assert.equal(phoenixIdleBalance(read, VAULT), null);
  assert.equal(calls, 1);
});

test('the active snapshot cannot change trader, endpoint pair, account receipt or slot floor', async () => {
  for (const cause of ['trader', 'removed', 'endpoints', 'slot', 'book hash', 'map hash', 'mismatch']) {
    const ctx = makeChainCtx();
    let calls = 0;
    const rpc: Rpc = { ...ctx.rpc,
      async getAccounts() { return assert.fail('No single-source fallback'); },
      async readVerified(keys, opts) {
        if (!calls++) return ctx.rpc.readVerified(keys, opts);
        assert.equal(opts?.minContextSlot, recordingMeta.rpcSlot);
        if (cause === 'trader' || cause === 'removed') {
          const trader = cause === 'removed' ? null : makeTraderAccount({ collateralQuoteLots: 1n });
          return makeChainCtx({ trader }).rpc.readVerified(keys);
        }
        const result = await ctx.rpc.readVerified(keys, opts);
        if (cause === 'slot') result.read.accounts[0]!.slot--;
        if (cause === 'mismatch') result.read.match = false;
        if (cause === 'endpoints') result.read.endpoints[0] = 'https://other.invalid';
        if (cause === 'book hash') result.read.accounts[2]!.dataHash = '0'.repeat(64);
        if (cause === 'map hash') result.read.accounts[1]!.dataHash = '0'.repeat(64);
        return result;
      },
    };
    await assert.rejects(venue.positionsWithEvidence({ ...ctx, rpc }, VAULT), /changed|behind|receipt|disagreed/);
    assert.equal(calls, 2);
  }
});

test('active equity refuses a missing, inactive, corrupt or stale contributing market', async () => {
  const book = makeOrderbookHeaderAccount('SOL');
  for (const extraAccounts of [
    { [book.address]: null },
    { [book.address]: makeOrderbookHeaderAccount('SOL', 0) },
    { [book.address]: { ...book, dataB64: 'Aw==' } },
    { [assetMapAccount.address]: null },
    { [assetMapAccount.address]: { ...assetMapAccount, dataB64: 'Aw==' } },
  ]) {
    await assert.rejects(venue.positionsWithEvidence(makeChainCtx({ extraAccounts }), VAULT), /book|market|account|map/i);
  }
  const ctx = makeChainCtx();
  const rpc: Rpc = { ...ctx.rpc, async readVerified(keys, options) {
    const result = await ctx.rpc.readVerified(keys, options);
    if (keys.length > 1) {
      result.accounts = result.accounts.map(row => row ? { ...row, slot: row.slot + 301 } : null);
      for (const receipt of result.read.accounts) receipt.slot += 301;
    }
    return result;
  } };
  await assert.rejects(venue.positionsWithEvidence({ ...ctx, rpc }, VAULT), /stale/);
});

test('unverified, misattributed or corrupt trader evidence cannot become an idle balance', async () => {
  const trader = makeTraderAccount({ collateralQuoteLots: 50_000_000n });
  await assert.rejects(venue.positionsWithEvidence(makeChainCtx({ trader, verifiedMatch: false }), VAULT), /disagreed/);
  const other = makeTraderAccount({ authority: MULTISIG, collateralQuoteLots: 50_000_000n });
  await assert.rejects(venue.positionsWithEvidence(makeChainCtx({ trader: other }), VAULT), /authority/);
  for (const fault of ['same host', 'slot', 'hash', 'absent hash']) {
    const ctx = makeChainCtx({ trader: fault === 'absent hash' ? null : trader });
    const rpc = { ...ctx.rpc, readVerified: async (keys: string[]) => {
      const result = await ctx.rpc.readVerified(keys);
      if (fault === 'same host') result.read.endpoints[1] = result.read.endpoints[0];
      else if (fault === 'slot') result.read.accounts[0]!.slot++;
      else result.read.accounts[0]!.dataHash = '0'.repeat(64);
      return result;
    } };
    await assert.rejects(venue.positionsWithEvidence({ ...ctx, rpc }, VAULT), /disagreed|receipt/);
  }
});
