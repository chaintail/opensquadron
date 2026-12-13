import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { PerpPositionSchema, RiskReportSchema, SquadronOverviewSchema, SquadronSnapshotSchema } from '@opensquadron/contracts';
import type { AccountInfo } from '@opensquadron/contracts';
import { SolanaRpc } from '@opensquadron/solana';
import { createChainReadSource } from './source.ts';
import { createReadRouter } from './router.ts';
import { withReadHttp } from './http-proof.ts';

const load = async (name: string) => JSON.parse(await readFile(new URL('../../../../../packages/' + name, import.meta.url), 'utf8')) as unknown;
const snapshot = SquadronSnapshotSchema.parse(await load('contracts/fixtures/core/snapshot.json'));
const input = await load('venue-jupiter/src/read/fixtures/mainnet.json') as {
  vault: string; observedAt: number; accounts: Record<string, AccountInfo>; positionAddresses: string[];
};
snapshot.vaults = [{ ...snapshot.vaults[0]!, address: input.vault }];
const path = (resource: string) => '/v1/squadrons/' + snapshot.multisig + '/' + resource;

// Reopen only the notional and collateral on VEN-01's recorded SOL short. Its original entry,
// interest snapshot, vault, custodies, oracle prices and timestamps are used without alteration.
function offlineSource(at: number) {
  const address = input.positionAddresses[1]!;
  const position = input.accounts[address]!;
  const bytes = Buffer.from(position.dataB64, 'base64');
  bytes.writeBigUInt64LE(5_000_000_000n, 161);
  bytes.writeBigUInt64LE(1_000_000_000n, 169);
  const accounts = { ...input.accounts, [address]: { ...position, dataB64: bytes.toString('base64') } };
  let batches = 0;
  const rpc = Object.assign(new SolanaRpc(['https://rpc.example'], {
    fetch: async () => { throw new Error('Offline tests cannot request a network response'); },
  }), {
    getAccount: async (key: string) => accounts[key] ?? null,
    getAccounts: async (keys: string[]) => { batches++; return keys.map(k => accounts[k] ?? null); },
  });
  const source = createChainReadSource(rpc, { now: () => at, coverage: 'jupiter' });
  return {
    ...source, snapshot: async () => snapshot, proposals: async () => [],
    balancesWithEvidence: async () => ({ balances: [], observedAt: at - 20 }),
    batches: () => batches,
  };
}

test('recorded Jupiter marks and interest reconcile the same account across all three HTTP views', async () => {
  const at = input.observedAt;
  const source = offlineSource(at);
  await withReadHttp(createReadRouter(source, () => at), async get => {
    const positions = await get(path('positions'));
    const overview = await get(path('overview'));
    const risk = await get(path('risk'));
    for (const result of [positions, overview, risk]) {
      assert.equal(result.status, 200);
      assert.equal(result.headers['x-opensquadron-read-at'], String(at));
      assert.equal(result.headers['x-opensquadron-mark-at'], '1796393003000');
      assert.equal(result.headers['x-opensquadron-balance-at'], result === positions ? undefined : String(at - 20));
      assert.match(String(result.headers['cache-control']), /no-store/);
      assert.match(String(result.headers['access-control-expose-headers']), /X-OpenSquadron-Mark-At/);
    }
    const [p] = PerpPositionSchema.array().length(1).parse(positions.body);
    assert.ok(p);
    assert.equal(p.collateralMint, 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
    assert.equal(p.unrealizedPnlUsd, '2814.776991');
    // USDC borrowing accrued 256007487 + 4 - 113305422 rate units at the recorded instant.
    assert.equal(p.accruedFeesUsd, '713.510345');
    assert.notEqual(p.closeFeeUsd, '0');
    assert.equal(p.equityUsd, '3101.266646');
    const treasury = SquadronOverviewSchema.parse(overview.body);
    const report = RiskReportSchema.parse(risk.body);
    assert.equal(treasury.navUsd, p.equityUsd);
    assert.equal(report.heldAtVenuesUsd, p.equityUsd);
    assert.equal(report.navUsd, treasury.navUsd);
    assert.deepEqual(report.exposure, treasury.exposure);
    assert.equal(report.exposure[0]?.perpUsd, '-5000');
  });
  assert.equal(source.batches(), 9, 'no extra RPC pass to attach mark timestamps');
});

test('recorded oracle data fails closed if stale or from the future', async () => {
  for (const at of [input.observedAt + 60_001, input.observedAt - 2_000]) {
    await withReadHttp(createReadRouter(offlineSource(at), () => at), async get => {
      for (const name of ['positions', 'risk', 'overview']) {
        const response = await get(path(name));
        assert.equal(response.status, 503);
        assert.equal(response.headers['x-opensquadron-mark-at'], undefined);
      }
    });
  }
});
