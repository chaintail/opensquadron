import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PublicKey } from '@solana/web3.js';
import { proofEntries } from '../../../scripts/verify/files.mjs';
import {
  RIG, TEST_AGENT, R2_MULTISIG, R2_VAULT, R2_USDC_ATA, SQUADS_PROGRAM_ID,
  MAX_PRIORITY_FEE_LAMPORTS, PACKET_LIMIT, UNAUTHORIZED_CODE, CONSTRAINT_SEEDS_CODE,
  hash, nativeInteger, checkCap, expectedCustomError, isSameError, hasProgramErrorInLogs,
  transactionKeys, attributedDebit, assertR2Multisig, tokenAccountAmount,
} from './core.mjs';
import { verified, finalizedTransaction, save } from './rpc.mjs';

const PROOF_FILE = 'proof/gates/ag1.json';
const proof = JSON.parse(readFileSync(PROOF_FILE, 'utf8'));

assert.equal(proof.format, 'opensquadron-ag1-v1');
assert.equal(proof.status, 'PASS', proof.failure?.message);
assert.ok(Object.values(proof.acceptance).every(Boolean), 'All acceptance predicates must pass');
assert.equal(proof.openItems.pendingStep, null);
assert.equal(proof.openItems.pendingRace, false);

checkCap(proof.spent, { sol: 0n, usdc: 0n });
assert.equal(proof.spent.usdc, '0');
assert.equal(proof.finalBalances.r2VaultLamports, '0');
assert.equal(proof.finalBalances.r2VaultUsdcRaw, '0');
assert.equal(proof.finalBalances.testAgentLamports, proof.initialBalances.testAgentLamports);
assert.equal(proof.agentSpent.sol, '0');

// Verify SHA-256 of every pinned receipt file referenced by the proof.
let receiptCount = 0;
function checkReceipts(value) {
  if (!value || typeof value !== 'object') return;
  if (value.path && value.sha256) {
    assert.ok(value.path.startsWith('tools/gates/ag1/'), `Unexpected receipt path: ${value.path}`);
    assert.equal(hash(readFileSync(value.path)), value.sha256, `Receipt hash mismatch: ${value.path}`);
    receiptCount++;
  }
  for (const child of Object.values(value)) checkReceipts(child);
}
checkReceipts(proof);
assert(receiptCount >= 18, `Expected at least 18 hashed receipts, found ${receiptCount}`);

// Verify annotated signature records parse cleanly under the repository proof verifier.
const entries = proofEntries(proof, PROOF_FILE);
const unique = [...new Map(entries.map(e => [e.signature, e])).values()];
assert.equal(unique.length, proof.transactions.length);

// Verify initial create, four Unauthorized refusals, race winner/loser/retry, and cleanup.
assert.equal(proof.steps['create-initial'].expectedError, null);
assert.equal(proof.steps['create-initial'].signer, TEST_AGENT.toBase58());
assert.equal(proof.initial.verifiedAfterRefusals.proposal.status, 'Active');
assert.deepEqual(proof.initial.verifiedAfterRefusals.proposal.approved, []);
assert.deepEqual(proof.initial.verifiedAfterRefusals.proposal.rejected, []);
assert.deepEqual(proof.initial.verifiedAfterRefusals.proposal.cancelled, []);

for (const label of ['refuse-approve', 'refuse-reject', 'refuse-cancel', 'refuse-execute']) {
  const step = proof.steps[label];
  assert(step, `Missing step ${label}`);
  assert.equal(step.signer, TEST_AGENT.toBase58());
  assert.equal(step.expectedErrorName, 'Unauthorized');
  assert(isSameError(step.expectedError, expectedCustomError(2, UNAUTHORIZED_CODE)));
  const sim = JSON.parse(readFileSync(step.simulation.path, 'utf8'));
  assert(isSameError(sim.value.err, expectedCustomError(2, UNAUTHORIZED_CODE)));
  assert(hasProgramErrorInLogs(sim.value.logs, SQUADS_PROGRAM_ID.toBase58(), 'Unauthorized', UNAUTHORIZED_CODE));
}

const winner = proof.steps[proof.race.winnerStep];
const loser = proof.steps[proof.race.loserStep];
const retry = proof.steps['race-retry'];
assert(winner && loser && retry, 'Missing race steps');
assert.equal(winner.expectedError, null);
assert.equal(loser.expectedErrorName, 'ConstraintSeeds');
assert(isSameError(loser.expectedError, expectedCustomError(2, CONSTRAINT_SEEDS_CODE)));
assert.equal(retry.expectedError, null);
assert.notEqual(proof.race.retryPlan.rederivedAddresses.transactionPda, proof.race.contestedAddresses.transactionPda);
assert.notEqual(proof.race.retryPlan.rederivedAddresses.proposalPda, proof.race.contestedAddresses.proposalPda);
assert.notEqual(proof.race.retryPlan.rederivedAddresses.ephemeralSignerPda, proof.race.contestedAddresses.ephemeralSignerPda);

// Verify every transaction receipt, debit attribution, priority fee cap, packet size, and exact lamport conservation.
let sumRigLamports = 0n;
let sumRigUsdc = 0n;
let sumAgentLamports = 0n;
let sumFees = 0n;

for (const step of proof.transactions) {
  assert(step.transactionBytes <= PACKET_LIMIT, `${step.step}: exceeds packet limit`);
  assert(nativeInteger(step.priorityFeeLamports) <= MAX_PRIORITY_FEE_LAMPORTS, `${step.step}: priority fee exceeds cap`);
  const tx = JSON.parse(readFileSync(step.transaction.path, 'utf8'));
  assert(isSameError(tx.meta.err, step.expectedError), `${step.step}: tx meta.err mismatch`);
  if (step.expectedErrorName) {
    assert(hasProgramErrorInLogs(tx.meta.logMessages, step.programId, step.expectedErrorName), `${step.step}: error name missing in tx logs`);
  }
  const rigDebit = attributedDebit(tx, RIG.toBase58());
  const agentDebit = attributedDebit(tx, TEST_AGENT.toBase58());
  assert.equal(rigDebit.lamports.toString(), step.attributedRigDebit.lamports, `${step.step}: rig lamports mismatch`);
  assert.equal(rigDebit.usdcRaw.toString(), step.attributedRigDebit.usdcRaw, `${step.step}: rig usdc mismatch`);
  assert.equal(agentDebit.lamports.toString(), step.attributedAgentDebit.lamports, `${step.step}: agent lamports mismatch`);
  sumRigLamports += rigDebit.lamports;
  sumRigUsdc += rigDebit.usdcRaw;
  sumAgentLamports += agentDebit.lamports;
  sumFees += nativeInteger(step.feeLamports);
}

assert.equal(sumRigLamports.toString(), proof.spent.sol, 'Attributed rig SOL sum mismatch');
assert.equal(sumRigUsdc.toString(), proof.spent.usdc, 'Attributed rig USDC sum mismatch');
assert.equal(sumAgentLamports.toString(), proof.agentSpent.sol, 'Attributed agent SOL sum mismatch');

const remainingRent = proof.remainingCreatedAccounts.reduce((acc, a) => acc + nativeInteger(a.lamports), 0n);
assert.equal((remainingRent + sumFees).toString(), (sumRigLamports + sumAgentLamports).toString(), 'Exact lamport conservation failed');

const live = process.argv.includes('--live');
if (live) {
  for (const entry of unique) {
    const tx = await finalizedTransaction(entry.signature);
    assert(tx, `Missing finalized transaction on chain: ${entry.signature}`);
    assert(isSameError(tx.meta.err, entry.expectedError), `Live meta.err mismatch for ${entry.signature}`);
    const keys = transactionKeys(tx);
    const signers = keys.slice(0, tx.transaction.message.header.numRequiredSignatures);
    assert(signers.includes(entry.signer), `Live signer missing for ${entry.signature}`);
    assert(keys.includes(entry.programId), `Live program missing for ${entry.signature}`);
    if (entry.expectedErrorName) {
      assert(hasProgramErrorInLogs(tx.meta.logMessages, entry.programId, entry.expectedErrorName), `Live log error name missing for ${entry.signature}`);
    }
  }
  const sweepAddrs = proof.remainingCreatedAccounts.map(a => new PublicKey(a.address));
  const closedAddrs = proof.cleanup.closedPdas.map(a => new PublicKey(a));
  const read = await verified([R2_MULTISIG, R2_VAULT, R2_USDC_ATA, TEST_AGENT, ...sweepAddrs, ...closedAddrs]);
  const liveR2 = assertR2Multisig(read.accounts[0]);
  assert(liveR2.members.some(m => m.key === TEST_AGENT.toBase58() && m.permissionsMask === 1));
  assert.equal(read.accounts[1], null, 'R2 vault must have 0 lamports');
  assert.equal(tokenAccountAmount(read.accounts[2]), 0n, 'R2 USDC ATA must hold 0 USDC');
  assert.equal(read.accounts[3]?.lamports, proof.initialBalances.testAgentLamports, 'test-agent float mismatch');
  assert.equal(read.accounts[4]?.lamports, proof.remainingCreatedAccounts[0].lamports);
  assert.equal(read.accounts[5]?.lamports, proof.remainingCreatedAccounts[1].lamports);
  assert(read.accounts.slice(6).every(a => a === null), 'Closed test PDAs must remain absent on chain');
}

const receipt = {
  status: 'PASS',
  instrument: live ? 'Finalized transactions and account state at both public RPCs plus pinned receipts' : 'Pinned receipts and exact accounting verification',
  proof: { path: PROOF_FILE, sha256: hash(readFileSync(PROOF_FILE)) },
  receipts: receiptCount,
  transactions: unique.length,
  spent: proof.spent,
  agentSpent: proof.agentSpent,
  remainingRentLamports: remainingRent.toString(),
  totalFeesLamports: sumFees.toString(),
  acceptance: proof.acceptance,
};
save('tools/gates/ag1/receipts/acceptance.json', receipt);
console.log(JSON.stringify(receipt, null, 2));
