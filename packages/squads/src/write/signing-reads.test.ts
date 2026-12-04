// Ported from the signing-path review QA-03a (BLOCKER-1, BLOCKER-3, HIGH-2) as desired-behavior regressions.
// Every read goes through the real SolanaRpc against two endpoints served by one local chain.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AddressLookupTableProgram, Keypair, PublicKey, SYSVAR_CLOCK_PUBKEY } from '@solana/web3.js';
import * as squads from '@sqds/multisig';
import { advance, makeSvm, setupMultisig } from '@opensquadron/testkit';
import { SigningReadError, TimeLockNotReleased, createSquadsWriteBuilders } from '@opensquadron/squads';
import { verifyPrepared } from '@opensquadron/txcheck';
import { accountData, plan, shown, submit, transfer, vaultMessage } from './support/chain.ts';
import { SECOND, pairedRpc } from './support/endpoints.ts';
import type { PairOptions } from './support/endpoints.ts';
import { lookupTables } from './wire.ts';

function fixture(timeLock: number, o: PairOptions = {}) {
  const svm = makeSvm();
  const squad = setupMultisig(svm, { timeLock });
  svm.airdrop(squad.vaultPda, 1_000_000_000n);
  const rpc = pairedRpc(svm, o);
  const member = squad.member.publicKey.toBase58(), multisig = squad.multisigPda.toBase58();
  const args = { multisig, creator: member, alsoApprove: true, plan: plan(transfer(squad.vaultPda, Keypair.generate().publicKey)) };
  const [transaction] = squads.getTransactionPda({ multisigPda: squad.multisigPda, index: 1n });
  return { svm, squad, rpc, builders: createSquadsWriteBuilders(rpc), member, multisig, args, transaction,
    execution: { multisig, member, index: '1' } };
}

test('BLOCKER-1: a plan without lookup tables creates, approves and executes through the real two-endpoint client', async () => {
  const f = fixture(0);
  assert.deepEqual(f.args.plan.lookupTables, []);
  const created = await f.builders.createProposal(f.args);
  assert.equal(created.length, 1);
  assert.equal(verifyPrepared(created[0]!, f.member, shown('vault.createAndApprove', f.multisig, 1n, vaultMessage(f.squad.vaultPda, f.args.plan))).ok, true);
  submit(f.svm, created[0]!, [f.squad.member]);
  const executed = await f.builders.execute(f.execution);
  assert.equal(verifyPrepared(executed, f.member, shown('execute', f.multisig, 1n, vaultMessage(f.squad.vaultPda, f.args.plan)),
    { transactionAccount: accountData(f.svm, f.transaction) }).ok, true);
  submit(f.svm, executed, [f.squad.member]);
});

test('BLOCKER-1: no lookup table addresses means no verified read at all', async () => {
  let reads = 0;
  const rpc = { readVerified: async () => { reads++; throw new Error('Verification requires accounts'); } };
  assert.deepEqual(await lookupTables(rpc as never, []), []);
  assert.equal(reads, 0);
});

test('BLOCKER-3: a released time lock executes when the second endpoint is one slot and one second ahead', async () => {
  const f = fixture(60, { secondAhead: { slots: 1, seconds: 1 } });
  for (const tx of await f.builders.createProposal(f.args)) submit(f.svm, tx, [f.squad.member]);
  advance(f.svm, { slots: 300n, secs: 120n });
  const executed = await f.builders.execute(f.execution);
  assert.equal(verifyPrepared(executed, f.member, shown('execute', f.multisig, 1n, vaultMessage(f.squad.vaultPda, f.args.plan)),
    { transactionAccount: accountData(f.svm, f.transaction) }).ok, true);
  submit(f.svm, executed, [f.squad.member]);
});

test('BLOCKER-3: the earlier clock decides, so an endpoint ahead of the release time cannot release the lock', async () => {
  const f = fixture(60, { secondAhead: { slots: 100, seconds: 100 } });
  for (const tx of await f.builders.createProposal(f.args)) submit(f.svm, tx, [f.squad.member]);
  advance(f.svm, { slots: 10n, secs: 30n });
  // The second endpoint is 130 s past approval; the first is 30 s past it. Sixty seconds are required.
  await assert.rejects(f.builders.execute(f.execution), (e: Error) => e instanceof TimeLockNotReleased);
  advance(f.svm, { slots: 10n, secs: 40n });
  assert.equal((await f.builders.execute(f.execution)).purpose, 'proposal.execute');
});

test('BLOCKER-3: clocks outside the written rule are an endpoint disagreement, never a release', async () => {
  const clock = SYSVAR_CLOCK_PUBKEY.toBase58();
  const cases: [string, PairOptions][] = [
    ['seconds gap above 150', { secondAhead: { slots: 1, seconds: 151 } }],
    ['slot gap above 150', { secondAhead: { slots: 0, seconds: 0 }, override: (e, a, raw) => {
      if (e !== SECOND || a !== clock || !raw) return raw;
      const data = Buffer.from(raw.data); data.writeBigUInt64LE(data.readBigUInt64LE(0) + 151n, 0); return { ...raw, data };
    } }],
    ['clock not owned by the Sysvar program', { override: (e, a, raw) => e === SECOND && a === clock && raw
      ? { ...raw, owner: Keypair.generate().publicKey.toBase58() } : raw }],
    ['clock of the wrong length', { override: (e, a, raw) => e === SECOND && a === clock && raw ? { ...raw, data: raw.data.subarray(0, 32) } : raw }],
    ['missing clock', { override: (e, a, raw) => e === SECOND && a === clock ? null : raw }],
  ];
  for (const [name, o] of cases) {
    const f = fixture(60, o);
    for (const tx of await f.builders.createProposal(f.args)) submit(f.svm, tx, [f.squad.member]);
    advance(f.svm, { slots: 300n, secs: 600n });
    await assert.rejects(f.builders.execute(f.execution), (e: Error) => e instanceof SigningReadError, name);
  }
});

test('HIGH-2: signing lookup tables must be active tables owned by the lookup table program', async () => {
  const svm = makeSvm();
  const authority = Keypair.generate();
  svm.airdrop(authority.publicKey, 1_000_000_000n);
  const table = PublicKey.unique(), forged = PublicKey.unique(), closed = PublicKey.unique();
  const data = Buffer.alloc(56 + 32);
  data.writeUInt32LE(1, 0);
  data.writeBigUInt64LE(0xffff_ffff_ffff_ffffn, 4);
  Keypair.generate().publicKey.toBuffer().copy(data, 56);
  const deactivated = Buffer.from(data); deactivated.writeBigUInt64LE(5n, 4);
  svm.setAccount(table, { lamports: 1_000_000n, data, owner: AddressLookupTableProgram.programId, executable: false });
  svm.setAccount(forged, { lamports: 1_000_000n, data, owner: Keypair.generate().publicKey, executable: false });
  svm.setAccount(closed, { lamports: 1_000_000n, data: deactivated, owner: AddressLookupTableProgram.programId, executable: false });
  const rpc = pairedRpc(svm);
  assert.equal((await lookupTables(rpc, [table.toBase58()]))[0]!.key.toBase58(), table.toBase58());
  await assert.rejects(lookupTables(rpc, [forged.toBase58()]), /owner/);
  await assert.rejects(lookupTables(rpc, [closed.toBase58()]), /deactivated/);
  await assert.rejects(lookupTables(rpc, [PublicKey.unique().toBase58()]), /does not exist/);
  await assert.rejects(lookupTables(rpc, [table.toBase58(), table.toBase58()]), /Duplicate/);
});
