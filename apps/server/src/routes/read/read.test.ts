import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { ApiErrorSchema, FindingSchema, PerpPositionSchema, ProposalViewSchema, RiskReportSchema, SquadronOverviewSchema, SquadronSnapshotSchema } from '@opensquadron/contracts';
import type { PerpPosition, ValuedBalance } from '@opensquadron/contracts';
import { healthFindings } from '@opensquadron/squads';
import { createReadRouter } from './router.ts';
import type { ReadSource } from './router.ts';
import { withReadHttp } from './http-proof.ts';

const fixture = async (name: string) => JSON.parse(await readFile(new URL(`../../../../../packages/contracts/fixtures/core/${name}.json`, import.meta.url), 'utf8')) as unknown;
const snapshot = SquadronSnapshotSchema.parse(await fixture('snapshot'));
const positions = PerpPositionSchema.array().parse(await fixture('positions')).map(p => ({ ...p, owner: snapshot.vaults[0]!.address }));
const proposals = ProposalViewSchema.array().parse(await fixture('proposals'));
const instant = Date.parse('2026-12-04T12:00:00Z');
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
function balances(): ValuedBalance[] {
  return [
    { holder: 'vault', vaultIndex: 0, owner: snapshot.vaults[0]!.address, asset: { mint: 'SOL', symbol: 'SOL', decimals: 9 }, amount: '1000000000', price: { value: '100', source: 'pyth', observedAt: instant, stale: false, endpoint: 'https://rpc.example' } },
    { holder: 'vault', vaultIndex: 0, owner: snapshot.vaults[0]!.address, asset: { mint: USDC, symbol: 'USDC', decimals: 6 }, amount: '100000000', price: { value: '1', source: 'pyth', observedAt: instant, stale: false } },
  ];
}
function source(overrides: Partial<ReadSource> = {}): ReadSource {
  return { snapshot: async () => snapshot, positions: async () => [], balances: async () => balances(), proposals: async () => proposals,
    health: async () => healthFindings(snapshot, { proposals }, { now: instant, endpoint: 'https://rpc.example' }), ...overrides };
}
const path = (resource: string) => `/v1/squadrons/${snapshot.multisig}/${resource}`;

test('four public GET responses validate with the frozen schemas', async () => {
  await withReadHttp(createReadRouter(source(), () => instant), async get => {
    for (const [resource, schema] of [ ['overview', SquadronOverviewSchema], ['positions', PerpPositionSchema.array()], ['risk', RiskReportSchema], ['health', FindingSchema.array()] ] as const) {
      const response = await get(path(resource));
      assert.equal(response.status, 200, JSON.stringify(response.body));
      schema.parse(response.body);
    }
    const overview = SquadronOverviewSchema.parse((await get(path('overview'))).body);
    assert.equal(overview.navUsd, '200');
    assert.equal(overview.exposure.find(e => e.asset === 'SOL')?.spotUsd, '100');
    const risk = RiskReportSchema.parse((await get(path('risk?monthlySpendUsd=25'))).body);
    assert.equal(risk.runwayMonths, '4');
    assert.equal(risk.stress[0]?.changeUsd, '-20');
    assert.equal(risk.leverage, '1');
  });
});

test('equity enters NAV once and short notional offsets spot with exact arithmetic', async () => {
  const position: PerpPosition = { ...positions[0]!, venue: 'jupiter', symbol: 'SOL', owner: snapshot.vaults[0]!.address, side: 'short', collateralUsd: '20', accruedFeesUsd: '0', unrealizedPnlUsd: '5', notionalUsd: '100' };
  await withReadHttp(createReadRouter(source({ positions: async () => [position] }), () => instant), async get => {
    const overview = SquadronOverviewSchema.parse((await get(path('overview'))).body);
    assert.equal(overview.navUsd, '225');
    assert.equal(overview.exposure.find(e => e.asset === 'SOL')?.netUsd, '0');
    assert.equal(overview.exposure.find(e => e.asset === 'SOL')?.grossUsd, '200');
    const risk = RiskReportSchema.parse((await get(path('risk'))).body);
    assert.equal(risk.heldAtVenuesUsd, '25');
    assert.equal(risk.marginUsePct, '8.88888889');
  });
});

test('malformed addresses and monthly spending fail before reading chain', async () => {
  let calls = 0;
  await withReadHttp(createReadRouter(source({ snapshot: async () => { calls++; return snapshot; } })), async get => {
    for (const address of ['bad', 'z'.repeat(44)]) {
      assert.equal((await get(`/v1/squadrons/${address}/overview`)).status, 400);
    }
    for (const value of ['-1', '1e3', '1&monthlySpendUsd=2', 'NaN']) {
      const result = await get(path(`risk?monthlySpendUsd=${value}`));
      assert.equal(result.status, 400);
      ApiErrorSchema.parse(result.body);
    }
    assert.equal(calls, 0);
  });
});

test('an unreadable holding, stale price, or foreign position is a bounded 503', async () => {
  for (const override of [
    { balances: async () => [{ ...balances()[0]!, price: undefined }] },
    { balances: async () => [{ ...balances()[0]!, price: { ...balances()[0]!.price!, stale: true } }] },
    { balances: async () => { throw new Error('https://secret.example/key/private'); } },
    { positions: async () => [{ ...positions[0]!, owner: USDC }] },
  ]) await withReadHttp(createReadRouter(source(override)), async get => {
    const response = await get(path('overview'));
    assert.equal(response.status, 503);
    ApiErrorSchema.parse(response.body);
    assert.doesNotMatch(JSON.stringify(response.body), /secret|private/);
  });
});

test('positions and health do not depend on valuation availability; empty treasury is zero', async () => {
  await withReadHttp(createReadRouter(source({ balances: async () => { throw new Error('price offline'); } })), async get => {
    assert.equal((await get(path('positions'))).status, 200);
    assert.equal((await get(path('health'))).status, 200);
  });
  await withReadHttp(createReadRouter(source({ balances: async () => [] })), async get => {
    const overview = SquadronOverviewSchema.parse((await get(path('overview'))).body);
    assert.equal(overview.navUsd, '0');
    assert.deepEqual(overview.exposure, []);
  });
});

function openPosition(fields: Partial<PerpPosition> = {}): PerpPosition {
  return { ...positions[0]!, collateralUsd: '20', unrealizedPnlUsd: '5', notionalUsd: '100', ...fields };
}

test('explicit fees or reported equity support NAV, without subtracting a future close cost', async () => {
  for (const fields of [
    { accruedFeesUsd: '2.00000001' },
    { equityUsd: '22.99999999' },
    { equityUsd: '22.99999999', accruedFeesUsd: '2.00000001' },
  ]) {
    const p = openPosition({ ...fields, closeFeeUsd: '0.75' });
    await withReadHttp(createReadRouter(source({ positions: async () => [p] }), () => instant), async get => {
      const result = await get(path('positions'));
      assert.equal(result.headers['x-opensquadron-read-at'], String(instant));
      assert.equal(result.headers['x-opensquadron-mark-at'], undefined);
      const overview = SquadronOverviewSchema.parse((await get(path('overview'))).body);
      const risk = RiskReportSchema.parse((await get(path('risk'))).body);
      assert.equal(overview.navUsd, '222.99999999');
      assert.equal(risk.navUsd, overview.navUsd);
      assert.equal(risk.heldAtVenuesUsd, '22.99999999');
      assert.deepEqual(risk.exposure, overview.exposure);
    });
  }
});

test('a signed underwater position reduces NAV and shared funded accounts contribute collateral once', async () => {
  const loss = openPosition({ accruedFeesUsd: '28', equityUsd: '-3' });
  const account = positions[2]!.account;
  const primary = openPosition({ account, venue: 'phoenix', equityUsd: '28', accruedFeesUsd: '-2' });
  const secondary = { ...primary, symbol: 'BTC', unrealizedPnlUsd: '2', accruedFeesUsd: '1' };
  const read = source({ positions: async () => [loss, primary, secondary] });
  await withReadHttp(createReadRouter(read, () => instant), async get => {
    const overview = SquadronOverviewSchema.parse((await get(path('overview'))).body);
    const risk = RiskReportSchema.parse((await get(path('risk'))).body);
    assert.equal(overview.navUsd, '225');
    assert.equal(risk.navUsd, '225');
    assert.equal(risk.heldAtVenuesUsd, '25');
    assert.equal(risk.marginUsePct, '17.77777778');
    assert.equal(risk.exposure.find(row => row.asset === 'SOL')?.perpUsd, '-200');
    assert.equal(risk.exposure.find(row => row.asset === 'BTC')?.perpUsd, '-100');
  });
});

test('unknown or conflicting equity, settlement and account coverage cannot become a partial NAV', async () => {
  const p = openPosition({ accruedFeesUsd: '3', equityUsd: '22' });
  for (const rows of [
    [openPosition()], [{ ...p, markPrice: '0' }], [{ ...p, accruedFeesUsd: '-3' }],
    [{ ...p, equityUsd: '25' }], [p, p], [p, { ...p, symbol: 'BTC' }],
    [{ ...p, pending: positions[1]!.pending }],
    [{ ...p, venue: 'phoenix' }, { ...p, venue: 'phoenix', symbol: 'BTC', equityUsd: '24' }],
  ] satisfies PerpPosition[][]) {
    await withReadHttp(createReadRouter(source({ positions: async () => rows }), () => instant), async get => {
      assert.equal((await get(path('positions'))).status, 200);
      for (const resource of ['overview', 'risk']) {
        const response = await get(path(resource));
        assert.equal(response.status, 503);
        assert.equal(response.headers['x-opensquadron-mark-at'], undefined);
        ApiErrorSchema.parse(response.body);
      }
    });
  }
});

test('an expired balance, valuation, or oracle observation invalidates the responding view', async () => {
  const p = openPosition({ accruedFeesUsd: '0' });
  for (const when of [instant - 60_001, instant + 1, 0]) {
    const stale = balances();
    stale[0]!.price!.sourceAt = when;
    for (const change of [
      { positionsWithEvidence: async () => ({ positions: [p], observedAt: instant, sourceAt: when }) },
      { balancesWithEvidence: async () => ({ balances: balances(), observedAt: when }) },
      { balances: async () => stale },
    ]) {
      await withReadHttp(createReadRouter(source(change), () => instant), async get => {
        for (const resource of ['overview', 'risk']) assert.equal((await get(path(resource))).status, 503);
        assert.equal((await get(path('positions'))).status, change.positionsWithEvidence ? 503 : 200);
      });
    }
  }
});
