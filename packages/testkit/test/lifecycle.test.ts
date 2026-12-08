import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Keypair, PublicKey, SystemProgram, TransactionInstruction } from '@solana/web3.js';
import * as multisig from '@sqds/multisig';
import {
  ATA, JUP, PERC, SQUADS, TOKEN, advance, approve, createVaultTransaction, execute, fixtureManifest,
  fundVaultUsdc, loadSnapshot, makeSvm, propose, readFixture, requireSuccess, runVaultTx, sendV0,
  setupMultisig, skipWithoutJupiter, systemTransferData, tokenAmount, verifyFixtures,
} from '../src/index.ts';
import { jupiterRequest } from '../support/jupiter.ts';

function transfer(from: PublicKey, to: PublicKey, lamports: bigint): TransactionInstruction {
  return new TransactionInstruction({ programId: SystemProgram.programId, data: systemTransferData(lamports), keys: [
    { pubkey: from, isSigner: true, isWritable: true }, { pubkey: to, isSigner: false, isWritable: true },
  ] });
}

test('all seven artifacts match the pinned bytes and feature set', () => {
  assert.equal(verifyFixtures().files, 7);
  assert.equal(fixtureManifest.runtime, 'litesvm@1.6.3');
  assert.throws(() => readFixture('../package.json'), /Unpinned/);
  const svm = makeSvm();
  assert.equal(svm.featuresDeactivated, 31);
  assert.equal(svm.getClock().slot, BigInt(loadSnapshot('jupiter').slot) + 1n);
  assert.equal(svm.getClock().unixTimestamp, BigInt(loadSnapshot('jupiter').blockTime) + 1n);
  assert.equal(svm.inner.getSigverify(), true);
  assert.throws(() => advance(svm, { secs: -1n }), /backwards/);
});

test('Percolator SBPF v3 core and matcher load with the recorded mainnet state', () => {
  const svm = makeSvm({ snapshot: 'percolator' });
  for (const program of [SQUADS.program, PERC.core, PERC.matcher]) assert.equal(svm.getAccount(program)?.executable, true);
  for (const account of [PERC.dex, PERC.btcMarket, PERC.ethMarket, PERC.lpPortfolio]) assert.ok(svm.getAccount(account));
  assert.equal(setupMultisig(svm).create.ok, true);
});

test('create, propose, approve and execute persist the real Squads lifecycle', async () => {
  const svm = makeSvm();
  const squad = setupMultisig(svm);
  svm.airdrop(squad.vaultPda, 100_000_000n);
  const recipient = Keypair.generate().publicKey;
  const tx = createVaultTransaction(svm, squad, [transfer(squad.vaultPda, recipient, 1_000_000n)]);
  assert.ok(svm.getAccount(tx.transactionPda)?.owner.equals(SQUADS.program));
  assert.equal(squad.index, 1n);
  requireSuccess(propose(svm, squad));
  const readProposal = () => multisig.accounts.Proposal.fromAccountInfo({ ...svm.getAccount(tx.proposalPda)!, lamports: 0 })[0];
  assert.equal(readProposal().status.__kind, 'Active');
  requireSuccess(approve(svm, squad));
  assert.equal(readProposal().status.__kind, 'Approved');
  const result = requireSuccess(await execute(svm, squad));
  assert.equal(readProposal().status.__kind, 'Executed');
  assert.equal(svm.getAccount(recipient)?.lamports, 1_000_000n);
  assert.equal(svm.getAccount(squad.vaultPda)?.lamports, 99_000_000n);
  assert.ok(result.logs.includes('Program log: Instruction: VaultTransactionExecute'));
});

test('Jupiter increase executes through Squads at invoke depth 4 and escrows exact USDC', { skip: skipWithoutJupiter }, async context => {
  const svm = makeSvm();
  const squad = setupMultisig(svm);
  const vaultAta = fundVaultUsdc(svm, squad, 11_000_000n);
  const request = jupiterRequest(squad.vaultPda, vaultAta, 1n);
  const result = await runVaultTx(svm, squad, [request.instruction], { cuLimit: 300_000 });
  for (const step of Object.values(result.steps)) { assert.equal(step.ok, true); assert.ok(step.size <= 1232); }
  const execution = result.steps.execute;
  assert.equal(execution.maxDepth, 4);
  const jupiter = execution.calls.find(call => call.program === JUP.program.toBase58() && call.depth === 2);
  assert.equal(jupiter?.root, SQUADS.program.toBase58());
  assert.equal(jupiter?.parent, SQUADS.program.toBase58());
  assert.equal(jupiter?.maxDepth, 4);
  assert.equal(jupiter?.ok, true);
  assert.ok(execution.calls.some(call => call.program === ATA.toBase58() && call.depth === 3));
  assert.ok(execution.calls.some(call => call.depth === 4 && call.parent === ATA.toBase58() && (call.program === TOKEN.toBase58() || call.program === SystemProgram.programId.toBase58())));
  assert.ok(execution.logs.includes('Program log: Instruction: CreateIncreasePositionMarketRequest'));
  assert.equal(tokenAmount(svm, vaultAta), 1_000_000n);
  assert.equal(tokenAmount(svm, request.escrow), 10_000_000n);
  assert.ok(svm.getAccount(request.request)?.owner.equals(JUP.program));
  const position = svm.getAccount(request.position)!;
  assert.ok(position.owner.equals(JUP.program));
  assert.ok(new PublicKey(position.data.subarray(8, 40)).equals(squad.vaultPda));
  assert.equal(position.data[152], 2);
  assert.equal(position.data.readBigUInt64LE(161), 0n, 'a request is not a keeper fill');
  context.diagnostic(`F07_PROOF ${JSON.stringify({
    instrument: 'LiteSVM runtime invocation logs and post-execution account bytes',
    maxInvokeDepth: execution.maxDepth, jupiterInvokeDepth: jupiter.depth, jupiterSubtreeDepth: jupiter.maxDepth,
    executeBytes: execution.size, unitsConsumed: execution.unitsConsumed.toString(),
    vaultUsdc: tokenAmount(svm, vaultAta)!.toString(), escrowUsdc: tokenAmount(svm, request.escrow)!.toString(),
    positionOwnerMatchesVault: new PublicKey(position.data.subarray(8, 40)).equals(squad.vaultPda),
    positionSizeUsd: position.data.readBigUInt64LE(161).toString(),
    stages: Object.keys(result.steps),
  })}`);

  // The recorded binary refuses a close before a keeper fill; the failed execute must roll back.
  const close = jupiterRequest(squad.vaultPda, vaultAta, 2n, 'decrease');
  const closeTx = createVaultTransaction(svm, squad, [close.instruction]);
  requireSuccess(propose(svm, squad));
  requireSuccess(approve(svm, squad));
  const rejected = await execute(svm, squad);
  assert.equal(rejected.ok, false);
  assert.ok(rejected.logs.some(line => /Error Number: 6015/.test(line)));
  assert.equal(svm.getAccount(close.request), null);
  assert.equal(tokenAmount(svm, vaultAta), 1_000_000n);
  const proposal = svm.getAccount(closeTx.proposalPda)!;
  assert.equal(multisig.accounts.Proposal.fromAccountInfo({ ...proposal, lamports: 0 })[0].status.__kind, 'Approved');
});

test('execute respects the real Squads time lock and succeeds after advancing the local clock', async () => {
  const svm = makeSvm();
  const squad = setupMultisig(svm, { timeLock: 60 });
  svm.airdrop(squad.vaultPda, 100_000_000n);
  const recipient = Keypair.generate().publicKey;
  createVaultTransaction(svm, squad, [transfer(squad.vaultPda, recipient, 1_000_000n)]);
  requireSuccess(propose(svm, squad));
  requireSuccess(approve(svm, squad));
  const locked = await execute(svm, squad);
  assert.equal(locked.ok, false);
  assert.ok(locked.logs.some(line => /TimeLockNotReleased/.test(line)));
  assert.equal(svm.getAccount(recipient), null);
  advance(svm, { secs: 60n });
  requireSuccess(await execute(svm, squad));
  assert.equal(svm.getAccount(recipient)?.lamports, 1_000_000n);
});

test('a failed approval stops the lifecycle before execution', async () => {
  const svm = makeSvm();
  const member = Keypair.generate();
  const squad = setupMultisig(svm, { member, members: [
    { key: member.publicKey, permissions: multisig.types.Permissions.fromPermissions([multisig.types.Permission.Initiate]) },
    { key: Keypair.generate().publicKey, permissions: multisig.types.Permissions.all() },
  ] });
  const recipient = Keypair.generate().publicKey;
  await assert.rejects(runVaultTx(svm, squad, [transfer(squad.vaultPda, recipient, 1n)]), /proposal_approve/);
  assert.equal(svm.getAccount(recipient), null);
});

test('SVM accounts and token balances preserve u64 amounts above the safe numeric range', () => {
  const svm = makeSvm();
  const squad = setupMultisig(svm);
  const amount = 9_007_199_254_740_993n;
  const account = Keypair.generate().publicKey;
  svm.setAccount(account, { lamports: amount, owner: SystemProgram.programId, data: Buffer.alloc(0), executable: false });
  assert.equal(svm.getAccount(account)?.lamports, amount);
  const ata = fundVaultUsdc(svm, squad, amount);
  assert.equal(tokenAmount(svm, ata), amount);
  assert.throws(() => fundVaultUsdc(svm, squad, 1n << 64n), /u64/);
});

test('packet guard refuses an oversized transaction without executing it', () => {
  const svm = makeSvm();
  const squad = setupMultisig(svm);
  const instruction = new TransactionInstruction({ programId: SQUADS.program, keys: [], data: Buffer.alloc(1300) });
  const result = sendV0(svm, squad.member, [squad.member], [instruction]);
  assert.equal(result.ok, false);
  assert.match(result.error!, /too large/);
  assert.equal(result.logs.length, 0);
});
