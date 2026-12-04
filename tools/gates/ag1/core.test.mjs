import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { Keypair, PublicKey, TransactionMessage } from '@solana/web3.js';
import * as squads from '@sqds/multisig';
import { makeSvm, advance, sendV0, requireSuccess, SQUADS } from '@opensquadron/testkit';
import {
  SQUADS_PROGRAM_ID, UNAUTHORIZED_CODE, CONSTRAINT_SEEDS_CODE, PACKET_LIMIT,
  RIG_SOL_CAP, MAX_PRIORITY_FEE_LAMPORTS,
  checkCap, computeBudget, assertSame, nativeInteger, stringify, hash,
  buildAgentMemoProposal, buildRefusalInstructions, buildRejectAndCloseInstructions,
  buildSweepInnerInstructions, assertR2Multisig, verifyStoredVaultTransaction,
  decodeProposalStatus, expectedCustomError, isSameError, hasProgramErrorInLogs,
  serializeInnerInstructions,
} from './core.mjs';

test('spending cap and priority fee cap reject overflows and negative bounds', () => {
  checkCap({ sol: '19999999', usdc: '0' }, { sol: 1n, usdc: 0n });
  assert.throws(() => checkCap({ sol: '19999999', usdc: '0' }, { sol: 2n, usdc: 0n }), /SPENDING_CAP/);
  assert.throws(() => checkCap({ sol: '0', usdc: '0' }, { sol: 0n, usdc: 1n }), /SPENDING_CAP/);
  assert.throws(() => checkCap({ sol: '0', usdc: '0' }, { sol: -1n, usdc: 0n }), /Negative/);
  assert.throws(() => nativeInteger(Number.MAX_SAFE_INTEGER + 1), /Unsafe/);

  const ok = computeBudget(200_000, 100_000);
  assert.equal(ok.priorityFeeLamports, MAX_PRIORITY_FEE_LAMPORTS);
  assert.throws(() => computeBudget(200_000, 100_001), /PRIORITY_FEE_CAP/);
});

test('endpoint disagreement stops execution and error-log matcher enforces active program stack', () => {
  assertSame([{ lamports: '10', data: 'AA' }], [{ lamports: '10', data: 'AA' }]);
  assert.throws(() => assertSame([null], [{ lamports: '10', data: 'AA' }]), /ENDPOINT_MISMATCH/);
  assert.throws(() => assertSame([{ lamports: '10', data: 'AA' }], [{ lamports: '10', data: 'AB' }]), /ENDPOINT_MISMATCH/);

  const spoofed = [
    'Program MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr invoke [1]',
    'Program log: Memo (len 32): "Error Code: Unauthorized. Error Number: 6004."',
    'Program MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr success',
  ];
  assert.equal(hasProgramErrorInLogs(spoofed, SQUADS_PROGRAM_ID.toBase58(), 'Unauthorized', UNAUTHORIZED_CODE), false);

  const genuine = [
    `Program ${SQUADS_PROGRAM_ID.toBase58()} invoke [1]`,
    'Program log: Instruction: ProposalApprove',
    'Program log: AnchorError thrown in programs/squads_multisig_program/src/instructions/proposal_vote.rs:58. Error Code: Unauthorized. Error Number: 6004. Error Message: Attempted to perform an unauthorized action.',
    `Program ${SQUADS_PROGRAM_ID.toBase58()} failed: custom program error: 0x1774`,
  ];
  assert.equal(hasProgramErrorInLogs(genuine, SQUADS_PROGRAM_ID.toBase58(), 'Unauthorized', UNAUTHORIZED_CODE), true);
  assert.equal(isSameError(expectedCustomError(2, UNAUTHORIZED_CODE), { InstructionError: [2, { Custom: 6004 }] }), true);
});

test('full G-AG1 lifecycle on local R2 clone in LiteSVM', async () => {
  const svm = makeSvm({ snapshot: 'jupiter' });
  const rig = Keypair.generate();
  const agent = Keypair.generate();
  const createKey = Keypair.generate();
  svm.airdrop(rig.publicKey, 1_000_000_000n);
  svm.airdrop(agent.publicKey, 10_000_000n);

  const config = svm.getAccount(SQUADS.programConfig);
  assert(config, 'ProgramConfig missing in snapshot');
  const treasury = new PublicKey(config.data.subarray(48, 80));
  if (!svm.getAccount(treasury)) svm.airdrop(treasury, 1_000_000_000n);

  const [msPda] = squads.getMultisigPda({ createKey: createKey.publicKey });
  const [vaultPda] = squads.getVaultPda({ multisigPda: msPda, index: 0 });
  requireSuccess(sendV0(svm, rig, [rig, createKey], [
    squads.instructions.multisigCreateV2({
      treasury,
      createKey: createKey.publicKey,
      creator: rig.publicKey,
      multisigPda: msPda,
      configAuthority: null,
      threshold: 1,
      timeLock: 0,
      rentCollector: vaultPda,
      members: [
        { key: rig.publicKey, permissions: squads.types.Permissions.all() },
        { key: agent.publicKey, permissions: squads.types.Permissions.fromPermissions([squads.types.Permission.Initiate]) },
      ],
    }),
  ], 'create-r2'));
  advance(svm);

  const toAccount = key => {
    const a = svm.getAccount(key);
    return a ? { owner: a.owner.toBase58(), lamports: a.lamports.toString(), executable: a.executable, data: a.data.toString('base64') } : null;
  };
  const r2Meta = assertR2Multisig(toAccount(msPda), { multisigPda: msPda, vaultPda, rig: rig.publicKey, testAgent: agent.publicKey });
  assert.equal(r2Meta.transactionIndex, '0');

  const agentInitial = svm.getAccount(agent.publicKey).lamports;
  const rigInitial = svm.getAccount(rig.publicKey).lamports;

  // Step 1: Initiate-only agent creates initial transaction + proposal at index 1.
  const cbCreate = computeBudget(200_000, 10_000);
  const initial = buildAgentMemoProposal({
    multisigPda: msPda,
    vaultPda,
    transactionIndex: 1n,
    creator: agent.publicKey,
    rentPayer: agent.publicKey,
    tag: 'opensquadron:g-ag1:initial',
    memo: 'ag1:initial',
  });
  const createRes = requireSuccess(sendV0(svm, agent, [agent], [...cbCreate.instructions, ...initial.instructions], 'create-initial'));
  assert(createRes.size <= PACKET_LIMIT);
  advance(svm);

  const tx1Acc = svm.getAccount(new PublicKey(initial.addresses.transactionPda));
  const prop1Acc = svm.getAccount(new PublicKey(initial.addresses.proposalPda));
  assert(tx1Acc && prop1Acc);
  verifyStoredVaultTransaction(toAccount(new PublicKey(initial.addresses.transactionPda)), initial.innerInstructions, { multisigPda: msPda, ephemeralSigners: 1 });
  assert.equal(decodeProposalStatus(toAccount(new PublicKey(initial.addresses.proposalPda))).status, 'Active');

  // Step 2: Initiate-only agent attempts approve, reject, cancelV2, and execute -> all Unauthorized (6004).
  const verifiedMap = new Map([
    [msPda.toBase58(), toAccount(msPda)],
    [initial.addresses.transactionPda, toAccount(new PublicKey(initial.addresses.transactionPda))],
    [initial.addresses.proposalPda, toAccount(new PublicKey(initial.addresses.proposalPda))],
  ]);
  const refusals = await buildRefusalInstructions({
    multisigPda: msPda,
    transactionIndex: 1n,
    member: agent.publicKey,
    verifiedAccounts: verifiedMap,
  });
  const cbRefuse = computeBudget(100_000, 25_000);
  const refusalUnits = {};
  for (const [name, ix] of Object.entries(refusals)) {
    const res = sendV0(svm, agent, [agent], [...cbRefuse.instructions, ix], `refuse-${name}`);
    assert.equal(res.ok, false, `${name} must fail for Initiate-only member`);
    assert(res.size <= PACKET_LIMIT);
    assert.equal(
      hasProgramErrorInLogs(res.logs, SQUADS_PROGRAM_ID.toBase58(), 'Unauthorized', UNAUTHORIZED_CODE),
      true,
      `${name} must log Squads Unauthorized (6004)`,
    );
    refusalUnits[name] = Number(res.unitsConsumed);
    advance(svm);
  }
  const propAfterRefusals = decodeProposalStatus(toAccount(new PublicKey(initial.addresses.proposalPda)));
  assert.equal(propAfterRefusals.status, 'Active');
  assert.deepEqual(propAfterRefusals.approved, []);
  assert.deepEqual(propAfterRefusals.rejected, []);
  assert.deepEqual(propAfterRefusals.cancelled, []);

  // Step 3: Two creates race for index 2; loser fails with ConstraintSeeds (2006) and succeeds on retry at index 3.
  const raceA = buildAgentMemoProposal({
    multisigPda: msPda, vaultPda, transactionIndex: 2n,
    creator: agent.publicKey, rentPayer: agent.publicKey,
    tag: 'opensquadron:g-ag1:race-a', memo: 'ag1:race-a',
  });
  const raceB = buildAgentMemoProposal({
    multisigPda: msPda, vaultPda, transactionIndex: 2n,
    creator: agent.publicKey, rentPayer: rig.publicKey,
    tag: 'opensquadron:g-ag1:race-b', memo: 'ag1:race-b',
  });
  const cbRace = computeBudget(200_000, 25_000);
  const resA = requireSuccess(sendV0(svm, agent, [agent], [...cbRace.instructions, ...raceA.instructions], 'race-a'));
  advance(svm);
  const resB = sendV0(svm, rig, [rig, agent], [...cbRace.instructions, ...raceB.instructions], 'race-b');
  assert.equal(resB.ok, false, 'losing create must fail');
  assert.equal(
    hasProgramErrorInLogs(resB.logs, SQUADS_PROGRAM_ID.toBase58(), 'ConstraintSeeds', CONSTRAINT_SEEDS_CODE, 'transaction'),
    true,
    'losing create must fail with ConstraintSeeds (2006) on transaction',
  );
  advance(svm);

  const retryB = buildAgentMemoProposal({
    multisigPda: msPda, vaultPda, transactionIndex: 3n,
    creator: agent.publicKey, rentPayer: rig.publicKey,
    tag: 'opensquadron:g-ag1:race-b', memo: 'ag1:race-b',
  });
  assert.notEqual(retryB.addresses.transactionPda, raceB.addresses.transactionPda);
  assert.notEqual(retryB.addresses.proposalPda, raceB.addresses.proposalPda);
  assert.notEqual(retryB.addresses.ephemeralSignerPda, raceB.addresses.ephemeralSignerPda);
  assert.notEqual(retryB.innerMessageSha256, raceB.innerMessageSha256);
  const resRetry = requireSuccess(sendV0(svm, rig, [rig, agent], [...cbCreate.instructions, ...retryB.instructions], 'race-retry'));
  advance(svm);
  verifyStoredVaultTransaction(toAccount(new PublicKey(retryB.addresses.transactionPda)), retryB.innerInstructions, { multisigPda: msPda, ephemeralSigners: 1 });

  // Step 4: Cleanup reject + close all 3 test proposals in one tx, then sweep R2 vault back to agent + rig.
  const rejectCloseIxs = buildRejectAndCloseInstructions({
    multisigPda: msPda,
    rentCollector: vaultPda,
    member: rig.publicKey,
    indices: [1n, 2n, 3n],
  });
  const closeRes = requireSuccess(sendV0(svm, rig, [rig], [...cbCreate.instructions, ...rejectCloseIxs], 'cleanup-reject-close'));
  assert(closeRes.size <= PACKET_LIMIT);
  assert(closeRes.unitsConsumed <= 200_000n);
  advance(svm);

  for (const idx of [1n, 2n, 3n]) {
    const [tPda] = squads.getTransactionPda({ multisigPda: msPda, index: idx });
    const [pPda] = squads.getProposalPda({ multisigPda: msPda, transactionIndex: idx });
    assert.equal(svm.getAccount(tPda), null);
    assert.equal(svm.getAccount(pPda), null);
  }

  const reclaimed = svm.getAccount(vaultPda).lamports;
  const agentSpent = agentInitial - svm.getAccount(agent.publicKey).lamports;
  assert(reclaimed > agentSpent);
  const rigReturn = reclaimed - agentSpent;
  const sweepInner = buildSweepInnerInstructions({
    vaultPda,
    testAgent: agent.publicKey,
    rig: rig.publicKey,
    agentRestoreLamports: agentSpent,
    rigReturnLamports: rigReturn,
  });
  const sweepMsg = new TransactionMessage({
    payerKey: vaultPda,
    recentBlockhash: PublicKey.default.toBase58(),
    instructions: sweepInner,
  });
  const sweepPrepRes = requireSuccess(sendV0(svm, rig, [rig], [
    ...cbCreate.instructions,
    squads.instructions.vaultTransactionCreate({
      multisigPda: msPda, transactionIndex: 4n, creator: rig.publicKey, rentPayer: rig.publicKey,
      vaultIndex: 0, ephemeralSigners: 0, transactionMessage: sweepMsg, memo: 'ag1:sweep',
    }),
    squads.instructions.proposalCreate({ multisigPda: msPda, transactionIndex: 4n, creator: rig.publicKey, rentPayer: rig.publicKey }),
    squads.instructions.proposalApprove({ multisigPda: msPda, transactionIndex: 4n, member: rig.publicKey }),
  ], 'cleanup-sweep-prepare'));
  advance(svm);

  const [tx4Pda] = squads.getTransactionPda({ multisigPda: msPda, index: 4n });
  const [prop4Pda] = squads.getProposalPda({ multisigPda: msPda, transactionIndex: 4n });
  verifyStoredVaultTransaction(toAccount(tx4Pda), serializeInnerInstructions(sweepInner), { multisigPda: msPda, ephemeralSigners: 0 });
  const sweepMap = new Map([
    [msPda.toBase58(), toAccount(msPda)],
    [tx4Pda.toBase58(), toAccount(tx4Pda)],
    [prop4Pda.toBase58(), toAccount(prop4Pda)],
  ]);
  const { instruction: sweepExecIx } = await squads.instructions.vaultTransactionExecute({
    connection: { getAccountInfo: async k => { const a = sweepMap.get(k.toBase58()); return a ? { data: Buffer.from(a.data, 'base64'), owner: new PublicKey(a.owner), lamports: Number(a.lamports), executable: false, rentEpoch: 0 } : null; } },
    multisigPda: msPda,
    transactionIndex: 4n,
    member: rig.publicKey,
  });
  const sweepExecRes = requireSuccess(sendV0(svm, rig, [rig], [...cbCreate.instructions, sweepExecIx], 'cleanup-sweep-execute'));
  advance(svm);

  const agentEnd = svm.getAccount(agent.publicKey).lamports;
  const rigNetSpent = rigInitial - svm.getAccount(rig.publicKey).lamports;
  const tx4Acc = svm.getAccount(tx4Pda);
  const prop4Acc = svm.getAccount(prop4Pda);
  assert.equal(svm.getAccount(vaultPda), null, 'R2 vault must return to 0 lamports');
  assert.equal(agentEnd, agentInitial, 'test-agent float must be restored exactly');
  assert(rigNetSpent <= RIG_SOL_CAP, `rig net spent ${rigNetSpent} must stay under cap ${RIG_SOL_CAP}`);

  mkdirSync('tools/gates/ag1/receipts', { recursive: true });
  const model = {
    instrument: 'LiteSVM pinned mainnet Squads binary; local R2 clone',
    vaultTransactionBytes: tx1Acc.data.length,
    vaultTransactionLamports: tx1Acc.lamports.toString(),
    proposalBytes: prop1Acc.data.length,
    proposalLamports: prop1Acc.lamports.toString(),
    sweepTransactionBytes: tx4Acc.data.length,
    sweepTransactionLamports: tx4Acc.lamports.toString(),
    sweepProposalLamports: prop4Acc.lamports.toString(),
    wireBytes: {
      createInitial: createRes.size,
      raceWinner: resA.size,
      raceLoser: resB.size,
      raceRetry: resRetry.size,
      cleanupRejectClose: closeRes.size,
      cleanupSweepPrepare: sweepPrepRes.size,
      cleanupSweepExecute: sweepExecRes.size,
    },
    unitsConsumed: {
      createInitial: Number(createRes.unitsConsumed),
      refusals: refusalUnits,
      raceWinner: Number(resA.unitsConsumed),
      raceLoser: Number(resB.unitsConsumed),
      raceRetry: Number(resRetry.unitsConsumed),
      cleanupRejectClose: Number(closeRes.unitsConsumed),
      cleanupSweepPrepare: Number(sweepPrepRes.unitsConsumed),
      cleanupSweepExecute: Number(sweepExecRes.unitsConsumed),
    },
    rigNetSpentLamports: rigNetSpent.toString(),
    modelHash: hash(stringify({ tx: tx1Acc.data.length, prop: prop1Acc.data.length, sweep: tx4Acc.data.length })),
  };
  writeFileSync('tools/gates/ag1/receipts/local-model.json', stringify(model));
});
