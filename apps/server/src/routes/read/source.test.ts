import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { PerpPositionSchema, SquadronOverviewSchema, SquadronSnapshotSchema, TOKEN_PROGRAM_ID } from '@opensquadron/contracts';
import type { AccountInfo, TokenBalance } from '@opensquadron/contracts';
import { SolanaRpc } from '@opensquadron/solana';
import { proposalPda, transactionPda } from '@opensquadron/squads';
import { createChainReadSource } from './source.ts';
import { projectTreasury } from './projections.ts';
import { historyRpc, retainedRows } from '../../agent-host/runner/tests/history-rpc.ts';
import { squadronSummary } from '../../core/mcpRead.ts';
import { createReadRouter } from './router.ts';
import { withReadHttp } from './http-proof.ts';

const snapshot = SquadronSnapshotSchema.parse(JSON.parse(await readFile(new URL('../../../../../packages/contracts/fixtures/core/snapshot.json', import.meta.url), 'utf8')));
snapshot.vaults = snapshot.vaults.slice(0, 1);
const instant = 1_796_385_600_000;
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

function setup(options: { stale?: boolean; wrongMintOwner?: boolean; wrongTokenOwner?: boolean; noPrice?: boolean; unknownMint?: boolean;
  tokenTime?: number; solTime?: number; staleToken?: boolean; priceTime?: number; duplicateToken?: boolean } = {}) {
  const owner = snapshot.vaults[0]!.address;
  const mint = options.unknownMint ? snapshot.multisig : USDC;
  const raw = '9007199254740993';
  const token: TokenBalance = { account: owner, owner: options.wrongTokenOwner ? USDC : owner, mint, tokenProgram: TOKEN_PROGRAM_ID, amount: { value: raw, source: 'chain', observedAt: options.tokenTime ?? instant, stale: options.staleToken ?? false } };
  const bytes = Buffer.alloc(82); bytes[44] = 6; bytes[45] = 1;
  const info: AccountInfo = { address: mint, owner: options.wrongMintOwner ? owner : TOKEN_PROGRAM_ID, executable: false, lamports: '1', dataB64: bytes.toString('base64'), slot: snapshot.slot };
  const rpc = Object.assign(new SolanaRpc(['https://rpc.example/private?key=credential'], { fetch: async () => { throw new Error('Offline test attempted network'); } }), {
    getSolBalance: async () => ({ value: '0', source: 'chain' as const, observedAt: options.solTime ?? instant, stale: false }),
    getTokenBalances: async () => options.duplicateToken ? [token, token] : [token],
    getAccounts: async () => [info],
  });
  const source = createChainReadSource(rpc, { now: () => instant, market: { id: 'keyless', prices: async () => options.noPrice ? {} : { [mint]: { value: '1.00000001', source: 'pyth', observedAt: instant, sourceAt: options.priceTime ?? instant, stale: options.stale ?? false, endpoint: 'https://rpc.example/private?key=credential' } } } });
  return { source, raw, rpc };
}

function monitoredHistory(index: bigint, rows: Parameters<typeof historyRpc>[1]) {
  const f = historyRpc(index, rows);
  const getProgramAccounts = f.rpc.getProgramAccounts.bind(f.rpc);
  f.rpc.getProgramAccounts = (program, filters, options) => program === '11111111111111111111111111111111'
    ? Promise.resolve([]) : getProgramAccounts(program, filters, options);
  const chain = createChainReadSource(f.rpc, { now: () => instant });
  const source = {
    ...chain, positionsWithEvidence: async () => ({ positions: [], observedAt: instant }),
    balancesWithEvidence: async () => ({ balances: [], observedAt: instant }),
  };
  const reader = { source, now: () => instant, appOrigin: 'https://app.opensquadron.com',
    readAgent: async () => null, activePolicy: () => null };
  return { ...f, source, reader };
}

test('the hosted summary and health share the paired history even with 1000 later executions', async () => {
  const f = monitoredHistory(1001n, retainedRows(1001));
  const state = await f.source.snapshot(f.multisig);
  const [summary, rows] = await Promise.all([squadronSummary(f.reader, state), f.source.proposals(state)]);
  assert.equal(summary.pendingCount, 1);
  const indexes = Array.from({ length: 1001 }, (_, i) => String(1001 - i));
  assert.deepEqual(rows.map(row => row.index), indexes);
  assert.ok(rows.slice(0, -1).every(row => row.status === 'executed'));
  assert.equal(rows.at(-1)?.status, 'approved');

  // Both callers share one scan. Each payload page also pins the same multisig.
  const headers = indexes.map(index => proposalPda(f.multisig, index));
  const transactions = indexes.map(index => transactionPda(f.multisig, index));
  assert.equal(f.reads.length, 34);
  assert.deepEqual(f.reads[0]?.keys, [f.multisig]);
  for (let page = 0; page < 11; page++) {
    assert.deepEqual(f.reads[1 + page]?.keys, headers.slice(page * 100, (page + 1) * 100));
  }
  // 100 keys fit one multisig and 49 complete proposal/transaction pairs.
  for (let page = 0; page < 21; page++) {
    const start = page * 49;
    const pairs = headers.slice(start, start + 49).flatMap((key, i) => [key, transactions[start + i]!]);
    assert.deepEqual(f.reads[1 + 11 + page]?.keys, [f.multisig, ...pairs]);
  }
  assert.deepEqual(f.reads.at(-1)?.keys, [f.multisig]);
  assert.ok(f.reads.every(r => r.options?.minContextSlot === state.slot));
  assert.deepEqual(f.calls, { listings: 0, forbidden: 0 });
});

test('overview reports a verified sparse count, withholds failed reads and recovers on a fresh request', async () => {
  const f = monitoredHistory(1002n, [[1n, 'approved'], [2n, 'active'], [1002n, 'executed']]);
  const original = f.rpc.readVerified.bind(f.rpc);
  const path = '/v1/squadrons/' + f.multisig + '/';
  await withReadHttp(createReadRouter(f.source, () => instant), async get => {
    const overview = await get(path + 'overview');
    assert.equal(overview.status, 200);
    assert.equal(SquadronOverviewSchema.parse(overview.body).pendingCount, 1);
    for (const failure of ['mismatch', 'timeout', 'wrong number']) {
      let reads = 0;
      f.rpc.readVerified = async (keys, options) => {
        const result = await original(keys, options);
        if (++reads === 3) {
          if (failure === 'timeout') throw new Error('server-only failure detail');
          if (failure === 'mismatch') result.read.match = false;
          if (failure === 'wrong number') result.accounts.pop();
        }
        return result;
      };
      const unavailable = await get(path + (failure === 'wrong number' ? 'health' : 'overview'));
      assert.equal(unavailable.status, 503, failure);
      assert.doesNotMatch(JSON.stringify(unavailable.body), /server-only|pendingCount|rpc\.example/);
    }
    f.rpc.readVerified = original;
    assert.equal(SquadronOverviewSchema.parse((await get(path + 'overview')).body).pendingCount, 1);
  });
  assert.deepEqual(f.calls, { listings: 0, forbidden: 0 });
});

test('an unscannable or changed multisig stays unavailable for summaries and health', async () => {
  const f = monitoredHistory(10001n, []);
  const state = await f.source.snapshot(f.multisig);
  await assert.rejects(squadronSummary(f.reader, state), /index scan bound/);
  await assert.rejects(f.source.health(state), /index scan bound/);
  assert.equal(f.reads.length, 1);
  await assert.rejects(f.source.proposals({ ...state, transactionIndex: '10000' }), /transaction index changed/);
  assert.deepEqual(f.calls, { listings: 0, forbidden: 0 });
});

test('chain balances preserve integer precision, read mint decimals, and redact provider credentials', async () => {
  const { source, raw } = setup();
  const rows = await source.balances(snapshot);
  assert.equal(rows[0]?.amount, raw);
  assert.equal(rows[0]?.asset.decimals, 6);
  assert.equal(rows[0]?.asset.symbol, 'USDC');
  assert.equal(rows[0]?.price?.endpoint, 'https://rpc.example');
  const { overview } = projectTreasury(snapshot, rows, [], 0, instant);
  assert.equal(overview.navUsd, '9007199344.81298554740993');
});

test('mint and token owners, stale readings and missing prices fail the chain valuation', async () => {
  for (const options of [{ wrongMintOwner: true }, { wrongTokenOwner: true }, { stale: true }, { noPrice: true }]) {
    await assert.rejects(setup(options).source.balances(snapshot));
  }
});

test('a priced unknown mint keeps its mint identity and cannot claim a stablecoin symbol', async () => {
  const rows = await setup({ unknownMint: true }).source.balances(snapshot);
  assert.equal(rows[0]?.asset.symbol, undefined);
  rows[0]!.asset.symbol = 'USDC';
  const { overview } = projectTreasury(snapshot, rows, [], 0, instant);
  assert.equal(overview.liquidReservesUsd, '0');
  assert.equal(overview.exposure[0]?.asset, snapshot.multisig);
});

test('the oldest SOL or SPL observation is retained, including a zero balance, with no duplicate token accounts', async () => {
  for (const [tokenTime, solTime] of [[instant, instant - 45], [instant - 60_000, instant]] as const) {
    const { source } = setup({ tokenTime, solTime });
    const read = await source.balancesWithEvidence!(snapshot);
    assert.equal(read.observedAt, Math.min(tokenTime, solTime));
    assert.equal(read.balances.length, 1);
  }
  for (const options of [
    { tokenTime: instant - 60_001 }, { tokenTime: instant + 1 }, { solTime: instant - 60_001 },
    { solTime: instant + 1 }, { staleToken: true }, { priceTime: instant + 1 },
    { priceTime: instant - 60_001 }, { duplicateToken: true },
  ]) await assert.rejects(setup(options).source.balances(snapshot));
});

test('the mark clock covers every contributing vault, omitting unknown and empty market evidence', async () => {
  const rows = PerpPositionSchema.array().parse(JSON.parse(await readFile(new URL('../../../../../packages/contracts/fixtures/core/positions.json', import.meta.url), 'utf8')));
  const owner = snapshot.vaults[0]!;
  const both = { ...snapshot, vaults: [owner, { ...owner, index: 1, address: USDC }] };
  const { rpc } = setup();
  for (const mode of ['known', 'unknown', 'empty', 'all-empty', 'legacy', 'wrong-owner']) {
    const positions = async (_context: unknown, vault: string) => {
      if (mode === 'all-empty' || (mode === 'empty' && vault === USDC)) return [];
      return [{ ...rows[vault === USDC ? 1 : 0]!, owner: mode === 'wrong-owner' ? USDC : vault }];
    };
    const source = createChainReadSource(rpc, {
      now: () => instant,
      coverage: 'jupiter',
      venue: mode === 'legacy' ? { positions } : {
        positions,
        positionsWithEvidence: async (context, vault) => ({
          positions: await positions(context, vault), observedAt: instant,
          ...(mode === 'unknown' && vault === USDC ? {} : { sourceAt: instant - (vault === USDC ? 99 : 20) }),
        }),
      },
    });
    if (mode === 'wrong-owner') await assert.rejects(source.positions(both), /owner/);
    else {
      const result = await source.positionsWithEvidence!(both);
      assert.equal(result.sourceAt, mode === 'known' ? instant - 99 : mode === 'empty' ? instant - 20 : undefined);
    }
  }
});
