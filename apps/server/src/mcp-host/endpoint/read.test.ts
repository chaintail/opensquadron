import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { SquadronOverviewSchema, SquadronSnapshotSchema } from '@opensquadron/contracts';
import type { PerpPosition, ValuedBalance } from '@opensquadron/contracts';
import { SolanaRpc } from '@opensquadron/solana';
import { sum } from '@opensquadron/risk';
import { createChainReadSource } from '../../routes/read/index.ts';
import type { ReadSource } from '../../routes/read/index.ts';
import { createReadToolHandlers } from './read.ts';
import { treasuryAcceptance } from './acceptance.ts';
import { proofHandlers } from './test-support.ts';

const fixture = async (name: string) => JSON.parse(await readFile(new URL(`../../../../../packages/contracts/fixtures/core/${name}.json`, import.meta.url), 'utf8'));
const snapshot = SquadronSnapshotSchema.parse(await fixture('snapshot'));
const position: PerpPosition = (await fixture('positions'))[0];
const principal = { key: snapshot.members[0]!.key, scopes: ['read'], mode: 'local' } as const;
const context = { principal: { ...principal, scopes: ['read'] as ('read')[] }, signal: new AbortController().signal };
const now = 1796382900000;
const balance = (amount: string): ValuedBalance => ({
  holder: 'vault', owner: snapshot.vaults[0]!.address, vaultIndex: 0,
  asset: { mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', symbol: 'USDC', decimals: 6 },
  amount, price: { value: '1', source: 'chain', observedAt: now, stale: false },
});
function source(overrides: Partial<ReadSource> = {}): ReadSource {
  return { snapshot: async () => snapshot, balances: async () => [balance('10000000'), balance('20000000')],
    positions: async () => [{ ...position, owner: snapshot.vaults[0]!.address, collateralUsd: '20', unrealizedPnlUsd: '6.1234', accruedFeesUsd: '1.1234', equityUsd: '25', closeFeeUsd: '3' }],
    proposals: async () => [], health: async () => [], ...overrides };
}
const options = { appOrigin: 'https://treasury.example', now: () => now, evaluations: async () => [
  { rule: 'reserves', state: 'breach' as const, current: '30', limit: '100', onChain: false },
  { rule: 'leverage', state: 'pass' as const, current: '1', limit: '2', onChain: false },
] };

test('treasury aggregates identical mints, includes venue equity once, filters breaches and uses exact strings', async () => {
  const handlers = createReadToolHandlers({ ...options, source: source() });
  const result = await handlers.get_treasury({ multisig: snapshot.multisig }, context);
  const card = result.structuredContent;
  assert.equal(card.navUsd, '55'); assert.equal(card.liquidReservesUsd, '30');
  assert.deepEqual(card.allocation, [
    { asset: 'USDC', valueUsd: '30', sharePct: '54.54545455' },
    { asset: 'Held at venues', valueUsd: '25', sharePct: '45.45454545' },
  ]);
  assert.equal(sum(card.allocation.map(a => a.valueUsd)), card.navUsd);
  assert.equal(card.breaches.length, 1);
  assert.equal((await handlers.get_positions({ multisig: snapshot.multisig }, context)).structuredContent.positions.length, 1);
  assert.equal((await handlers.get_exposure({ multisig: snapshot.multisig }, context)).structuredContent.navUsd, '55');
});

test('adapter honors paired idle evidence, including debt and expiration during policy evaluation', async () => {
  const idle = { venue: 'phoenix' as const, owner: snapshot.vaults[0]!.address, account: snapshot.createKey,
    slot: snapshot.slot, observedAt: now - 60_000, amount: '50000000', valueUsd: '50' };
  let rows = [idle];
  let time = now;
  const input = { multisig: snapshot.multisig };
  const reader = source({
    positions: async () => assert.fail('lost venue evidence'),
    positionsWithEvidence: async () => ({ positions: [], idleEquity: rows, observedAt: now }),
  });
  const handlers = createReadToolHandlers({ ...options, source: reader, now: () => time });
  const card = (await handlers.get_treasury(input, context)).structuredContent;
  assert.equal(card.navUsd, '80');
  assert.equal(card.liquidReservesUsd, '30');
  assert.equal(card.allocation.find(line => line.asset.startsWith('Phoenix margin'))?.valueUsd, '50');
  assert.deepEqual((await handlers.get_positions(input, context)).structuredContent.positions, []);
  rows = [{ ...idle, amount: '0', valueUsd: '-10' }];
  assert.equal((await handlers.get_exposure(input, context)).structuredContent.navUsd, '20');
  rows = [idle, idle];
  await assert.rejects(handlers.get_treasury(input, context));
  rows = [idle];
  const stalled = createReadToolHandlers({ ...options, source: reader, now: () => time, evaluations: async () => {
    await new Promise(resolve => setImmediate(resolve));
    time++;
    return [];
  } });
  await assert.rejects(stalled.get_treasury(input, context));
});

test('an incomplete or conflicting fee basis cannot become a treasury total', async () => {
  for (const extras of [{}, { accruedFeesUsd: '1', equityUsd: '86' }]) {
    const raw = { ...position, owner: snapshot.vaults[0]!.address, collateralUsd: '20', unrealizedPnlUsd: '5' };
    delete raw.equityUsd;
    delete raw.accruedFeesUsd;
    const handlers = createReadToolHandlers({ ...options, source: source({ positions: async () => [{ ...raw, ...extras }] }) });
    await assert.rejects(async () => handlers.get_treasury({ multisig: snapshot.multisig }, context), /account equity/);
  }
});

test('read adapters reject foreign snapshots, foreign positions and unread policy evaluations', async () => {
  for (const changes of [
    { snapshot: async () => ({ ...snapshot, multisig: '11111111111111111111111111111111' }) },
    { positions: async () => [{ ...position, owner: '11111111111111111111111111111111' }] },
    { balances: async () => [{ ...balance('1'), price: undefined }] },
  ]) {
    const handlers = createReadToolHandlers({ ...options, source: source(changes) });
    await assert.rejects(handlers.get_treasury({ multisig: snapshot.multisig }, context));
  }
  const handlers = createReadToolHandlers({ ...options, source: source(), evaluations: async () => { throw new Error('Policy unavailable'); } });
  await assert.rejects(handlers.get_treasury({ multisig: snapshot.multisig }, context), /Policy unavailable/);
});

test('in-process acceptance lists 13 tools and replays the pinned Jupiter-only mainnet treasury offline', async t => {
  const bytes = await readFile(new URL('../../routes/read/fixtures/mainnet.json', import.meta.url));
  const manifest = await readFile(new URL('../../routes/read/fixtures/integrity.json', import.meta.url), 'utf8');
  assert.equal(createHash('sha256').update(bytes).digest('hex'), JSON.parse(manifest)['mainnet.json']);
  const recording = JSON.parse(bytes.toString('utf8'));
  // The oracle and the request must share the original observation clock, as in the read router replay.
  t.mock.timers.enable({ apis: ['Date'], now: recording.observedAt });
  const recordedOverview = SquadronOverviewSchema.parse(recording.responses.overview);
  const replies = new Map<string, string[]>();
  const key = (endpoint: string, request: { method: string; params: unknown }) => JSON.stringify([endpoint, request.method, request.params]);
  for (const row of recording.calls) {
    const signature = key(row.endpoint, row.request);
    replies.set(signature, [...(replies.get(signature) ?? []), row.responseText]);
  }
  let calls = 0;
  const replay: typeof fetch = async (input, init) => {
    const request = JSON.parse(String(init?.body));
    const text = replies.get(key(String(input), request))?.shift();
    assert(text, `Unrecorded RPC method ${request.method}`);
    calls++;
    return new Response(text.replace(/"id"\s*:\s*[0-9]+/g, `"id":${request.id}`), { status: 200 });
  };
  const endpoints: string[] = [...new Set<string>(recording.calls.map((c: { endpoint: string }) => c.endpoint))];
  const rpc = new SolanaRpc(endpoints, { fetch: replay, retries: 0, batchSize: 1 });
  const read = createChainReadSource(rpc, { now: () => recording.observedAt, coverage: 'jupiter' });
  const handlers = proofHandlers(createReadToolHandlers({ source: read, appOrigin: options.appOrigin,
    now: () => recording.observedAt, evaluations: async () => [] }));
  let checks = 0;
  const result = await treasuryAcceptance({ handlers, multisig: recording.multisig,
    principal: { key: recordedOverview.snapshot.members[0]!.key, scopes: ['read'], mode: 'local' },
    assertAccess: async (identity, multisig) => {
      checks++;
      assert.equal(multisig, recording.multisig);
      assert(recordedOverview.snapshot.members.some(m => m.key === identity.key));
    },
  });
  assert.equal(result.tools, 13); assert.equal(checks, 1); assert(calls > 0);
  assert.equal(result.treasury.navUsd, recordedOverview.navUsd);
  assert.equal(result.treasury.liquidReservesUsd, recordedOverview.liquidReservesUsd);
});
