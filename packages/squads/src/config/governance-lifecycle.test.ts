import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Keypair, PublicKey, SystemProgram } from '@solana/web3.js';
import * as squads from '@sqds/multisig';
import { PreparedTxSchema } from '@opensquadron/contracts';
import type { AccountInfo, ConfigAction } from '@opensquadron/contracts';
import {
  advance,
  approve,
  createVaultTransaction,
  execute as executeVaultTx,
  makeSvm,
  propose,
  requireSuccess,
  sendV0,
  setupMultisig,
  SQUADS,
} from '@opensquadron/testkit';
import type { TransactionResult } from '@opensquadron/testkit';
import {
  createSquadsConfigBuilders,
  createSquadsWriteBuilders,
  loadSpendingLimitsVerified,
  loadSquadron,
} from '@opensquadron/squads';
import { accountFilters } from '../read/accounts.ts';
import { localRpc, plan, submit, transfer } from '../write/support/chain.ts';

const ALL = squads.types.Permissions.all();
const VOTE_ONLY = squads.types.Permissions.fromPermissions([squads.types.Permission.Vote]);

function assertLocked(result: TransactionResult) {
  assert.equal(result.ok, false);
  assert.ok(result.logs.some(line => line.includes('TimeLockNotReleased')), result.logs.join('\n'));
}

function makeGovernanceFixture(options: {
  members: Keypair[];
  threshold: number;
  timeLock?: number;
}) {
  const svm = makeSvm({ programs: [SQUADS.program] });
  const lead = options.members[0]!;
  const squad = setupMultisig(svm, {
    member: lead,
    threshold: options.threshold,
    timeLock: options.timeLock ?? 0,
    members: options.members.map(k => ({ key: k.publicKey, permissions: ALL })),
  });
  for (const extra of options.members.slice(1)) svm.airdrop(extra.publicKey, 1_000_000_000n);
  const rpc = localRpc(svm);
  const multisig = squad.multisigPda.toBase58();
  const limitAddresses = new Set<string>();

  const account = (address: string): AccountInfo | null => {
    const a = svm.getAccount(new PublicKey(address));
    return a
      ? {
          address,
          owner: a.owner.toBase58(),
          dataB64: a.data.toString('base64'),
          executable: a.executable,
          lamports: a.lamports.toString(),
          slot: Number(svm.getClock().slot),
        }
      : null;
  };
  rpc.getAccount = async address => account(address);
  rpc.getProgramAccounts = async (programId, filters, opts) => {
    assert.equal(programId, squads.PROGRAM_ID.toBase58());
    assert.deepEqual(filters, accountFilters('SpendingLimit', multisig));
    assert.ok(opts?.minContextSlot !== undefined);
    return [...limitAddresses].flatMap(address => {
      const info = account(address);
      return info ? [info] : [];
    });
  };
  const secondReader = {
    ...rpc,
    endpoint: 'local:second',
    getProgramAccounts: (...args: Parameters<typeof rpc.getProgramAccounts>) => rpc.getProgramAccounts(...args),
  };

  const configBuilders = createSquadsConfigBuilders(rpc, [rpc, secondReader]);
  const writeBuilders = createSquadsWriteBuilders(rpc);

  const readProposal = (index: string) => {
    const [pda] = squads.getProposalPda({ multisigPda: squad.multisigPda, transactionIndex: BigInt(index) });
    return squads.accounts.Proposal.deserialize(svm.getAccount(pda)!.data)[0];
  };
  const readMultisig = () => squads.accounts.Multisig.deserialize(svm.getAccount(squad.multisigPda)!.data)[0];
  const snapshot = () => loadSquadron(rpc, multisig);

  const createConfig = async (creator: Keypair, actions: ConfigAction[], alsoApprove = true) => {
    const tx = await configBuilders.createConfigProposal({
      multisig,
      creator: creator.publicKey.toBase58(),
      actions,
      alsoApprove,
    });
    PreparedTxSchema.parse(tx);
    submit(svm, tx, [creator]);
    return tx.transactionIndex!;
  };

  const voteConfig = async (voter: Keypair, index: string) => {
    const tx = await configBuilders.vote({
      multisig,
      index,
      member: voter.publicKey.toBase58(),
      vote: 'approve',
    });
    PreparedTxSchema.parse(tx);
    submit(svm, tx, [voter]);
  };

  const executeConfig = async (executor: Keypair, index: string) => {
    const tx = await configBuilders.execute({
      multisig,
      index,
      member: executor.publicKey.toBase58(),
    });
    PreparedTxSchema.parse(tx);
    submit(svm, tx, [executor]);
    assert.equal(readProposal(index).status.__kind, 'Executed');
    return snapshot();
  };

  const registerLimitAddress = (createKey: PublicKey) => {
    const [address] = squads.getSpendingLimitPda({ multisigPda: squad.multisigPda, createKey });
    limitAddresses.add(address.toBase58());
    return address;
  };

  return {
    svm,
    squad,
    rpc,
    secondReader,
    multisig,
    configBuilders,
    writeBuilders,
    readProposal,
    readMultisig,
    snapshot,
    createConfig,
    voteConfig,
    executeConfig,
    registerLimitAddress,
  };
}

for (const newDelay of [0, 90] as const) {
  test(`LiteSVM timeLock change from 60s to ${newDelay}s waits the old 60s delay before taking effect and governs an approved payment`, async () => {
    const owner = Keypair.generate();
    const f = makeGovernanceFixture({ members: [owner], threshold: 1, timeLock: 60 });
    f.svm.airdrop(f.squad.vaultPda, 10_000_000n);
    const recipient = Keypair.generate().publicKey;

    // Config proposal #1: set timeLock to newDelay (approved immediately by 1-of-1).
    const configIdx = await f.createConfig(owner, [{ op: 'setTimeLock', newTimeLock: newDelay }], true);
    assert.equal(f.readProposal(configIdx).status.__kind, 'Approved');

    // Halfway through the old delay (30s), create and approve vault payment #2.
    advance(f.svm, { secs: 30n });
    const [paymentTx] = await f.writeBuilders.createProposal({
      multisig: f.multisig,
      creator: owner.publicKey.toBase58(),
      alsoApprove: true,
      plan: plan(transfer(f.squad.vaultPda, recipient, 1_000_000n)),
    });
    assert.ok(paymentTx);
    submit(f.svm, paymentTx, [owner]);
    const paymentIdx = paymentTx.transactionIndex!;
    assert.equal(f.readProposal(paymentIdx).status.__kind, 'Approved');

    // At +59s since config approval (1s short of the old 60s lock), neither config nor payment can execute.
    advance(f.svm, { secs: 29n });
    await assert.rejects(
      f.configBuilders.execute({ multisig: f.multisig, index: configIdx, member: owner.publicKey.toBase58() }),
      /Simulation failed|TimeLockNotReleased/,
    );
    await assert.rejects(
      f.writeBuilders.execute({ multisig: f.multisig, index: paymentIdx, member: owner.publicKey.toBase58() }),
      /Time lock not released|TimeLockNotReleased/,
    );
    assert.equal(f.svm.getAccount(recipient), null);

    // At +60s, the config change executes and updates timeLock + staleTransactionIndex.
    advance(f.svm, { secs: 1n });
    const afterConfig = await f.executeConfig(owner, configIdx);
    assert.equal(afterConfig.timeLockSec, newDelay);
    assert.equal(f.readMultisig().timeLock, newDelay);
    assert.ok(BigInt(f.readMultisig().staleTransactionIndex.toString()) >= BigInt(paymentIdx));

    // When raised to 90s, the approved payment (approved 30s ago) must still wait 60s more.
    if (newDelay === 90) {
      advance(f.svm, { secs: 59n });
      await assert.rejects(
        f.writeBuilders.execute({ multisig: f.multisig, index: paymentIdx, member: owner.publicKey.toBase58() }),
        /Time lock not released|TimeLockNotReleased/,
      );
      assert.equal(f.svm.getAccount(recipient), null);
      advance(f.svm, { secs: 1n });
    }

    const execPayment = await f.writeBuilders.execute({
      multisig: f.multisig,
      index: paymentIdx,
      member: owner.publicKey.toBase58(),
    });
    submit(f.svm, execPayment, [owner]);
    assert.equal(f.readProposal(paymentIdx).status.__kind, 'Executed');
    assert.equal(f.svm.getAccount(recipient)?.lamports, 1_000_000n);
  });
}

test('LiteSVM nested-vault voting: parent vault casts one child vote via CPI without bypassing either time lock', async () => {
  const svm = makeSvm({ programs: [SQUADS.program] });
  const lead = Keypair.generate();
  const second = Keypair.generate();
  const owner = Keypair.generate();

  const parent = setupMultisig(svm, {
    member: lead,
    threshold: 2,
    timeLock: 60,
    members: [
      { key: lead.publicKey, permissions: ALL },
      { key: second.publicKey, permissions: VOTE_ONLY },
    ],
  });
  const child = setupMultisig(svm, {
    member: owner,
    threshold: 2,
    timeLock: 120,
    members: [
      { key: owner.publicKey, permissions: ALL },
      { key: parent.vaultPda, permissions: VOTE_ONLY },
    ],
  });
  svm.airdrop(second.publicKey, 50_000_000n);
  svm.airdrop(parent.vaultPda, 50_000_000n);
  svm.airdrop(child.vaultPda, 50_000_000n);
  const recipient = Keypair.generate().publicKey;

  const payment = createVaultTransaction(svm, child, [
    SystemProgram.transfer({ fromPubkey: child.vaultPda, toPubkey: recipient, lamports: 1_000_000n }),
  ]);
  requireSuccess(propose(svm, child));
  requireSuccess(approve(svm, child));

  const readChildProposal = () => squads.accounts.Proposal.deserialize(svm.getAccount(payment.proposalPda)!.data)[0];
  const approvedKeys = () => readChildProposal().approved.map(k => k.toBase58()).sort();
  assert.deepEqual(approvedKeys(), [owner.publicKey.toBase58()]);

  // Membership in the parent grants no direct vote on the child.
  const direct = approve(svm, child, payment.idx, lead);
  assert.equal(direct.ok, false);
  assert.ok(direct.logs.some(line => /NotAMember/.test(line)));
  assert.equal(readChildProposal().status.__kind, 'Active');

  // Parent proposes and approves a vault transaction containing child.proposalApprove signed by parent.vaultPda.
  const ballot = squads.instructions.proposalApprove({
    multisigPda: child.multisigPda,
    transactionIndex: payment.idx,
    member: parent.vaultPda,
  });
  const voteTx = createVaultTransaction(svm, parent, [ballot]);
  requireSuccess(propose(svm, parent));
  requireSuccess(approve(svm, parent));
  requireSuccess(approve(svm, parent, voteTx.idx, second));

  // Parent's 60s time lock blocks early vote CPI.
  assertLocked(await executeVaultTx(svm, parent));
  assert.deepEqual(approvedKeys(), [owner.publicKey.toBase58()]);

  advance(svm, { secs: 60n });
  requireSuccess(await executeVaultTx(svm, parent));
  assert.deepEqual(approvedKeys(), [owner.publicKey.toBase58(), parent.vaultPda.toBase58()].sort());
  assert.equal(readChildProposal().status.__kind, 'Approved');
  assert.equal(svm.getAccount(recipient), null);

  // Child's 120s time lock still applies after receiving the nested approval.
  advance(svm, { secs: 119n });
  assertLocked(await executeVaultTx(svm, child));
  assert.equal(svm.getAccount(recipient), null);

  advance(svm, { secs: 1n });
  requireSuccess(await executeVaultTx(svm, child));
  assert.equal(readChildProposal().status.__kind, 'Executed');
  assert.equal(svm.getAccount(recipient)?.lamports, 1_000_000n);
});

test('LiteSVM same-multisig governance lifecycle: member add, threshold bump, stale-index enforcement, spending limit use, and member removal cleanup', async () => {
  const alice = Keypair.generate();
  const bob = Keypair.generate();
  const charlie = Keypair.generate();
  const f = makeGovernanceFixture({ members: [alice, bob], threshold: 2, timeLock: 0 });
  f.svm.airdrop(charlie.publicKey, 500_000_000n);
  const vaultStart = 100_000_000n;
  f.svm.airdrop(f.squad.vaultPda, vaultStart);
  const allowedRecipient = Keypair.generate().publicKey;
  const otherRecipient = Keypair.generate().publicKey;

  // 1. Add member charlie (2-of-2 approval required).
  const addIdx = await f.createConfig(alice, [{
    op: 'addMember',
    newMember: { key: charlie.publicKey.toBase58(), initiate: true, vote: true, execute: true },
  }]);
  assert.equal(f.readProposal(addIdx).status.__kind, 'Active');
  await f.voteConfig(bob, addIdx);
  assert.equal(f.readProposal(addIdx).status.__kind, 'Approved');
  const afterAdd = await f.executeConfig(alice, addIdx);
  assert.equal(afterAdd.members.length, 3);
  assert.equal(afterAdd.threshold, 2);

  // 2. Stage two pre-bump proposals to prove staleTransactionIndex enforcement after threshold bump:
  //    (a) an approved config proposal (setRentCollector), and
  //    (b) an active (1-of-2) vault payment proposal.
  const staleConfigIdx = await f.createConfig(alice, [{ op: 'setRentCollector', newRentCollector: null }]);
  await f.voteConfig(bob, staleConfigIdx);
  assert.equal(f.readProposal(staleConfigIdx).status.__kind, 'Approved');

  const [staleVaultTx] = await f.writeBuilders.createProposal({
    multisig: f.multisig,
    creator: alice.publicKey.toBase58(),
    alsoApprove: true,
    plan: plan(transfer(f.squad.vaultPda, allowedRecipient, 1_000_000n)),
  });
  assert.ok(staleVaultTx);
  submit(f.svm, staleVaultTx, [alice]);
  const staleVaultIdx = staleVaultTx.transactionIndex!;
  assert.equal(f.readProposal(staleVaultIdx).status.__kind, 'Active');

  // 3. Bump threshold 2 -> 3 (advances staleTransactionIndex).
  const bumpIdx = await f.createConfig(alice, [{ op: 'changeThreshold', newThreshold: 3 }]);
  await f.voteConfig(bob, bumpIdx);
  const afterBump = await f.executeConfig(alice, bumpIdx);
  assert.equal(afterBump.threshold, 3);
  assert.ok(BigInt(f.readMultisig().staleTransactionIndex.toString()) >= BigInt(bumpIdx));

  // Verify stale-index enforcement on BOTH staged proposals.
  await assert.rejects(
    f.configBuilders.execute({ multisig: f.multisig, index: staleConfigIdx, member: alice.publicKey.toBase58() }),
    /Stale config/,
  );
  const rawStaleConfig = sendV0(f.svm, alice, [alice], [squads.instructions.configTransactionExecute({
    multisigPda: f.squad.multisigPda,
    member: alice.publicKey,
    transactionIndex: BigInt(staleConfigIdx),
    rentPayer: alice.publicKey,
  })], 'stale_config_execute');
  advance(f.svm);
  assert.equal(rawStaleConfig.ok, false);
  assert.ok(rawStaleConfig.logs.some(line => /Stale|InvalidProposalStatus/.test(line)), rawStaleConfig.logs.join('\n'));

  const staleVote = approve(f.svm, f.squad, BigInt(staleVaultIdx), bob);
  assert.equal(staleVote.ok, false);
  assert.ok(staleVote.logs.some(line => /Stale|ProposalNotActive|InvalidProposalStatus/.test(line)), staleVote.logs.join('\n'));

  // 4. Create a SOL spending limit for charlie (requires all 3 votes at the new threshold = 3).
  const createKey = Keypair.generate().publicKey;
  const spendingLimitPda = f.registerLimitAddress(createKey);
  const addLimitIdx = await f.createConfig(alice, [{
    op: 'addSpendingLimit',
    createKey: createKey.toBase58(),
    vaultIndex: 0,
    mint: 'SOL',
    amount: '10000000',
    period: 'day',
    members: [charlie.publicKey.toBase58()],
    destinations: [allowedRecipient.toBase58()],
  }]);
  await f.voteConfig(bob, addLimitIdx);
  // Still Active after 2 votes because threshold is now 3.
  assert.equal(f.readProposal(addLimitIdx).status.__kind, 'Active');
  await f.voteConfig(charlie, addLimitIdx);
  assert.equal(f.readProposal(addLimitIdx).status.__kind, 'Approved');
  const afterLimit = await f.executeConfig(alice, addLimitIdx);
  assert.equal(afterLimit.spendingLimits.length, 1);
  assert.equal(afterLimit.spendingLimits[0]!.remaining, '10000000');

  // 5. Execute real spendingLimitUse as charlie (no proposal/vote needed):
  //    - 4_000_000n to allowedRecipient succeeds and updates vault + recipient + remaining balance.
  //    - 7_000_000n exceeds remaining 6_000_000n and fails on chain.
  //    - 1_000_000n to an unauthorized destination fails on chain.
  const useOk = sendV0(f.svm, charlie, [charlie], [squads.instructions.spendingLimitUse({
    multisigPda: f.squad.multisigPda,
    member: charlie.publicKey,
    spendingLimit: spendingLimitPda,
    vaultIndex: 0,
    amount: 4_000_000,
    decimals: 9,
    destination: allowedRecipient,
  })], 'spending_limit_use_ok');
  advance(f.svm);
  assert.equal(useOk.ok, true, useOk.logs.join('\n'));
  assert.equal(f.svm.getAccount(allowedRecipient)?.lamports, 4_000_000n);
  assert.equal(f.svm.getAccount(f.squad.vaultPda)?.lamports, vaultStart - 4_000_000n);

  const verifiedLimits = await loadSpendingLimitsVerified(
    f.rpc,
    [f.rpc, f.secondReader],
    f.multisig,
    Number(f.svm.getClock().slot),
  );
  assert.equal(verifiedLimits.length, 1);
  assert.equal(verifiedLimits[0]!.remaining, '6000000');

  const useOverLimit = sendV0(f.svm, charlie, [charlie], [squads.instructions.spendingLimitUse({
    multisigPda: f.squad.multisigPda,
    member: charlie.publicKey,
    spendingLimit: spendingLimitPda,
    vaultIndex: 0,
    amount: 7_000_000,
    decimals: 9,
    destination: allowedRecipient,
  })], 'spending_limit_use_over');
  advance(f.svm);
  assert.equal(useOverLimit.ok, false);
  assert.ok(useOverLimit.logs.some(line => /SpendingLimitExceeded/.test(line)), useOverLimit.logs.join('\n'));

  const useWrongDest = sendV0(f.svm, charlie, [charlie], [squads.instructions.spendingLimitUse({
    multisigPda: f.squad.multisigPda,
    member: charlie.publicKey,
    spendingLimit: spendingLimitPda,
    vaultIndex: 0,
    amount: 1_000_000,
    decimals: 9,
    destination: otherRecipient,
  })], 'spending_limit_use_wrong_dest');
  advance(f.svm);
  assert.equal(useWrongDest.ok, false);
  assert.equal(f.svm.getAccount(otherRecipient), null);
  assert.equal(f.svm.getAccount(allowedRecipient)?.lamports, 4_000_000n);

  // 6. Lower threshold 3 -> 2 and remove charlie atomically; builder auto-bundles RemoveSpendingLimit.
  const removeIdx = await f.createConfig(alice, [
    { op: 'changeThreshold', newThreshold: 2 },
    { op: 'removeMember', oldMember: charlie.publicKey.toBase58() },
  ]);
  await f.voteConfig(bob, removeIdx);
  await f.voteConfig(charlie, removeIdx);
  const afterRemove = await f.executeConfig(alice, removeIdx);
  assert.equal(afterRemove.threshold, 2);
  assert.equal(afterRemove.members.length, 2);
  assert.equal(afterRemove.members.some(m => m.key === charlie.publicKey.toBase58()), false);
  assert.equal(afterRemove.spendingLimits.length, 0);
  assert.equal(f.svm.getAccount(spendingLimitPda), null);

  // Removed member charlie can no longer spend against the closed limit or approve new proposals.
  const useAfterRemove = sendV0(f.svm, charlie, [charlie], [squads.instructions.spendingLimitUse({
    multisigPda: f.squad.multisigPda,
    member: charlie.publicKey,
    spendingLimit: spendingLimitPda,
    vaultIndex: 0,
    amount: 1_000_000,
    decimals: 9,
    destination: allowedRecipient,
  })], 'spending_limit_use_after_remove');
  advance(f.svm);
  assert.equal(useAfterRemove.ok, false);
  assert.equal(f.svm.getAccount(allowedRecipient)?.lamports, 4_000_000n);
});
