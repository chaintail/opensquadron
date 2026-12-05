import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ComputeBudgetInstruction,
  ComputeBudgetProgram,
  Keypair,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';
import * as squads from '@sqds/multisig';
import type { PreparedTx, PriorityFeeOptions, RpcHelpers, WriteBuilderOptions } from '@opensquadron/contracts';
import {
  DEFAULT_PRIORITY_FEE_CEILING_MICRO_LAMPORTS,
  DEFAULT_PRIORITY_FEE_FLOOR_MICRO_LAMPORTS,
  createSquadsWriteBuilders,
} from '@opensquadron/squads';
import { DEFAULT_MAX_PRIORITY_FEE_LAMPORTS, verifyPrepared } from '@opensquadron/txcheck';
import { advance, makeSvm, setupMultisig } from '@opensquadron/testkit';
import { accountData, localRpc, plan, shown, submit, transfer, vaultMessage } from './support/chain.ts';
import { FIRST, SECOND, pairedRpc } from './support/endpoints.ts';
import type { PairOptions } from './support/endpoints.ts';
import { prepare } from './wire.ts';

function budget(tx: PreparedTx) {
  const message = TransactionMessage.decompile(VersionedTransaction.deserialize(Buffer.from(tx.txB64, 'base64')).message);
  const priceIx = message.instructions.find(
    ix => ix.programId.equals(ComputeBudgetProgram.programId)
      && ComputeBudgetInstruction.decodeInstructionType(ix) === 'SetComputeUnitPrice',
  );
  assert.ok(priceIx, 'expected SetComputeUnitPrice instruction');
  const price = priceIx.data.readBigUInt64LE(1);
  return { price, total: (price * BigInt(tx.computeUnitLimit) + 999_999n) / 1_000_000n };
}

function pairedFixture(o: PairOptions = {}, builderOptions?: Parameters<typeof createSquadsWriteBuilders>[2]) {
  const svm = makeSvm();
  const squad = setupMultisig(svm, { timeLock: 0 });
  svm.airdrop(squad.vaultPda, 1_000_000_000n);
  const rpc = pairedRpc(svm, o);
  const builders = createSquadsWriteBuilders(rpc, undefined, builderOptions);
  const member = squad.member.publicKey.toBase58();
  const multisig = squad.multisigPda.toBase58();
  const inner = plan(transfer(squad.vaultPda, Keypair.generate().publicKey));
  const payload = vaultMessage(squad.vaultPda, inner);
  const [transaction] = squads.getTransactionPda({ multisigPda: squad.multisigPda, index: 1n });
  return {
    svm, squad, rpc, builders, member, multisig, inner, payload, transaction,
    createArgs: { multisig, creator: member, plan: inner, alsoApprove: false },
    voteArgs: { multisig, index: '1', member, vote: 'approve' as const },
    execArgs: { multisig, index: '1', member },
  };
}

test('CR-1: fee 0 from both endpoints yields the default floor (10,000) across create, vote and execute, all accepted by verifyPrepared', async () => {
  const f = pairedFixture({ priorityFee: () => 0n });
  const [created] = await f.builders.createProposal(f.createArgs);
  assert.ok(created);
  assert.equal(budget(created).price, DEFAULT_PRIORITY_FEE_FLOOR_MICRO_LAMPORTS);
  assert.equal(budget(created).price, 10_000n);
  assert.ok(verifyPrepared(created, f.member, shown('vault.create', f.multisig, 1n, f.payload), { maxPriorityFeeLamports: 20_000n }).ok);
  submit(f.svm, created, [f.squad.member]);

  const approved = await f.builders.vote(f.voteArgs);
  assert.equal(budget(approved).price, 10_000n);
  assert.ok(verifyPrepared(approved, f.member, shown('approve', f.multisig, 1n, f.payload), {
    transactionAccount: accountData(f.svm, f.transaction),
    maxPriorityFeeLamports: 20_000n,
  }).ok);
  submit(f.svm, approved, [f.squad.member]);

  const executed = await f.builders.execute(f.execArgs);
  assert.equal(budget(executed).price, 10_000n);
  assert.ok(verifyPrepared(executed, f.member, shown('execute', f.multisig, 1n, f.payload), {
    transactionAccount: accountData(f.svm, f.transaction),
    maxPriorityFeeLamports: 20_000n,
  }).ok);
  submit(f.svm, executed, [f.squad.member]);
});

test('CR-1: a fee spike above the ceiling yields the default ceiling (50,000) and stays inside verifyPrepared', async () => {
  const f = pairedFixture({ priorityFee: () => 2_500_000n });
  const [created] = await f.builders.createProposal(f.createArgs);
  assert.ok(created);
  assert.equal(budget(created).price, DEFAULT_PRIORITY_FEE_CEILING_MICRO_LAMPORTS);
  assert.equal(budget(created).price, 50_000n);
  assert.ok(budget(created).total <= DEFAULT_MAX_PRIORITY_FEE_LAMPORTS);
  assert.ok(verifyPrepared(created, f.member, shown('vault.create', f.multisig, 1n, f.payload)).ok);
  submit(f.svm, created, [f.squad.member]);

  const approved = await f.builders.vote(f.voteArgs);
  assert.equal(budget(approved).price, 50_000n);
  assert.ok(verifyPrepared(approved, f.member, shown('approve', f.multisig, 1n, f.payload), {
    transactionAccount: accountData(f.svm, f.transaction),
  }).ok);
  submit(f.svm, approved, [f.squad.member]);

  const executed = await f.builders.execute(f.execArgs);
  assert.equal(budget(executed).price, 50_000n);
  assert.ok(budget(executed).total <= 15_000n); // 50,000 micro-lamports/CU * 300k CU = 15,000 lamports
  assert.ok(verifyPrepared(executed, f.member, shown('execute', f.multisig, 1n, f.payload), {
    transactionAccount: accountData(f.svm, f.transaction),
    maxPriorityFeeLamports: 20_000n,
  }).ok);
});

test('CR-1: two endpoints disagreeing uses the higher fee within the ceiling', async () => {
  const fMid = pairedFixture({ priorityFee: ep => ep === FIRST ? 0n : 27_500n });
  const [txMid] = await fMid.builders.createProposal(fMid.createArgs);
  assert.equal(budget(txMid!).price, 27_500n);
  assert.ok(verifyPrepared(txMid!, fMid.member, shown('vault.create', fMid.multisig, 1n, fMid.payload)).ok);

  const fSpike = pairedFixture({ priorityFee: ep => ep === SECOND ? 800_000n : 14_000n });
  const [txSpike] = await fSpike.builders.createProposal(fSpike.createArgs);
  assert.equal(budget(txSpike!).price, 50_000n);
  assert.ok(verifyPrepared(txSpike!, fSpike.member, shown('vault.create', fSpike.multisig, 1n, fSpike.payload)).ok);
});

test('CR-1: prepare clamps custom RPC helpers returning 0 or spikes and always respects verifyPrepared lamport cap', async () => {
  const svm = makeSvm(), squad = setupMultisig(svm);
  const baseRpc = localRpc(svm);
  const metadata = {
    purpose: 'proposal.execute' as const,
    multisig: squad.multisigPda.toBase58(),
    feePayer: squad.member.publicKey.toBase58(),
    squadsInstructions: ['vault_transaction_execute'],
    preludePrograms: [],
  };

  // Custom RPC returning 0 without its own clamp -> prepare applies default floor 10,000.
  const zeroRpc: typeof baseRpc & Pick<RpcHelpers, 'getPriorityFee'> = Object.assign({ ...baseRpc }, {
    getPriorityFee: async () => ({ value: '0', source: 'chain' as const, observedAt: 0, endpoint: 'local:zero', stale: false }),
  });
  const floored = await prepare(zeroRpc, metadata, [], [], { simulate: false });
  assert.equal(budget(floored).price, 10_000n);
  assert.equal(budget(floored).total, 14_000n); // 1.4M CU * 10,000 / 1e6 = 14,000 <= 5,000,000

  // Custom ceiling above txcheck's lamport cap still stays strictly under DEFAULT_MAX_PRIORITY_FEE_LAMPORTS.
  const spikeRpc: typeof baseRpc & Pick<RpcHelpers, 'getPriorityFee'> = Object.assign({ ...baseRpc }, {
    getPriorityFee: async () => ({ value: '999999999', source: 'chain' as const, observedAt: 0, endpoint: 'local:spike', stale: false }),
  });
  const highCeiling = await prepare(spikeRpc, metadata, [], [], {
    simulate: false,
    priorityFee: { floorMicroLamports: 10_000n, ceilingMicroLamports: 10_000_000n },
  });
  assert.ok(budget(highCeiling).total <= DEFAULT_MAX_PRIORITY_FEE_LAMPORTS);

  // Tighter maxPriorityFeeLamports cap (e.g. 20,000 lamports at 1.4M CU) keeps total <= 20,000 lamports.
  const tight = await prepare(spikeRpc, metadata, [], [], { simulate: false, maxPriorityFeeLamports: 20_000n });
  assert.ok(budget(tight).total <= 20_000n);
});

test('CR-1: rebuilding after an expired unlanded blockhash uses a fresh blockhash and passes verifyPrepared', async () => {
  const f = pairedFixture({ priorityFee: () => 0n });
  // Contract PriorityFeeOptions and WriteBuilderOptions flow directly into createSquadsWriteBuilders.
  const contractFee: PriorityFeeOptions = { floorMicroLamports: '12000', ceilingMicroLamports: '40000' };
  const contractOptions: WriteBuilderOptions = { priorityFee: contractFee, maxPriorityFeeLamports: 20_000n };
  const customBuilders = createSquadsWriteBuilders(f.rpc, undefined, contractOptions);
  const [customCreated] = await customBuilders.createProposal(f.createArgs);
  assert.equal(budget(customCreated!).price, 12_000n);
  assert.ok(verifyPrepared(customCreated!, f.member, shown('vault.create', f.multisig, 1n, f.payload), { maxPriorityFeeLamports: 20_000n }).ok);
  const [first] = await f.builders.createProposal(f.createArgs);
  assert.ok(first);
  const firstHash = VersionedTransaction.deserialize(Buffer.from(first.txB64, 'base64')).message.recentBlockhash;

  // Advance chain so the original blockhash expires without the transaction landing.
  advance(f.svm, { slots: 200n, secs: 80n });
  const [rebuilt] = await f.builders.createProposal(f.createArgs);
  assert.ok(rebuilt);
  const rebuiltHash = VersionedTransaction.deserialize(Buffer.from(rebuilt.txB64, 'base64')).message.recentBlockhash;
  assert.notEqual(rebuiltHash, firstHash);
  assert.equal(budget(rebuilt).price, 10_000n);
  assert.ok(verifyPrepared(rebuilt, f.member, shown('vault.create', f.multisig, 1n, f.payload)).ok);
  submit(f.svm, rebuilt, [f.squad.member]);
});
