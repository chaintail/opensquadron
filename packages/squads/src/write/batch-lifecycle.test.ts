import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Keypair, SystemProgram, TransactionMessage } from '@solana/web3.js';
import type { Connection, PublicKey, TransactionInstruction } from '@solana/web3.js';
import * as squads from '@sqds/multisig';
import { PreparedTxSchema } from '@opensquadron/contracts';
import { verifyPrepared } from '@opensquadron/txcheck';
import { advance, approve, makeSvm, nextTxPda, sendV0, setupMultisig, shimConnection, SQUADS } from '@opensquadron/testkit';
import type { TransactionResult } from '@opensquadron/testkit';
import { prepareBatchStopVote } from '@opensquadron/squads';
import { accountData, shown, submit } from './support/chain.ts';
import { pairedRpc } from './support/endpoints.ts';

const { accounts, instructions, types } = squads;
const ALL = types.Permissions.all();
const INITIATE_ONLY = types.Permissions.fromPermissions([types.Permission.Initiate]);

function errorCode(result: TransactionResult): string {
  return result.logs.join('\n').match(/Error Code: (\w+)|custom program error: (0x\w+)/)?.[0] ?? 'unknown';
}

function makeBatchFixture(amounts: readonly bigint[], timeLock = 60) {
  const svm = makeSvm({ programs: [SQUADS.program] });
  const one = Keypair.generate();
  const two = Keypair.generate();
  const three = Keypair.generate();
  const agent = Keypair.generate();
  const squad = setupMultisig(svm, {
    member: one,
    threshold: 2,
    timeLock,
    members: [
      { key: one.publicKey, permissions: ALL },
      { key: two.publicKey, permissions: ALL },
      { key: three.publicKey, permissions: ALL },
      { key: agent.publicKey, permissions: INITIATE_ONLY },
    ],
  });
  for (const extra of [two, three, agent]) svm.airdrop(extra.publicKey, 500_000_000n);
  const vaultStart = 500_000_000n;
  svm.airdrop(squad.vaultPda, vaultStart);

  const { idx, transactionPda: batchPda, proposalPda } = nextTxPda(squad);
  const creator = one.publicKey;
  const items = amounts.map((lamports, i) => ({
    ordinal: i + 1,
    lamports,
    recipient: Keypair.generate().publicKey,
  }));

  const send = (label: string, signer: Keypair, ix: TransactionInstruction) => {
    const res = sendV0(svm, signer, [signer], [ix], label);
    advance(svm);
    return res;
  };

  assert.equal(send('batch_create', one, instructions.batchCreate({
    multisigPda: squad.multisigPda,
    creator,
    batchIndex: idx,
    vaultIndex: 0,
  })).ok, true);
  squad.index = idx;

  assert.equal(send('proposal_create_draft', one, instructions.proposalCreate({
    multisigPda: squad.multisigPda,
    creator,
    transactionIndex: idx,
    isDraft: true,
  })).ok, true);

  for (const item of items) {
    const message = new TransactionMessage({
      payerKey: squad.vaultPda,
      recentBlockhash: svm.latestBlockhash(),
      instructions: [SystemProgram.transfer({
        fromPubkey: squad.vaultPda,
        toPubkey: item.recipient,
        lamports: item.lamports,
      })],
    });
    const added = send(`batch_add_${item.ordinal}`, one, instructions.batchAddTransaction({
      multisigPda: squad.multisigPda,
      member: creator,
      batchIndex: idx,
      transactionIndex: item.ordinal,
      vaultIndex: 0,
      ephemeralSigners: 0,
      transactionMessage: message,
    }));
    assert.equal(added.ok, true, `batch_add_${item.ordinal}: ${errorCode(added)}`);
    const [batch] = accounts.Batch.deserialize(svm.getAccount(batchPda)!.data);
    assert.equal(batch.size, item.ordinal);
    assert.equal(batch.executedTransactionIndex, 0);
  }

  assert.equal(send('proposal_activate', one, instructions.proposalActivate({
    multisigPda: squad.multisigPda,
    member: creator,
    transactionIndex: idx,
  })).ok, true);

  const balance = (key: PublicKey) => svm.getAccount(key)?.lamports ?? 0n;
  const readBatch = () => accounts.Batch.deserialize(svm.getAccount(batchPda)!.data)[0];
  const readProposal = () => accounts.Proposal.deserialize(svm.getAccount(proposalPda)!.data)[0];
  const executeItem = async (ordinal: number, executor = one) => {
    const { instruction, lookupTableAccounts } = await instructions.batchExecuteTransaction({
      connection: shimConnection(svm) as Connection,
      multisigPda: squad.multisigPda,
      member: executor.publicKey,
      batchIndex: idx,
      transactionIndex: ordinal,
    });
    assert.equal(lookupTableAccounts.length, 0);
    return send(`batch_execute_${ordinal}`, executor, instruction);
  };

  return {
    svm,
    squad,
    one,
    two,
    three,
    agent,
    idx,
    batchPda,
    proposalPda,
    vaultStart,
    items,
    balance,
    readBatch,
    readProposal,
    executeItem,
  };
}

test('LiteSVM batchExecuteTransaction executes items 1-3 with exact balances, then 2-of-3 proposalCancelV2 via prepareBatchStopVote blocks item 4', async () => {
  const amounts = [12_000_000n, 35_000_000n, 21_000_000n, 48_000_000n, 19_000_000n] as const;
  const f = makeBatchFixture(amounts, 60);
  const rpc = pairedRpc(f.svm);
  const addresses = [f.squad.multisigPda, f.proposalPda, f.batchPda].map(k => k.toBase58());

  assert.equal(f.readProposal().status.__kind, 'Active');
  assert.equal(approve(f.svm, f.squad, f.idx, f.one).ok, true);
  assert.equal(f.readProposal().status.__kind, 'Active');
  assert.equal(approve(f.svm, f.squad, f.idx, f.two).ok, true);
  assert.equal(f.readProposal().status.__kind, 'Approved');

  // Time lock gates the first batch item.
  advance(f.svm, { secs: 59n });
  const early = await f.executeItem(1);
  assert.equal(early.ok, false);
  assert.match(errorCode(early), /TimeLockNotReleased|0x1785/);
  assert.equal(f.balance(f.squad.vaultPda), f.vaultStart);

  // Release time lock; out-of-order execution (item 2 before item 1) is rejected on chain.
  advance(f.svm, { secs: 1n });
  const outOfOrder = await f.executeItem(2);
  assert.equal(outOfOrder.ok, false);
  assert.match(errorCode(outOfOrder), /ConstraintSeeds|InvalidTransactionIndex|0x7d6|0x1779/);
  assert.equal(f.readBatch().executedTransactionIndex, 0);

  // Execute items 1, 2, and 3 via real batchExecuteTransaction and verify exact balances after each step.
  let spent = 0n;
  for (const ordinal of [1, 2, 3]) {
    const res = await f.executeItem(ordinal, ordinal === 2 ? f.two : f.one);
    assert.equal(res.ok, true, `execute item ${ordinal} failed: ${errorCode(res)}`);
    assert.equal(
      res.calls.filter(
        c => c.parent === SQUADS.program.toBase58()
          && c.program === SystemProgram.programId.toBase58()
          && c.depth === 2
          && c.ok,
      ).length,
      1,
      `expected 1 SystemProgram CPI for item ${ordinal}`,
    );
    spent += amounts[ordinal - 1]!;
    assert.equal(f.readBatch().size, 5);
    assert.equal(f.readBatch().executedTransactionIndex, ordinal);
    assert.equal(f.readProposal().status.__kind, 'Approved');
    assert.equal(f.balance(f.squad.vaultPda), f.vaultStart - spent);
    for (const item of f.items) {
      assert.equal(
        f.balance(item.recipient),
        item.ordinal <= ordinal ? item.lamports : 0n,
        `recipient ${item.ordinal} after executing ${ordinal}`,
      );
    }
  }

  // Two human voters execute proposalCancelV2 through prepareBatchStopVote (verified by txcheck).
  const firstReviewed = (await rpc.readVerified(addresses)).read;
  const cancelTx1 = await prepareBatchStopVote(rpc, {
    multisig: addresses[0]!,
    index: f.idx.toString(),
    member: f.one.publicKey.toBase58(),
    vote: 'cancel',
    reviewed: firstReviewed,
  });
  PreparedTxSchema.parse(cancelTx1);
  assert.deepEqual(cancelTx1.squadsInstructions, ['proposal_cancel_v2']);
  const check1 = verifyPrepared(
    cancelTx1,
    f.one.publicKey.toBase58(),
    shown('cancel', addresses[0]!, f.idx, accountData(f.svm, f.batchPda)),
    { transactionAccount: accountData(f.svm, f.batchPda) },
  );
  assert.equal(check1.ok, true, check1.ok ? '' : check1.refusal.code);
  submit(f.svm, cancelTx1, [f.one]);
  assert.equal(f.readProposal().status.__kind, 'Approved');
  assert.equal(f.readProposal().cancelled.length, 1);

  // Non-voting Initiate-only agent cannot cast the second stop vote.
  const midReviewed = (await rpc.readVerified(addresses)).read;
  await assert.rejects(prepareBatchStopVote(rpc, {
    multisig: addresses[0]!,
    index: f.idx.toString(),
    member: f.agent.publicKey.toBase58(),
    vote: 'cancel',
    reviewed: midReviewed,
  }));

  const cancelTx2 = await prepareBatchStopVote(rpc, {
    multisig: addresses[0]!,
    index: f.idx.toString(),
    member: f.two.publicKey.toBase58(),
    vote: 'cancel',
    reviewed: midReviewed,
  });
  PreparedTxSchema.parse(cancelTx2);
  assert.deepEqual(cancelTx2.squadsInstructions, ['proposal_cancel_v2']);
  const check2 = verifyPrepared(
    cancelTx2,
    f.two.publicKey.toBase58(),
    shown('cancel', addresses[0]!, f.idx, accountData(f.svm, f.batchPda)),
    { transactionAccount: accountData(f.svm, f.batchPda) },
  );
  assert.equal(check2.ok, true, check2.ok ? '' : check2.refusal.code);
  submit(f.svm, cancelTx2, [f.two]);
  assert.equal(f.readProposal().status.__kind, 'Cancelled');
  assert.equal(f.readProposal().cancelled.length, 2);

  // Item 4 cannot execute after cancellation and all balances stay unchanged.
  const blocked = await f.executeItem(4, f.three);
  assert.equal(blocked.ok, false);
  assert.match(errorCode(blocked), /InvalidProposalStatus|0x1778/);
  assert.equal(f.readBatch().executedTransactionIndex, 3);
  assert.equal(f.balance(f.squad.vaultPda), f.vaultStart - spent);
  for (const item of f.items) {
    assert.equal(f.balance(item.recipient), item.ordinal <= 3 ? item.lamports : 0n);
  }
});

test('LiteSVM batchExecuteTransaction transitions proposal to Executed on the final item and rejects further stops', async () => {
  const amounts = [10_000_000n, 25_000_000n, 5_000_001n] as const;
  const f = makeBatchFixture(amounts, 0);
  const rpc = pairedRpc(f.svm);
  const addresses = [f.squad.multisigPda, f.proposalPda, f.batchPda].map(k => k.toBase58());

  assert.equal(approve(f.svm, f.squad, f.idx, f.one).ok, true);
  assert.equal(approve(f.svm, f.squad, f.idx, f.two).ok, true);
  assert.equal(f.readProposal().status.__kind, 'Approved');

  let spent = 0n;
  for (const ordinal of [1, 2, 3]) {
    const res = await f.executeItem(ordinal, f.three);
    assert.equal(res.ok, true, `execute item ${ordinal} failed: ${errorCode(res)}`);
    spent += amounts[ordinal - 1]!;
    assert.equal(f.readBatch().executedTransactionIndex, ordinal);
    assert.equal(f.balance(f.squad.vaultPda), f.vaultStart - spent);
  }

  assert.equal(f.readProposal().status.__kind, 'Executed');
  const replay = await f.executeItem(3, f.one);
  assert.equal(replay.ok, false);
  assert.match(errorCode(replay), /ConstraintSeeds|InvalidProposalStatus|InvalidTransactionIndex|0x7d6|0x1778|0x1779/);
  assert.equal(f.balance(f.squad.vaultPda), f.vaultStart - spent);

  const reviewed = (await rpc.readVerified(addresses)).read;
  await assert.rejects(prepareBatchStopVote(rpc, {
    multisig: addresses[0]!,
    index: f.idx.toString(),
    member: f.one.publicKey.toBase58(),
    vote: 'cancel',
    reviewed,
  }));
});
