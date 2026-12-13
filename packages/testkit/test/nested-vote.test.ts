import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Keypair, SystemProgram } from '@solana/web3.js';
import * as multisig from '@sqds/multisig';
import { advance, approve, createVaultTransaction, execute, makeSvm, propose, requireSuccess, setupMultisig } from '../src/index.ts';

const all = multisig.types.Permissions.all();
const voteOnly = multisig.types.Permissions.fromPermissions([multisig.types.Permission.Vote]);

test('a vault can cast one member vote after its own approvals without bypassing either time lock', async () => {
  const svm = makeSvm();
  const lead = Keypair.generate(), second = Keypair.generate(), owner = Keypair.generate();
  const parent = setupMultisig(svm, {
    member: lead, threshold: 2, timeLock: 60,
    members: [{ key: lead.publicKey, permissions: all }, { key: second.publicKey, permissions: voteOnly }],
  });
  const child = setupMultisig(svm, {
    member: owner, threshold: 2, timeLock: 120,
    members: [{ key: owner.publicKey, permissions: all }, { key: parent.vaultPda, permissions: voteOnly }],
  });
  svm.airdrop(second.publicKey, 5_000_000n);
  svm.airdrop(parent.vaultPda, 5_000_000n);
  svm.airdrop(child.vaultPda, 10_000_000n);
  const recipient = Keypair.generate().publicKey;

  const payment = createVaultTransaction(svm, child, [
    SystemProgram.transfer({ fromPubkey: child.vaultPda, toPubkey: recipient, lamports: 1_000_000n }),
  ]);
  requireSuccess(propose(svm, child));
  requireSuccess(approve(svm, child));
  const readProposal = () => {
    const raw = svm.getAccount(payment.proposalPda)!;
    return multisig.accounts.Proposal.fromAccountInfo({ ...raw, lamports: 0 })[0];
  };
  const approved = () => readProposal().approved.map(k => k.toBase58()).sort();
  assert.deepEqual(approved(), [owner.publicKey.toBase58()]);
  // Membership in the parent conveys no personal vote on the child.
  const direct = approve(svm, child, payment.idx, lead);
  assert.equal(direct.ok, false);
  assert.ok(direct.logs.some(line => /NotAMember/.test(line)));
  assert.equal(readProposal().status.__kind, 'Active');

  const ballot = multisig.instructions.proposalApprove({
    multisigPda: child.multisigPda, transactionIndex: payment.idx, member: parent.vaultPda,
  });
  const vote = createVaultTransaction(svm, parent, [ballot]);
  requireSuccess(propose(svm, parent));
  requireSuccess(approve(svm, parent));
  requireSuccess(approve(svm, parent, vote.idx, second));
  const tooSoon = await execute(svm, parent);
  assert.equal(tooSoon.ok, false);
  assert.ok(tooSoon.logs.some(line => /TimeLockNotReleased/.test(line)));
  assert.deepEqual(approved(), [owner.publicKey.toBase58()]);

  advance(svm, { secs: 60n });
  requireSuccess(await execute(svm, parent));
  assert.deepEqual(approved(), [owner.publicKey.toBase58(), parent.vaultPda.toBase58()].sort());
  assert.equal(readProposal().status.__kind, 'Approved');
  assert.equal(svm.getAccount(recipient), null);

  advance(svm, { secs: 119n });
  const earlyPayment = await execute(svm, child);
  assert.equal(earlyPayment.ok, false);
  assert.ok(earlyPayment.logs.some(line => /TimeLockNotReleased/.test(line)));
  assert.equal(svm.getAccount(recipient), null);
  advance(svm, { secs: 1n });
  requireSuccess(await execute(svm, child));
  assert.equal(readProposal().status.__kind, 'Executed');
  assert.equal(svm.getAccount(recipient)?.lamports, 1_000_000n);
});
