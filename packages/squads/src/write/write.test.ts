import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  AddressLookupTableProgram, ComputeBudgetProgram,
  Keypair, PublicKey, TransactionInstruction, TransactionMessage, VersionedTransaction,
} from '@solana/web3.js';
import * as squads from '@sqds/multisig';
import type { CreateProposalArgs } from '@opensquadron/contracts';
import { PreparedTxSchema } from '@opensquadron/contracts';
import { verifyPrepared } from '@opensquadron/txcheck';
import { advance, makeSvm, setupMultisig, createVaultTransaction, requireSuccess, sendV0 } from '@opensquadron/testkit';
import { createSquadsWriteBuilders } from '@opensquadron/squads';
import { accountData, bufferAddress, ix, localRpc, lookupTable, plan, shown, submit, transfer, vaultMessage } from './support/chain.ts';
import { compile, wireSize } from './wire.ts';

function fixture(timeLock = 0) {
  const svm = makeSvm();
  const squad = setupMultisig(svm, { timeLock });
  svm.airdrop(squad.vaultPda, 1_000_000_000n);
  const rpc = localRpc(svm);
  const builders = createSquadsWriteBuilders(rpc);
  const recipient = Keypair.generate().publicKey;
  const args: CreateProposalArgs = { multisig: squad.multisigPda.toBase58(), creator: squad.member.publicKey.toBase58(),
    alsoApprove: false, plan: plan(transfer(squad.vaultPda, recipient)) };
  const proposal = (index = '1') => {
    const [pda] = squads.getProposalPda({ multisigPda: squad.multisigPda, transactionIndex: BigInt(index) });
    return squads.accounts.Proposal.deserialize(svm.getAccount(pda)!.data)[0];
  };
  return { svm, squad, rpc, builders, recipient, args, proposal,
    vote: { multisig: args.multisig, index: '1', member: args.creator, vote: 'approve' as const },
    execution: { multisig: args.multisig, index: '1', member: args.creator } };
}

test('testkit lifecycle: inline create, approve, measured execute, exact balances', async () => {
  const f = fixture();
  const [create] = await f.builders.createProposal(f.args);
  assert.ok(create); PreparedTxSchema.parse(create);
  assert.equal(create.sequence, undefined);
  assert.deepEqual(create.squadsInstructions, ['vault_transaction_create', 'proposal_create']);
  submit(f.svm, create, [f.squad.member]);
  assert.equal(f.proposal().status.__kind, 'Active');
  submit(f.svm, await f.builders.vote(f.vote), [f.squad.member]);
  assert.equal(f.proposal().status.__kind, 'Approved');
  const execution = await f.builders.execute({ ...f.execution, prelude: { instructions: [],
    lookupTables: [], computeUnitLimit: 100_000, heapBytes: 65_536 } });
  PreparedTxSchema.parse(execution);
  assert.equal(execution.heapBytes, 65_536);
  assert.equal(execution.computeUnitLimit, 300_000);
  assert.deepEqual(execution.preludePrograms, []);
  const wire = TransactionMessage.decompile(VersionedTransaction.deserialize(Buffer.from(execution.txB64, 'base64')).message);
  assert.equal(wire.instructions[3]!.programId.toBase58(), squads.PROGRAM_ADDRESS);
  submit(f.svm, execution, [f.squad.member]);
  assert.equal(f.proposal().status.__kind, 'Executed');
  assert.equal(f.svm.getAccount(f.recipient)?.lamports, 1_000_000n);
  assert.equal(f.svm.getAccount(f.squad.vaultPda)?.lamports, 999_000_000n);
  assert.ok(create.computeUnitLimit < 1_400_000);
});

test('forced real index collision re-derives both PDAs and retries simulation', async () => {
  const f = fixture();
  f.rpc.beforeSimulation = () => {
    f.rpc.beforeSimulation = undefined;
    createVaultTransaction(f.svm, f.squad, [transfer(f.squad.vaultPda, Keypair.generate().publicKey)]);
  };
  const [created] = await f.builders.createProposal(f.args);
  assert.ok(created);
  assert.equal(created.transactionIndex, '2');
  assert.equal(f.rpc.simulations, 2);
  submit(f.svm, created, [f.squad.member]);
  const [transaction] = squads.getTransactionPda({ multisigPda: f.squad.multisigPda, index: 2n });
  assert.ok(f.svm.getAccount(transaction));
  assert.equal(f.proposal('2').transactionIndex.toString(), '2');
  submit(f.svm, await f.builders.vote({ ...f.vote, index: '2', andExecute: true }), [f.squad.member]);
  assert.equal(f.proposal('2').status.__kind, 'Executed');
});

test('time lock refuses combined vote before simulation; later separate execute honors countdown', async () => {
  const f = fixture(60);
  for (const tx of await f.builders.createProposal(f.args)) submit(f.svm, tx, [f.squad.member]);
  const before = f.rpc.simulations;
  await assert.rejects(f.builders.vote({ ...f.vote, andExecute: true }), /time lock 0/);
  assert.equal(f.rpc.simulations, before);
  submit(f.svm, await f.builders.vote(f.vote), [f.squad.member]);
  await assert.rejects(f.builders.execute(f.execution), /Time lock not released/);
  assert.equal(f.proposal().status.__kind, 'Approved');
  advance(f.svm, { secs: 60n });
  submit(f.svm, await f.builders.execute(f.execution), [f.squad.member]);
  assert.equal(f.proposal().status.__kind, 'Executed');
});

test('zero time lock combined approval executes atomically; reject cannot combine', async () => {
  const f = fixture();
  for (const tx of await f.builders.createProposal(f.args)) submit(f.svm, tx, [f.squad.member]);
  await assert.rejects(f.builders.vote({ ...f.vote, vote: 'reject', andExecute: true }), /approve vote/);
  const tx = await f.builders.vote({ ...f.vote, andExecute: true });
  assert.deepEqual(tx.squadsInstructions, ['proposal_approve', 'vault_transaction_execute']);
  submit(f.svm, tx, [f.squad.member]);
  assert.equal(f.proposal().status.__kind, 'Executed');
});

test('reject and cancel-v2 votes persist real statuses', async () => {
  for (const vote of ['reject', 'cancel'] as const) {
    const f = fixture();
    for (const tx of await f.builders.createProposal({ ...f.args, alsoApprove: vote === 'cancel' })) submit(f.svm, tx, [f.squad.member]);
    const tx = await f.builders.vote({ ...f.vote, vote });
    submit(f.svm, tx, [f.squad.member]);
    assert.equal(f.proposal().status.__kind, vote === 'reject' ? 'Rejected' : 'Cancelled');
  }
});

test('large instruction data uses a hashed, ordered buffer and closes it on finalization', async () => {
  const f = fixture();
  const memo = new TransactionInstruction({ programId: new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr'),
    keys: [], data: Buffer.from('a'.repeat(3600)) });
  const memoPlan = plan(memo);
  const payload = vaultMessage(f.squad.vaultPda, memoPlan);
  const txs = await f.builders.createProposal({ ...f.args, alsoApprove: true, plan: memoPlan });
  assert.ok(txs.length > 2);
  assert.equal(new Set(txs.map(tx => tx.txB64)).size, txs.length, 'equal chunks have distinct signing messages');
  assert.equal(txs[0]!.purpose, 'buffer.step');
  const first = TransactionMessage.decompile(VersionedTransaction.deserialize(Buffer.from(txs[0]!.txB64, 'base64')).message);
  const buffer = first.instructions[2]!.keys[1]!.pubkey;
  for (const [i, tx] of txs.entries()) {
    assert.deepEqual(tx.sequence, { step: i + 1, of: txs.length });
    // the buffer writes come first, then the create from the complete buffer
    const checked = i < txs.length - 1
      ? verifyPrepared(tx, f.args.creator, shown('buffer.write', f.args.multisig, 1n, payload), { vaultMessage: payload })
      : verifyPrepared(tx, f.args.creator, shown('vault.createAndApprove', f.args.multisig, 1n, payload),
        { transactionBuffer: accountData(f.svm, bufferAddress(f.squad.multisigPda, f.squad.member.publicKey)) });
    assert.equal(checked.ok, true, checked.ok ? '' : checked.refusal.code);
    PreparedTxSchema.parse(tx); submit(f.svm, tx, [f.squad.member]);
  }
  assert.equal(f.svm.getAccount(buffer), null);
  assert.equal(f.proposal().status.__kind, 'Approved');
  const [transaction] = squads.getTransactionPda({ multisigPda: f.squad.multisigPda, index: 1n });
  const stored = squads.accounts.VaultTransaction.deserialize(f.svm.getAccount(transaction)!.data)[0];
  assert.equal(stored.message.instructions[0]!.data.length, 3600);
  submit(f.svm, await f.builders.execute(f.execution), [f.squad.member]);
  assert.equal(f.proposal().status.__kind, 'Executed');
});

test('lookup table is selected when inline does not fit, then used by real execute', async () => {
  const f = fixture();
  const recipients = Array.from({ length: 22 }, () => Keypair.generate().publicKey);
  const [table] = AddressLookupTableProgram.createLookupTable({ authority: f.squad.member.publicKey,
    payer: f.squad.member.publicKey, recentSlot: Number(f.svm.inner.getSlotHashes()[0]!.slot) });
  const tableAddress = table.keys[0]!.pubkey;
  requireSuccess(sendV0(f.svm, f.squad.member, [f.squad.member], [table]));
  requireSuccess(sendV0(f.svm, f.squad.member, [f.squad.member], [AddressLookupTableProgram.extendLookupTable({
    lookupTable: tableAddress, authority: f.squad.member.publicKey, payer: f.squad.member.publicKey, addresses: recipients })]));
  advance(f.svm);
  const inner = plan(...recipients.map(r => transfer(f.squad.vaultPda, r)));
  inner.lookupTables = [tableAddress.toBase58()];
  const txs = await f.builders.createProposal({ ...f.args, alsoApprove: true, plan: inner });
  assert.equal(txs.length, 1);
  const payload = vaultMessage(f.squad.vaultPda, inner, [lookupTable(f.svm, tableAddress)]);
  const checked = verifyPrepared(txs[0]!, f.args.creator, shown('vault.createAndApprove', f.args.multisig, 1n, payload));
  assert.ok(checked.ok, checked.ok ? '' : JSON.stringify(checked.refusal));
  submit(f.svm, txs[0]!, [f.squad.member]);
  const [pda] = squads.getTransactionPda({ multisigPda: f.squad.multisigPda, index: 1n });
  const stored = squads.accounts.VaultTransaction.deserialize(f.svm.getAccount(pda)!.data)[0];
  assert.equal(stored.message.addressTableLookups.length, 1);
  const execution = await f.builders.execute(f.execution);
  const executed = verifyPrepared(execution, f.args.creator, shown('execute', f.args.multisig, 1n, payload),
    { transactionAccount: accountData(f.svm, pda) });
  assert.ok(executed.ok, executed.ok ? '' : JSON.stringify(executed.refusal));
  submit(f.svm, execution, [f.squad.member]);
  for (const r of recipients) assert.equal(f.svm.getAccount(r)?.lamports, 1_000_000n);
});

test('ephemeral signer is required only through Squads CPI, never as an outer signer', async () => {
  const f = fixture();
  const [transactionPda] = squads.getTransactionPda({ multisigPda: f.squad.multisigPda, index: 1n });
  const [ephemeral] = squads.getEphemeralSignerPda({ transactionPda, ephemeralSignerIndex: 0 });
  // Allocate a zero-data account with an exact u64 rent amount and the ephemeral PDA signer.
  const data = Buffer.alloc(52); data.writeUInt32LE(0); data.writeBigUInt64LE(1_000_000n, 4);
  PublicKey.default.toBuffer().copy(data, 20);
  const createAccount = new TransactionInstruction({ programId: PublicKey.default, data, keys: [
    { pubkey: f.squad.vaultPda, isSigner: true, isWritable: true }, { pubkey: ephemeral, isSigner: true, isWritable: true },
  ] });
  const inner = plan(createAccount); inner.ephemeralSigners = 1;
  for (const tx of await f.builders.createProposal({ ...f.args, plan: inner, alsoApprove: true })) submit(f.svm, tx, [f.squad.member]);
  const execution = await f.builders.execute(f.execution);
  assert.deepEqual(execution.requiredSigners, [f.args.creator]);
  submit(f.svm, execution, [f.squad.member]);
  assert.equal(f.svm.getAccount(ephemeral)?.lamports, 1_000_000n);
});

test('signing reads stop on mismatch, reused endpoint, missing account, or wrong owner', async () => {
  for (const mode of ['mismatch', 'sameEndpoint', 'missing', 'wrongOwner', 'wrongType'] as const) {
    const f = fixture(); const read = f.rpc.readVerified.bind(f.rpc);
    f.rpc.readVerified = async addresses => {
      const result = await read(addresses);
      if (mode === 'mismatch') result.read.match = false;
      if (mode === 'sameEndpoint') result.read.endpoints[1] = result.read.endpoints[0];
      if (mode === 'missing') result.accounts = result.accounts.map(() => null);
      if (mode === 'wrongOwner') result.accounts = result.accounts.map(a => a ? { ...a, owner: PublicKey.default.toBase58() } : a);
      if (mode === 'wrongType') result.accounts = result.accounts.map(a => {
        if (!a) return a;
        const bytes = Buffer.from(a.dataB64, 'base64'); bytes.fill(0, 0, 8);
        return { ...a, dataB64: bytes.toString('base64') };
      });
      return result;
    };
    await assert.rejects(f.builders.createProposal(f.args), /Signing read mismatch|incorrect owner|discriminator/);
    assert.equal(f.rpc.simulations, 0);
  }
});

test('non-collision simulation failures are returned without retries', async () => {
  const f = fixture(); f.rpc.simulate = async () => ({ err: 'InsufficientFunds', logs: [], slot: 1, unitsConsumed: 100 });
  await assert.rejects(f.builders.createProposal(f.args), /InsufficientFunds/);
});

test('collision with an ephemeral plan re-invokes its adapter using newly derived addresses', async () => {
  const f = fixture();
  const indices: string[] = [];
  const builders = createSquadsWriteBuilders(f.rpc, async env => {
    indices.push(env.transactionIndex);
    const ephemeral = new PublicKey(env.ephemeralSigners[0]!);
    const inner = plan(transfer(new PublicKey(env.vault), ephemeral, 2_000_000n), transfer(ephemeral, f.recipient));
    inner.ephemeralSigners = 1;
    return inner;
  });
  f.rpc.beforeSimulation = () => {
    f.rpc.beforeSimulation = undefined;
    createVaultTransaction(f.svm, f.squad, [transfer(f.squad.vaultPda, Keypair.generate().publicKey)]);
  };
  const [initialTx] = squads.getTransactionPda({ multisigPda: f.squad.multisigPda, index: 1n });
  const [initialSigner] = squads.getEphemeralSignerPda({ transactionPda: initialTx, ephemeralSignerIndex: 0 });
  const inner = { ...plan(transfer(f.squad.vaultPda, initialSigner, 2_000_000n), transfer(initialSigner, f.recipient)), ephemeralSigners: 1 };
  const txs = await builders.createProposal({ ...f.args, alsoApprove: true, plan: inner });
  assert.deepEqual(indices, ['2']);
  for (const tx of txs) submit(f.svm, tx, [f.squad.member]);
  submit(f.svm, await builders.execute({ ...f.execution, index: '2' }), [f.squad.member]);
  const [transactionPda] = squads.getTransactionPda({ multisigPda: f.squad.multisigPda, index: 2n });
  const [ephemeral] = squads.getEphemeralSignerPda({ transactionPda, ephemeralSignerIndex: 0 });
  assert.equal(f.svm.getAccount(ephemeral)?.lamports, 1_000_000n);
  assert.equal(f.svm.getAccount(f.recipient)?.lamports, 1_000_000n);
});

test('ephemeral collision without an adapter stops; repeated collisions stop after three attempts', async () => {
  const f = fixture();
  f.rpc.beforeSimulation = () => {
    createVaultTransaction(f.svm, f.squad, [transfer(f.squad.vaultPda, Keypair.generate().publicKey)]);
  };
  await assert.rejects(f.builders.createProposal({ ...f.args, plan: { ...f.args.plan, ephemeralSigners: 1 } }), /fresh BuildEnv/);
  const before = f.rpc.simulations;
  await assert.rejects(f.builders.createProposal(f.args), /retry limit/);
  assert.equal(f.rpc.simulations - before, 3);
});

test('a signing mismatch is never swallowed when a creator advances the index', async () => {
  const f = fixture(); const read = f.rpc.readVerified.bind(f.rpc);
  f.rpc.beforeSimulation = () => {
    f.rpc.beforeSimulation = undefined;
    createVaultTransaction(f.svm, f.squad, [transfer(f.squad.vaultPda, Keypair.generate().publicKey)]);
    f.rpc.readVerified = async addresses => {
      const result = await read(addresses); result.read.match = false; return result;
    };
  };
  await assert.rejects(f.builders.createProposal(f.args), /Signing read mismatch/);
  assert.equal(f.rpc.simulations, 1);
});

test('invalid heap, nested compute budgets, oversized buffers and forbidden preludes are refused', async () => {
  const f = fixture();
  await assert.rejects(f.builders.createProposal({ ...f.args, plan: plan(ComputeBudgetProgram.setComputeUnitLimit({ units: 100_000 })) }), /outer transaction/);
  const huge = new TransactionInstruction({ programId: PublicKey.default, keys: [], data: Buffer.alloc(10_128) });
  await assert.rejects(f.builders.createProposal({ ...f.args, plan: plan(huge) }), /10128-byte/);
  for (const tx of await f.builders.createProposal({ ...f.args, alsoApprove: true })) submit(f.svm, tx, [f.squad.member]);
  await assert.rejects(f.builders.execute({ ...f.execution, prelude: { instructions: [], lookupTables: [], computeUnitLimit: 0, heapBytes: 1 } }), /Heap frame/);
  await assert.rejects(f.builders.execute({ ...f.execution, prelude: { instructions: [ix(ComputeBudgetProgram.setComputeUnitLimit({ units: 1 }))],
    lookupTables: [], computeUnitLimit: 0 } }), /prelude cannot/);
});

test('rent payer must be the connected creator', async () => {
  const f = fixture();
  await assert.rejects(f.builders.createProposal({ ...f.args, rentPayer: Keypair.generate().publicKey.toBase58() }), /Rent payer/);
  const [tx] = await f.builders.createProposal({ ...f.args, rentPayer: f.args.creator });
  assert.ok(tx); assert.deepEqual(tx.requiredSigners, [f.args.creator]);
  submit(f.svm, tx, [f.squad.member]);
});

test('packet measurement matches wire bytes across short-vector and signature boundaries', () => {
  for (const length of [0, 127, 128, 700]) {
    const signer = Keypair.generate().publicKey;
    const message = compile(signer.toBase58(), PublicKey.default.toBase58(), [new TransactionInstruction({
      programId: PublicKey.default, keys: [{ pubkey: Keypair.generate().publicKey, isSigner: true, isWritable: false }], data: Buffer.alloc(length),
    })], []);
    assert.equal(wireSize(message), new VersionedTransaction(message).serialize().length);
  }
});

test('vote instruction data matches independent F-03 golden vectors', async () => {
  const vectors = JSON.parse(readFileSync(new URL(import.meta.resolve('@opensquadron/vectors/out/squads/ix.json')), 'utf8'));
  for (const vote of ['approve', 'reject', 'cancel'] as const) {
    const f = fixture();
    for (const tx of await f.builders.createProposal({ ...f.args, alsoApprove: vote === 'cancel' })) submit(f.svm, tx, [f.squad.member]);
    const tx = await f.builders.vote({ ...f.vote, vote });
    const decoded = TransactionMessage.decompile(VersionedTransaction.deserialize(Buffer.from(tx.txB64, 'base64')).message);
    const expected = vectors.cases.find((c: { name: string }) => c.name === (vote === 'cancel' ? 'proposal_cancel_v2' : `proposal_${vote}`));
    assert.equal(decoded.instructions[2]!.data.toString('hex'), expected.expected.dataHex);
  }
});
