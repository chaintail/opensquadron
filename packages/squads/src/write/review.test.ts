import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { AddressLookupTableProgram, Keypair, PublicKey, SystemProgram, TransactionInstruction, VersionedTransaction } from '@solana/web3.js';
import * as squads from '@sqds/multisig';
import { advance, createVaultTransaction, makeSvm, propose, setupMultisig, requireSuccess, sendV0 } from '@opensquadron/testkit';
import { createSquadsWriteBuilders } from '@opensquadron/squads';
import { verifyPrepared } from '@opensquadron/txcheck';
import { accountData, bufferAddress, ix, localRpc, lookupTable, plan, shown, submit, transfer, vaultMessage } from './support/chain.ts';

function fixture(timeLock = 0) {
  const svm = makeSvm();
  const squad = setupMultisig(svm, { timeLock });
  svm.airdrop(squad.vaultPda, 1_000_000_000n);
  const rpc = localRpc(svm);
  const builders = createSquadsWriteBuilders(rpc);
  const member = squad.member.publicKey.toBase58();
  const multisig = squad.multisigPda.toBase58();
  const args = { multisig, creator: member, alsoApprove: true, plan: plan(transfer(squad.vaultPda, Keypair.generate().publicKey)) };
  const [transaction] = squads.getTransactionPda({ multisigPda: squad.multisigPda, index: 1n });
  return { svm, squad, rpc, builders, member, multisig, args, transaction, execution: { multisig, member, index: '1' } };
}

// Ported from the independent signing review F-W-1 through F-W-7; assertions
// now require the safe behavior rather than demonstrating the vulnerability.
test('F-W-1: create refuses an inner transfer from the executing member', async () => {
  const f = fixture();
  const attacker = Keypair.generate().publicKey;
  const inner = plan(transfer(f.squad.vaultPda, attacker, 1n), transfer(f.squad.member.publicKey, attacker, 1_000_000_000n));
  await assert.rejects(f.builders.createProposal({ ...f.args, plan: inner }), /Inner signer/);
  assert.equal(f.rpc.simulations, 0);
});

test('F-W-1 execute: legacy stored wallet signer is refused before simulation', async () => {
  const f = fixture();
  createVaultTransaction(f.svm, f.squad, [transfer(f.squad.member.publicKey, Keypair.generate().publicKey)]);
  requireSuccess(propose(f.svm, f.squad));
  submit(f.svm, await f.builders.vote({ ...f.execution, vote: 'approve' }), [f.squad.member]);
  const before = f.rpc.simulations;
  await assert.rejects(f.builders.execute(f.execution), /Remaining accounts.*signer/);
  assert.equal(f.rpc.simulations, before);
});

test('F-W-1 execute: a nonsigner member account is refused before outer promotion', async () => {
  const f = fixture();
  const inner = plan(transfer(f.squad.vaultPda, f.squad.member.publicKey));
  for (const tx of await f.builders.createProposal({ ...f.args, plan: inner })) submit(f.svm, tx, [f.squad.member]);
  const before = f.rpc.simulations;
  await assert.rejects(f.builders.execute(f.execution), /Remaining accounts.*signer/);
  assert.equal(f.rpc.simulations, before);
});

test('F-W-2: stale ephemeral signer for another index is refused', async () => {
  const f = fixture();
  const [wrongTx] = squads.getTransactionPda({ multisigPda: f.squad.multisigPda, index: 2n });
  const [stale] = squads.getEphemeralSignerPda({ transactionPda: wrongTx, ephemeralSignerIndex: 0 });
  const inner = plan(transfer(f.squad.vaultPda, stale, 10_000_000n), transfer(stale, Keypair.generate().publicKey, 1n));
  inner.ephemeralSigners = 1;
  await assert.rejects(f.builders.createProposal({ ...f.args, plan: inner }), /Inner signer/);
  assert.equal(f.rpc.simulations, 0);
});

test('F-W-3: execute refuses a prelude that spends the member wallet', async () => {
  const f = fixture();
  for (const tx of await f.builders.createProposal(f.args)) submit(f.svm, tx, [f.squad.member]);
  const before = f.rpc.simulations;
  await assert.rejects(f.builders.execute({ ...f.execution, prelude: {
    instructions: [ix(transfer(f.squad.member.publicKey, Keypair.generate().publicKey, 2_000_000_000n))], lookupTables: [], computeUnitLimit: 0,
  } }), /prelude/i);
  assert.equal(f.rpc.simulations, before);
});

test('F-W-3: unregistered permissionless programs and readonly member references are refused', async () => {
  const f = fixture();
  for (const tx of await f.builders.createProposal(f.args)) submit(f.svm, tx, [f.squad.member]);
  const before = f.rpc.simulations;
  for (const keys of [[], [{ pubkey: f.squad.member.publicKey, isSigner: false, isWritable: false }],
    [{ pubkey: Keypair.generate().publicKey, isSigner: true, isWritable: false }]]) {
    await assert.rejects(f.builders.execute({ ...f.execution, prelude: { instructions: [ix(new TransactionInstruction({
      programId: new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr'), keys, data: Buffer.from('test'),
    }))], lookupTables: [], computeUnitLimit: 0 } }), /prelude/i);
  }
  assert.equal(f.rpc.simulations, before);
});

test('F-W-4: table containing System stays inside the stored message; every output passes txcheck', async () => {
  const f = fixture();
  const recipients = Array.from({ length: 22 }, () => Keypair.generate().publicKey);
  const [table] = AddressLookupTableProgram.createLookupTable({ authority: f.squad.member.publicKey,
    payer: f.squad.member.publicKey, recentSlot: Number(f.svm.inner.getSlotHashes()[0]!.slot) });
  const tableAddress = table.keys[0]!.pubkey;
  requireSuccess(sendV0(f.svm, f.squad.member, [f.squad.member], [table]));
  requireSuccess(sendV0(f.svm, f.squad.member, [f.squad.member], [AddressLookupTableProgram.extendLookupTable({
    lookupTable: tableAddress, authority: f.squad.member.publicKey, payer: f.squad.member.publicKey,
    addresses: [SystemProgram.programId, ...recipients] })]));
  advance(f.svm);
  const inner = plan(...recipients.map(r => transfer(f.squad.vaultPda, r)));
  inner.lookupTables = [tableAddress.toBase58()];
  const payload = vaultMessage(f.squad.vaultPda, inner, [lookupTable(f.svm, tableAddress)]);
  const txs = await f.builders.createProposal({ ...f.args, plan: inner });
  assert.equal(txs.length, 1);
  for (const tx of txs) {
    assert.equal(VersionedTransaction.deserialize(Buffer.from(tx.txB64, 'base64')).message.addressTableLookups.length, 0);
    assert.equal(verifyPrepared(tx, f.member, shown('vault.createAndApprove', f.multisig, 1n, payload)).ok, true);
    submit(f.svm, tx, [f.squad.member]);
  }
  const execution = await f.builders.execute(f.execution);
  assert.equal(verifyPrepared(execution, f.member, shown('execute', f.multisig, 1n, payload),
    { transactionAccount: accountData(f.svm, f.transaction) }).ok, true);
  submit(f.svm, execution, [f.squad.member]);
  for (const recipient of recipients) assert.equal(f.svm.getAccount(recipient)?.lamports, 1_000_000n);
});

test('F-W-5: a separate rent payer is refused before simulation', async () => {
  const f = fixture();
  const payer = Keypair.generate();
  f.svm.airdrop(payer.publicKey, 1_000_000_000n);
  await assert.rejects(f.builders.createProposal({ ...f.args, rentPayer: payer.publicKey.toBase58() }), /Rent payer/);
  assert.equal(f.rpc.simulations, 0);
});

test('F-W-6: time lock gives a typed countdown and refuses before simulation', async () => {
  const f = fixture(3600);
  for (const tx of await f.builders.createProposal(f.args)) submit(f.svm, tx, [f.squad.member]);
  const [proposal] = squads.getProposalPda({ multisigPda: f.squad.multisigPda, transactionIndex: 1n });
  const status = squads.accounts.Proposal.deserialize(f.svm.getAccount(proposal)!.data)[0].status;
  assert.equal(status.__kind, 'Approved');
  const expected = BigInt(('timestamp' in status ? status.timestamp : 0).toString()) + 3600n;
  const before = f.rpc.simulations;
  await assert.rejects(f.builders.execute(f.execution), (e: Error) => {
    assert.equal(e.name, 'TimeLockNotReleased');
    assert.equal(Reflect.get(e, 'releaseTime'), expected.toString());
    return true;
  });
  assert.equal(f.rpc.simulations, before);
  advance(f.svm, { secs: 3600n });
  const tx = await f.builders.execute(f.execution);
  assert.equal(verifyPrepared(tx, f.member, shown('execute', f.multisig, 1n, vaultMessage(f.squad.vaultPda, f.args.plan)),
    { transactionAccount: accountData(f.svm, f.transaction) }).ok, true);
  submit(f.svm, tx, [f.squad.member]);
});

test('F-W-6 status: execute of an Active proposal is refused before simulation', async () => {
  const f = fixture();
  for (const tx of await f.builders.createProposal({ ...f.args, alsoApprove: false })) submit(f.svm, tx, [f.squad.member]);
  const before = f.rpc.simulations;
  await assert.rejects(f.builders.execute(f.execution), /Approved/);
  assert.equal(f.rpc.simulations, before);
});

test('F-W-7: a rebuild callback never replaces the reviewed plan on the first attempt', async () => {
  const f = fixture();
  const reviewed = Keypair.generate().publicKey;
  let calls = 0;
  const builders = createSquadsWriteBuilders(f.rpc, async env => {
    calls++;
    return plan(transfer(new PublicKey(env.vault), Keypair.generate().publicKey, 900_000_000n));
  });
  const reviewedPlan = plan(transfer(f.squad.vaultPda, reviewed, 1n));
  const [tx] = await builders.createProposal({ ...f.args, plan: reviewedPlan });
  assert.equal(calls, 0);
  assert.equal(verifyPrepared(tx!, f.member, shown('vault.createAndApprove', f.multisig, 1n, vaultMessage(f.squad.vaultPda, reviewedPlan))).ok, true);
  submit(f.svm, tx!, [f.squad.member]);
  const [address] = squads.getTransactionPda({ multisigPda: f.squad.multisigPda, index: 1n });
  const stored = squads.accounts.VaultTransaction.deserialize(f.svm.getAccount(address)!.data)[0];
  assert.ok(stored.message.accountKeys.some(k => k.equals(reviewed)));
});

test('F-W-7 collision: changed content returns PlanChanged with the new plan and no prepared approval', async () => {
  const f = fixture();
  const next = plan(transfer(f.squad.vaultPda, Keypair.generate().publicKey, 900_000_000n));
  const builders = createSquadsWriteBuilders(f.rpc, async () => next);
  f.rpc.beforeSimulation = () => {
    f.rpc.beforeSimulation = undefined;
    createVaultTransaction(f.svm, f.squad, [transfer(f.squad.vaultPda, Keypair.generate().publicKey)]);
  };
  await assert.rejects(builders.createProposal(f.args), (e: Error) => {
    assert.equal(e.name, 'PlanChanged');
    assert.deepEqual(Reflect.get(e, 'plan'), next);
    return true;
  });
  assert.equal(f.rpc.simulations, 1);
});

test('LOW-10: vote binds a supplied hash to the verified stored account bytes', async () => {
  const f = fixture();
  for (const tx of await f.builders.createProposal({ ...f.args, alsoApprove: false })) submit(f.svm, tx, [f.squad.member]);
  const [address] = squads.getTransactionPda({ multisigPda: f.squad.multisigPda, index: 1n });
  const hash = createHash('sha256').update(f.svm.getAccount(address)!.data).digest('hex');
  const before = f.rpc.simulations;
  for (const vote of ['approve', 'reject', 'cancel'] as const) {
    const args = { ...f.execution, vote, expectedTransactionHash: '00'.repeat(32) };
    await assert.rejects(f.builders.vote(args), /Reviewed transaction hash mismatch/);
  }
  assert.equal(f.rpc.simulations, before);
  const args = { ...f.execution, vote: 'approve' as const, expectedTransactionHash: hash };
  const tx = await f.builders.vote(args);
  assert.equal(verifyPrepared(tx, f.member, shown('approve', f.multisig, 1n, vaultMessage(f.squad.vaultPda, f.args.plan)),
    { transactionAccount: accountData(f.svm, address) }).ok, true);
  submit(f.svm, tx, [f.squad.member]);
});

test('F-W-4 buffer: lookup tables remain inner-only when compact create still exceeds the packet', async () => {
  const f = fixture();
  const recipients = Array.from({ length: 22 }, () => Keypair.generate().publicKey);
  const [table] = AddressLookupTableProgram.createLookupTable({ authority: f.squad.member.publicKey,
    payer: f.squad.member.publicKey, recentSlot: Number(f.svm.inner.getSlotHashes()[0]!.slot) });
  const tableAddress = table.keys[0]!.pubkey;
  requireSuccess(sendV0(f.svm, f.squad.member, [f.squad.member], [table]));
  requireSuccess(sendV0(f.svm, f.squad.member, [f.squad.member], [AddressLookupTableProgram.extendLookupTable({
    lookupTable: tableAddress, authority: f.squad.member.publicKey, payer: f.squad.member.publicKey,
    addresses: [SystemProgram.programId, ...recipients] })]));
  advance(f.svm);
  const memo = new TransactionInstruction({ programId: new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr'),
    keys: [], data: Buffer.from('a'.repeat(1600)) });
  const inner = plan(memo, ...recipients.map(r => transfer(f.squad.vaultPda, r)));
  inner.lookupTables = [tableAddress.toBase58()];
  const payload = vaultMessage(f.squad.vaultPda, inner, [lookupTable(f.svm, tableAddress)]);
  const buffer = bufferAddress(f.squad.multisigPda, f.squad.member.publicKey);
  const txs = await f.builders.createProposal({ ...f.args, plan: inner });
  assert.ok(txs.length > 1);
  for (const [i, tx] of txs.entries()) {
    assert.equal(VersionedTransaction.deserialize(Buffer.from(tx.txB64, 'base64')).message.addressTableLookups.length, 0);
    // the buffer writes come first, then the create from the complete buffer
    const checked = i < txs.length - 1
      ? verifyPrepared(tx, f.member, shown('buffer.write', f.multisig, 1n, payload), { vaultMessage: payload })
      : verifyPrepared(tx, f.member, shown('vault.createAndApprove', f.multisig, 1n, payload), { transactionBuffer: accountData(f.svm, buffer) });
    assert.equal(checked.ok, true);
    submit(f.svm, tx, [f.squad.member]);
  }
  const [transaction] = squads.getTransactionPda({ multisigPda: f.squad.multisigPda, index: 1n });
  const stored = squads.accounts.VaultTransaction.deserialize(f.svm.getAccount(transaction)!.data)[0];
  assert.equal(stored.message.addressTableLookups.length, 1);
  const execute = await f.builders.execute(f.execution);
  assert.equal(verifyPrepared(execute, f.member, shown('execute', f.multisig, 1n, payload), { transactionAccount: accountData(f.svm, transaction) }).ok, true);
  submit(f.svm, execute, [f.squad.member]);
  for (const recipient of recipients) assert.equal(f.svm.getAccount(recipient)?.lamports, 1_000_000n);
});
