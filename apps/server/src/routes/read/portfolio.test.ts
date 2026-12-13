import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Rpc, ValuedBalance } from '@opensquadron/contracts';
import { RiskReportSchema, SquadronOverviewSchema, SquadronSnapshotSchema } from '@opensquadron/contracts';
import sample from '@opensquadron/contracts/fixtures/core/snapshot.json' with { type: 'json' };
import { add } from '@opensquadron/risk';
import { SolanaRpc } from '@opensquadron/solana';
import { PHOENIX_USDC_MINT, phoenixTraderAddress } from '@opensquadron/venue-phoenix';
import { VAULT, makeChainCtx, makeTraderAccount, recordingMeta } from '@opensquadron/venue-phoenix/testing';
import { withReadHttp } from './http-proof.ts';
import { createReadRouter } from './router.ts';
import { createChainReadSource } from './source.ts';

const at = 1_790_000_000_000;
const slot = recordingMeta.rpcSlot;
const snapshot = SquadronSnapshotSchema.parse({ ...sample, slot, vaults: [{ ...sample.vaults[0], address: VAULT }] });
const path = (resource: string) => '/v1/squadrons/' + snapshot.multisig + '/' + resource;
type Fault = 'wrong authority' | 'mismatch' | 'same host' | 'hash' | 'slot' | 'offline' | 'stale' | 'absence';
function treasury(collateral: bigint | null, fault?: Fault) {
  const trader = collateral === null ? null : makeTraderAccount({
    collateralQuoteLots: collateral, authority: fault === 'wrong authority' ? snapshot.multisig : VAULT,
  });
  const ctx = makeChainCtx({ trader, verifiedMatch: fault !== 'mismatch' });
  let calls = 0;
  let time = at;
  const rpc = Object.assign(new SolanaRpc(['https://fixture.invalid'], {
    fetch: async () => { throw new Error('Unexpected network call'); },
  }), {
    readVerified: (async (keys, options) => {
      calls++;
      assert.equal(options?.minContextSlot, slot);
      if (fault === 'offline') throw new Error('Private endpoint cannot be read');
      const pair = await ctx.rpc.readVerified(keys);
      if (fault === 'same host') pair.read.endpoints[1] = pair.read.endpoints[0];
      if (fault === 'hash') pair.read.accounts[0]!.dataHash = '0'.repeat(64);
      if (fault === 'slot') pair.read.accounts[0]!.slot--;
      if (fault === 'absence') pair.read.accounts = [];
      if (fault === 'stale') time += 60_001;
      return pair;
    }) satisfies Rpc['readVerified'],
  });
  const now = () => time;
  const chain = createChainReadSource(rpc, { now, venue: { positions: async () => [] } });
  const balance: ValuedBalance = {
    holder: 'vault', owner: VAULT, vaultIndex: snapshot.vaults[0]!.index,
    asset: { mint: PHOENIX_USDC_MINT, symbol: 'USDC', decimals: 6 }, amount: '100000000',
    price: { value: '1', observedAt: at, source: 'pyth', stale: false },
  };
  const source = { ...chain, snapshot: async () => snapshot, proposals: async () => [], health: async () => [],
    balancesWithEvidence: async () => ({ balances: [balance], observedAt: at }) };
  return { source, rpc, now, calls: () => calls, router: createReadRouter(source, now) };
}

test('a paired idle account changes signed equity without changing vault liquidity or creating exposure', async () => {
  for (const [lots, held, nav] of [
    [50_000_000n, '50', '150'], [-1n, '-0.000001', '99.999999'], [0n, '0', '100'], [null, '0', '100'],
    [9_007_199_254_740_993n, '9007199254.740993', '9007199354.740993'],
  ] as const) {
    const { router, calls } = treasury(lots);
    await withReadHttp(router, async get => {
      const positions = await get(path('positions'));
      assert.deepEqual(positions.body, []);
      assert.equal(positions.headers['x-opensquadron-mark-at'], undefined);
      assert.equal(positions.headers['x-opensquadron-venues'], 'jupiter,phoenix');
      const overview = SquadronOverviewSchema.parse((await get(path('overview') + '?monthlySpendUsd=10')).body);
      assert.equal(overview.navUsd, nav);
      assert.equal(overview.liquidReservesUsd, '100');
      assert.equal(overview.runwayMonths, '10');
      assert.equal(overview.balances.length, 1);
      assert.equal(overview.exposure.length, 1);
      const risk = RiskReportSchema.parse((await get(path('risk'))).body);
      assert.equal(risk.heldAtVenuesUsd, held);
      assert.equal(risk.navUsd, nav);
      assert.equal(calls(), 3);
    });
  }
});

test('trader with two markets contributes a single account equity alongside another idle vault', async () => {
  const other = snapshot.multisig;
  const both = { ...snapshot, vaults: [...snapshot.vaults, { ...snapshot.vaults[0]!, index: 1, address: other }] };
  const idle = makeChainCtx({ trader: makeTraderAccount({ collateralQuoteLots: 50_000_000n }) });
  const trader = makeTraderAccount({
    address: phoenixTraderAddress(other, 0, 0), authority: other, collateralQuoteLots: 100_000_000n,
    positions: [
      { assetId: 0, baseLotPosition: -1n, virtualQuoteLotPosition: 616_600n, cumulativeFundingSnapshot: 51_646n },
      { assetId: 1, baseLotPosition: -2n, virtualQuoteLotPosition: 1_360_000n, cumulativeFundingSnapshot: 0n },
    ],
  });
  const active = makeChainCtx({ vault: other, trader });
  const { rpc, now } = treasury(null);
  rpc.readVerified = (keys, options) => {
    assert.equal(options?.minContextSlot, slot);
    return (keys.includes(trader.address) ? active : idle).rpc.readVerified(keys);
  };
  const chain = createChainReadSource(rpc, { now, venue: { positions: async () => [] } });
  const evidence = await chain.positionsWithEvidence!(both);
  assert.equal(evidence.positions.length, 2);
  assert.equal(evidence.positions[0]!.account, evidence.positions[1]!.account);
  assert.equal(evidence.idleEquity?.length, 1);
  assert.equal(evidence.idleEquity?.[0]?.owner, VAULT);
  const router = createReadRouter({ ...chain, snapshot: async () => both, proposals: async () => [],
    balancesWithEvidence: async () => ({ balances: [], observedAt: at }) }, now);
  await withReadHttp(router, async get => {
    const response = await get(path('risk'));
    const risk = RiskReportSchema.parse(response.body);
    assert.equal(risk.heldAtVenuesUsd, add('50', evidence.positions[0]!.equityUsd!));
    assert.equal(risk.navUsd, risk.heldAtVenuesUsd);
    assert.equal(risk.liquidReservesUsd, '0');
    assert.equal(response.headers['x-opensquadron-mark-at'], undefined);
  });
});

test('unverified or old holdings cannot silently disappear, and health is independent', async () => {
  for (const fault of ['wrong authority', 'mismatch', 'same host', 'hash', 'slot', 'offline', 'stale', 'absence'] as const) {
    const { router, calls } = treasury(fault === 'slot' || fault === 'absence' ? null : 50_000_000n, fault);
    await withReadHttp(router, async get => {
      assert.equal((await get(path('health'))).status, 200);
      assert.equal(calls(), 0);
      const response = await get(path('overview'));
      assert.equal(response.status, 503, fault);
      assert.doesNotMatch(JSON.stringify(response.body), /Private endpoint|fixture\.invalid/);
      assert.equal(calls(), 1);
    });
  }
});

test('Jupiter-only replay names its scope and never consults Phoenix', async () => {
  const { rpc, source, now, calls } = treasury(null, 'offline');
  const replay = createChainReadSource(rpc, { now, venue: { positions: async () => [] }, coverage: 'jupiter' });
  await withReadHttp(createReadRouter({ ...source, positionsWithEvidence: replay.positionsWithEvidence! }, now), async get => {
    const result = await get(path('overview'));
    assert.equal(result.status, 200);
    assert.equal(result.headers['x-opensquadron-venues'], 'jupiter');
    assert.equal(calls(), 0);
  });
});
