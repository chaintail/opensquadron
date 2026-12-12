import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { PerpPositionSchema, SquadronSnapshotSchema, TOKEN_PROGRAM_ID } from '@opensquadron/contracts';
import type { AccountInfo, TokenBalance } from '@opensquadron/contracts';
import { SolanaRpc } from '@opensquadron/solana';
import { createChainReadSource } from './source.ts';
import { projectTreasury } from './projections.ts';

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
