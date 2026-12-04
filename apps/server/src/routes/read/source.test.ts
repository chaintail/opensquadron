import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { SquadronSnapshotSchema, TOKEN_PROGRAM_ID } from '@opensquadron/contracts';
import type { AccountInfo, TokenBalance } from '@opensquadron/contracts';
import { SolanaRpc } from '@opensquadron/solana';
import { createChainReadSource } from './source.ts';
import { projectTreasury } from './projections.ts';

const snapshot = SquadronSnapshotSchema.parse(JSON.parse(await readFile(new URL('../../../../../packages/contracts/fixtures/core/snapshot.json', import.meta.url), 'utf8')));
snapshot.vaults = snapshot.vaults.slice(0, 1);
const instant = 1_796_385_600_000;
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

function setup(options: { stale?: boolean; wrongMintOwner?: boolean; wrongTokenOwner?: boolean; noPrice?: boolean; unknownMint?: boolean } = {}) {
  const owner = snapshot.vaults[0]!.address;
  const mint = options.unknownMint ? snapshot.multisig : USDC;
  const raw = '9007199254740993';
  const token: TokenBalance = { account: owner, owner: options.wrongTokenOwner ? USDC : owner, mint, tokenProgram: TOKEN_PROGRAM_ID, amount: { value: raw, source: 'chain', observedAt: instant, stale: false } };
  const bytes = Buffer.alloc(82); bytes[44] = 6; bytes[45] = 1;
  const info: AccountInfo = { address: mint, owner: options.wrongMintOwner ? owner : TOKEN_PROGRAM_ID, executable: false, lamports: '1', dataB64: bytes.toString('base64'), slot: snapshot.slot };
  const rpc = Object.assign(new SolanaRpc(['https://rpc.example/private?key=credential'], { fetch: async () => { throw new Error('Offline test attempted network'); } }), {
    getSolBalance: async () => ({ value: '0', source: 'chain' as const, observedAt: instant, stale: false }),
    getTokenBalances: async () => [token],
    getAccounts: async () => [info],
  });
  const source = createChainReadSource(rpc, { now: () => instant, market: { id: 'keyless', prices: async () => options.noPrice ? {} : { [mint]: { value: '1.00000001', source: 'pyth', observedAt: instant, stale: options.stale ?? false, endpoint: 'https://rpc.example/private?key=credential' } } } });
  return { source, raw };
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
