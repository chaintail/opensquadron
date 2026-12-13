import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPhoenixVenue, phoenixIdleBalance } from './builders.ts';
import { makeChainCtx, makeTraderAccount, MULTISIG, recordingMeta, VAULT } from './testing.ts';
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

test('two vaults distinguish idle collateral from a shared active account without a second read', async () => {
  for (const [vault, active] of [[VAULT, false], [MULTISIG, true]] as const) {
    const trader = makeTraderAccount({
      address: phoenixTraderAddress(vault, 0, 0), authority: vault, collateralQuoteLots: 50_000_000n,
      positions: active ? [{ assetId: 1, baseLotPosition: -2n, virtualQuoteLotPosition: 1_360_000n, cumulativeFundingSnapshot: 0n }] : [],
    });
    const ctx = makeChainCtx({ vault, trader });
    let calls = 0;
    const rpc = { ...ctx.rpc, readVerified: async (keys: string[]) => { calls++; return ctx.rpc.readVerified(keys); } };
    const read = await venue.positionsWithEvidence({ ...ctx, rpc }, vault);
    assert.equal(read.positions.length, active ? 1 : 0);
    assert.equal(phoenixIdleBalance(read, vault)?.amount ?? null, active ? null : '50000000');
    assert.equal(calls, 1);
  }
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
