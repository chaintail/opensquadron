import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { ComputeBudgetInstruction, ComputeBudgetProgram, Keypair, PublicKey, TransactionInstruction, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import * as squads from '@sqds/multisig';
import type { PreparedTx, RpcHelpers, SignAction, VerifyOptions } from '@opensquadron/contracts';
import { DEFAULT_MAX_PRIORITY_FEE_LAMPORTS, PRELUDE_PROGRAMS, verifyPrepared } from '@opensquadron/txcheck';
import { makeSvm, setupMultisig } from '@opensquadron/testkit';
import { createSquadsConfigBuilders, createSquadsWriteBuilders } from '@opensquadron/squads';
import { accountData, bufferAddress, ix, localRpc, plan, shown, submit, transfer, vaultMessage } from './support/chain.ts';
import { COMPUTE_FLOORS, HEAP_BYTES, prepare } from './wire.ts';

function fixture() {
  const svm = makeSvm(), squad = setupMultisig(svm);
  svm.airdrop(squad.vaultPda, 1_000_000_000n);
  const rpc = localRpc(svm), builders = createSquadsWriteBuilders(rpc);
  const multisig = squad.multisigPda.toBase58(), member = squad.member.publicKey.toBase58();
  const inner = plan(transfer(squad.vaultPda, Keypair.generate().publicKey));
  const payload = vaultMessage(squad.vaultPda, inner);
  const [transaction] = squads.getTransactionPda({ multisigPda: squad.multisigPda, index: 1n });
  const args = { multisig, creator: member, plan: inner, alsoApprove: false };
  const execution = { multisig, index: '1', member };
  // Intent inputs belong to the fixture's reviewed plan and route, never to the output.
  const check = (tx: PreparedTx, action: SignAction, options: VerifyOptions = {}, rendered = payload) => {
    const intent = shown(action, multisig, 1n, rendered);
    if (rendered !== payload) intent.vaultIndex = null; // This fixture's config route has no vault.
    const result = verifyPrepared(tx, member, intent, options);
    assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.refusal));
  };
  return { svm, squad, rpc, builders, multisig, member, inner, payload, transaction, args, execution, check };
}

function budget(tx: PreparedTx) {
  const message = TransactionMessage.decompile(VersionedTransaction.deserialize(Buffer.from(tx.txB64, 'base64')).message);
  const instructions = message.instructions.filter(ix => ix.programId.equals(ComputeBudgetProgram.programId));
  const price = instructions.find(ix => ComputeBudgetInstruction.decodeInstructionType(ix) === 'SetComputeUnitPrice')!.data.readBigUInt64LE(1);
  return { instructions, price, total: (price * BigInt(tx.computeUnitLimit) + 999_999n) / 1_000_000n };
}

test('every vault action verifies against the rendered plan and device-read account', async t => {
  for (const vote of ['approve', 'reject', 'cancel', 'approveAndExecute'] as const) await t.test(vote, async () => {
    const f = fixture(), alsoApprove = vote === 'cancel';
    const created = await f.builders.createProposal({ ...f.args, alsoApprove });
    for (const tx of created) {
      f.check(tx, alsoApprove ? 'vault.createAndApprove' : 'vault.create');
      submit(f.svm, tx, [f.squad.member]);
    }
    const tx = await f.builders.vote({ ...f.execution, vote: vote === 'approveAndExecute' ? 'approve' : vote,
      andExecute: vote === 'approveAndExecute' });
    f.check(tx, vote, { transactionAccount: accountData(f.svm, f.transaction) });
    assert.equal(tx.heapBytes, vote === 'approveAndExecute' ? HEAP_BYTES : undefined);
    submit(f.svm, tx, [f.squad.member]);
    if (vote === 'approve') {
      const execution = await f.builders.execute(f.execution);
      f.check(execution, 'execute', { transactionAccount: accountData(f.svm, f.transaction) });
      submit(f.svm, execution, [f.squad.member]);
    }
  });
});

test('every buffered create step verifies with the complete rendered message, with and without approval', async () => {
  for (const alsoApprove of [false, true]) {
    const f = fixture();
    const inner = plan(new TransactionInstruction({ programId: new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr'),
      keys: [], data: Buffer.from('b'.repeat(1800)) }));
    const payload = vaultMessage(f.squad.vaultPda, inner);
    const txs = await f.builders.createProposal({ ...f.args, plan: inner, alsoApprove });
    assert.ok(txs.length > 2);
    for (const [step, tx] of txs.entries()) {
      const intent = shown(step < txs.length - 1 ? 'buffer.write' : alsoApprove ? 'vault.createAndApprove' : 'vault.create',
        f.multisig, 1n, payload);
      const options = step < txs.length - 1 ? { vaultMessage: payload }
        : { transactionBuffer: accountData(f.svm, bufferAddress(f.squad.multisigPda, f.squad.member.publicKey)) };
      const checked = verifyPrepared(tx, f.member, intent, options);
      assert.ok(checked.ok, checked.ok ? '' : JSON.stringify(checked.refusal));
      submit(f.svm, tx, [f.squad.member]);
    }
  }
});

test('Percolator refresh preludes use txcheck policy; unknown programs and signer keys stop before simulation', async () => {
  const f = fixture();
  for (const tx of await f.builders.createProposal({ ...f.args, alsoApprove: true })) {
    f.check(tx, 'vault.createAndApprove'); submit(f.svm, tx, [f.squad.member]);
  }
  // Venue ABI: refresh = [10, 0], writable dex, market, portfolio, no signer.
  const refresh = new TransactionInstruction({ programId: new PublicKey(PRELUDE_PROGRAMS[0]!),
    data: Buffer.from([10, 0]), keys: Array.from({ length: 3 }, () => ({ pubkey: Keypair.generate().publicKey, isWritable: true, isSigner: false })) });
  const prelude = { instructions: [ix(refresh), ix(refresh)], lookupTables: [], computeUnitLimit: 400_000 };
  const simulations = f.rpc.simulations;
  const simulate = f.rpc.simulate.bind(f.rpc);
  // Structural proof only: this fixture has no Percolator market state.
  f.rpc.simulate = async () => ({ err: null, unitsConsumed: 1, logs: [], slot: 1 });
  const tx = await f.builders.execute({ ...f.execution, prelude });
  f.check(tx, 'execute', { transactionAccount: accountData(f.svm, f.transaction) });
  assert.deepEqual(tx.preludePrograms, [PRELUDE_PROGRAMS[0]]);
  assert.equal(tx.computeUnitLimit, 400_000);
  const wire = TransactionMessage.decompile(VersionedTransaction.deserialize(Buffer.from(tx.txB64, 'base64')).message);
  assert.deepEqual(wire.instructions.slice(-3).map(ix => ix.programId.toBase58()), [PRELUDE_PROGRAMS[0], PRELUDE_PROGRAMS[0], squads.PROGRAM_ADDRESS]);
  f.rpc.simulate = simulate;
  for (const bad of [
    { ...ix(refresh), programId: Keypair.generate().publicKey.toBase58() },
    { ...ix(refresh), keys: [{ pubkey: f.member, isSigner: false, isWritable: false }] },
    { ...ix(refresh), keys: [{ pubkey: Keypair.generate().publicKey.toBase58(), isSigner: true, isWritable: false }] },
    ...[PublicKey.default.toBase58(), squads.PROGRAM_ADDRESS, ComputeBudgetProgram.programId.toBase58()].map(programId => ({ ...ix(refresh), programId })),
  ]) await assert.rejects(f.builders.execute({ ...f.execution, prelude: { ...prelude, instructions: [bad] } }), /prelude/i);
  assert.equal(f.rpc.simulations, simulations);
});

test('untrusted one-CU simulation respects each purpose floor, including combined execute', async () => {
  const f = fixture();
  f.rpc.simulate = async () => ({ err: null, unitsConsumed: 1, logs: [], slot: 1 });
  for (const [purpose, floor] of Object.entries(COMPUTE_FLOORS)) {
    const tx = await prepare(f.rpc, { purpose: purpose as PreparedTx['purpose'], multisig: f.multisig, feePayer: f.member, squadsInstructions: [], preludePrograms: [] }, [], []);
    assert.equal(tx.computeUnitLimit, floor, purpose);
  }
  for (const tx of await f.builders.createProposal(f.args)) { f.check(tx, 'vault.create'); submit(f.svm, tx, [f.squad.member]); }
  const tx = await f.builders.vote({ ...f.execution, vote: 'approve', andExecute: true });
  f.check(tx, 'approveAndExecute', { transactionAccount: accountData(f.svm, f.transaction) });
  assert.equal(tx.computeUnitLimit, COMPUTE_FLOORS['proposal.execute']);
});

test('priority suggestion is exact, capped, and approvals omit heap while execute requests it', async () => {
  const f = fixture();
  let queried: string[] = [];
  const rpc: typeof f.rpc & Pick<RpcHelpers, 'getPriorityFee'> = Object.assign(f.rpc, {
    getPriorityFee: async (accounts: string[] = []) => {
      queried = accounts;
      return { value: '18446744073709551615', source: 'chain' as const, observedAt: 0, endpoint: f.rpc.endpoint, stale: false };
    },
  });
  const builders = createSquadsWriteBuilders(rpc);
  for (const tx of await builders.createProposal(f.args)) {
    f.check(tx, 'vault.create'); assert.ok(budget(tx).total <= DEFAULT_MAX_PRIORITY_FEE_LAMPORTS);
    submit(f.svm, tx, [f.squad.member]);
  }
  const approval = await builders.vote({ ...f.execution, vote: 'approve' });
  f.check(approval, 'approve', { transactionAccount: accountData(f.svm, f.transaction) });
  assert.equal(approval.heapBytes, undefined);
  assert.equal(budget(approval).instructions.length, 2);
  assert.ok(budget(approval).price > 0n);
  assert.ok(budget(approval).total <= DEFAULT_MAX_PRIORITY_FEE_LAMPORTS);
  assert.ok(queried.includes(f.member)); assert.equal(new Set(queried).size, queried.length);
  submit(f.svm, approval, [f.squad.member]);
  const execution = await builders.execute(f.execution);
  f.check(execution, 'execute', { transactionAccount: accountData(f.svm, f.transaction) });
  assert.equal(execution.heapBytes, HEAP_BYTES);
  assert.equal(budget(execution).instructions.length, 3);
  assert.ok(budget(execution).total <= DEFAULT_MAX_PRIORITY_FEE_LAMPORTS);
  submit(f.svm, execution, [f.squad.member]);
});

test('internal explicit price stays exact; malformed fees refuse instead of losing precision', async () => {
  const f = fixture();
  const metadata = { purpose: 'proposal.vote' as const, multisig: f.multisig, feePayer: f.member, squadsInstructions: [], preludePrograms: [] };
  const tx = await prepare(f.rpc, metadata, [], [], { simulate: false, priorityFeeMicroLamports: '9007199254740993', maxPriorityFeeLamports: 1n });
  assert.equal(budget(tx).total, 0n); // floor division clamps price to zero at 1.4M CU.
  for (const price of ['1.5', '-1', '18446744073709551616']) {
    await assert.rejects(prepare(f.rpc, metadata, [], [], { priorityFeeMicroLamports: price }));
  }
  const precise = await prepare(f.rpc, metadata, [], [], { simulate: false, priorityFeeMicroLamports: '123456' });
  assert.equal(budget(precise).price, 123456n);
});

test('config creates, all votes and executes verify the independently rendered actions', async t => {
  for (const action of ['approve', 'reject', 'cancel', 'approveAndExecute'] as const) await t.test(action, async () => {
    const f = fixture(), builders = createSquadsConfigBuilders(f.rpc);
    const actions: squads.types.ConfigAction[] = [{ __kind: 'SetRentCollector', newRentCollector: null }];
    const rendered = squads.instructions.configTransactionCreate({ multisigPda: f.squad.multisigPda, transactionIndex: 1n,
      creator: f.squad.member.publicKey, actions }).data.subarray(8, -1);
    const create = await builders.createConfigProposal({ multisig: f.multisig, creator: f.member,
      actions: [{ op: 'setRentCollector', newRentCollector: null }], alsoApprove: action === 'cancel' });
    f.check(create, action === 'cancel' ? 'config.createAndApprove' : 'config.create', {}, rendered);
    submit(f.svm, create, [f.squad.member]);
    const account = accountData(f.svm, f.transaction);
    const expectedTransactionHash = createHash('sha256').update(account).digest('hex');
    const input = { ...f.execution, vote: action === 'approveAndExecute' ? 'approve' as const : action,
      andExecute: action === 'approveAndExecute', expectedTransactionHash };
    const before = f.rpc.simulations;
    const wrongBinding = { ...input, expectedTransactionHash: '0'.repeat(64) };
    await assert.rejects(builders.vote(wrongBinding), /Reviewed transaction hash mismatch/);
    assert.equal(f.rpc.simulations, before);
    const vote = await builders.vote(input);
    f.check(vote, action, { transactionAccount: account }, rendered);
    submit(f.svm, vote, [f.squad.member]);
    if (action === 'approve') {
      const execute = await builders.execute(f.execution);
      f.check(execute, 'execute', { transactionAccount: accountData(f.svm, f.transaction) }, rendered);
      submit(f.svm, execute, [f.squad.member]);
    }
  });
});

test('config binding is snapshotted before transaction-kind reads, including combined approval', async () => {
  const f = fixture(), builders = createSquadsConfigBuilders(f.rpc);
  const create = await builders.createConfigProposal({ multisig: f.multisig, creator: f.member,
    actions: [{ op: 'setRentCollector', newRentCollector: null }], alsoApprove: false });
  const rendered = squads.instructions.configTransactionCreate({ multisigPda: f.squad.multisigPda, transactionIndex: 1n,
    creator: f.squad.member.publicKey, actions: [{ __kind: 'SetRentCollector', newRentCollector: null }] }).data.subarray(8, -1);
  f.check(create, 'config.create', {}, rendered); submit(f.svm, create, [f.squad.member]);
  const input = { ...f.execution, vote: 'approve' as const, andExecute: true, expectedTransactionHash: '0'.repeat(64) };
  const read = f.rpc.readVerified.bind(f.rpc);
  f.rpc.readVerified = async (...args) => {
    input.expectedTransactionHash = createHash('sha256').update(accountData(f.svm, f.transaction)).digest('hex');
    return read(...args);
  };
  const before = f.rpc.simulations;
  await assert.rejects(builders.vote(input), /Reviewed transaction hash mismatch/);
  assert.equal(f.rpc.simulations, before);
});
