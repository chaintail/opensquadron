import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { AddressLookupTableAccount, PublicKey, SystemProgram } from '@solana/web3.js';
import * as squads from '@sqds/multisig';
import { SimulationCheckSchema } from '@opensquadron/contracts';
import { proofEntries } from '../../../scripts/verify/files.mjs';
import {
  ALT_DEST_ADDRESS,
  ALT_DEST_INDEX,
  ALT_SYSTEM_PROGRAM_INDEX,
  ENDPOINTS,
  FROZEN_ALT,
  MAX_PRIORITY_FEE_LAMPORTS,
  R1_MULTISIG,
  R1_VAULT,
  RIG,
  SQUADS_PROGRAM_ID,
  TRANSFER_LAMPORTS,
  checkCap,
  hash,
  nativeInteger,
  parseTimeLockNotReleased,
  transactionKeys,
} from './core.mjs';
import { finalizedTransaction, save, verified } from './rpc.mjs';

const FILE = 'proof/gates/sim.json';
const p = JSON.parse(readFileSync(FILE, 'utf8'));

assert.equal(p.format, 'opensquadron-sim-v1');
assert.equal(p.status, 'PASS', p.failure?.message ?? 'Proof status is not PASS');
assert.equal(p.rig, RIG.toBase58());
assert.equal(p.r1.multisig, R1_MULTISIG.toBase58());
assert.equal(p.r1.vault, R1_VAULT.toBase58());
assert.ok(Object.values(p.acceptance).every(Boolean), 'All acceptance predicates must pass');
assert.equal(p.openItems.pendingTransaction, null);
assert.equal(p.openItems.unclosedAccounts.length, 0);

// Spending cap & fee reconciliation.
checkCap(p.spent, { sol: 0n, usdc: 0n });
assert.equal(p.spent.usdc, '0');
assert.equal(p.netVaultDeltaLamports, '0');
let summedDebit = 0n;
let summedFees = 0n;
for (const t of p.transactions) {
  assert.ok(BigInt(t.priorityFeeLamports) <= MAX_PRIORITY_FEE_LAMPORTS);
  assert.ok(t.transactionBytes <= 1232);
  const tx = JSON.parse(readFileSync(t.transaction.path, 'utf8'));
  const keys = transactionKeys(tx);
  const rigIdx = keys.indexOf(p.rig);
  assert.ok(rigIdx >= 0);
  const debit = nativeInteger(tx.meta.preBalances[rigIdx]) - nativeInteger(tx.meta.postBalances[rigIdx]);
  assert.equal(debit.toString(), t.attributedRigDebit.lamports);
  assert.equal(tx.meta.err, null);
  const sim = JSON.parse(readFileSync(t.simulation.path, 'utf8'));
  assert.equal(sim.value.err, null);
  summedDebit += debit;
  summedFees += BigInt(t.feeLamports);
}
assert.equal(summedDebit.toString(), p.spent.sol, 'Sum of attributed rig debits must equal spent.sol');
assert.equal(summedFees.toString(), p.spent.sol, 'With 0 net vault delta and all accounts closed, net SOL outflow must equal transaction fees');

// Verify every receipt SHA-256 under tools/gates/sim-rpc/.
let receiptCount = 0;
function verifyReceipts(value) {
  if (!value || typeof value !== 'object') return;
  if (typeof value.path === 'string' && typeof value.sha256 === 'string') {
    assert.ok(value.path.startsWith('tools/gates/sim-rpc/'), `Unexpected receipt path: ${value.path}`);
    assert.equal(hash(readFileSync(value.path)), value.sha256, `Receipt hash mismatch: ${value.path}`);
    receiptCount++;
  }
  for (const child of Object.values(value)) verifyReceipts(child);
}
verifyReceipts(p);
assert.ok(receiptCount >= 10, `Expected at least 10 pinned receipts, got ${receiptCount}`);

// Verify proof signature annotations conform to scripts/verify/files.mjs.
const entries = proofEntries(p, FILE);
const unique = [...new Map(entries.map(e => [e.signature, e])).values()];
assert.equal(unique.length, p.transactions.length);

// Verify (a), (b), (c) per public RPC endpoint against pinned receipts.
for (const ep of ENDPOINTS) {
  const a = p.cases.a.endpoints[ep];
  assert.ok(a, `Missing case (a) for ${ep}`);
  assert.equal(a.err, null);
  assert.equal(a.diff.expectedLamports, TRANSFER_LAMPORTS.toString());
  assert.equal(a.diff.exactMatch, true);
  assert.equal(a.baselineStable, true);
  SimulationCheckSchema.parse({
    scope: a.decodeCheck.scope,
    verdict: a.decodeCheck.verdict,
    ...(a.decodeCheck.reason ? { reason: a.decodeCheck.reason } : {}),
    ...(a.decodeCheck.error ? { error: a.decodeCheck.error } : {}),
    ...(a.decodeCheck.unitsConsumed !== null ? { unitsConsumed: a.decodeCheck.unitsConsumed } : {}),
    diffs: a.decodeCheck.diffs,
  });
  const aRaw = JSON.parse(readFileSync(a.receipt.path, 'utf8'));
  assert.equal(aRaw.sim.value.err, null);

  const b = p.cases.b.endpoints[ep];
  assert.ok(b, `Missing case (b) for ${ep}`);
  assert.equal(b.err, null);
  assert.equal(b.diff.exactMatch, true);
  assert.equal(b.baselineStable, true);
  assert.equal(b.controlUnhoisted.rejected, true);
  const bRaw = JSON.parse(readFileSync(b.receipt.path, 'utf8'));
  assert.equal(bRaw.sim.value.err, null);
  const bCtrlRaw = JSON.parse(readFileSync(b.controlUnhoisted.receipt.path, 'utf8'));
  assert.ok(bCtrlRaw.error || bCtrlRaw.result?.value?.err);

  const cBefore = p.cases.c.beforeTimeLock[ep];
  assert.ok(cBefore, `Missing case (c) beforeTimeLock for ${ep}`);
  assert.equal(cBefore.timeLockCheck.matched, true);
  assert.equal(cBefore.decodeCheck.verdict, 'unconfirmed');
  assert.equal(cBefore.decodeCheck.reason, 'locked');
  const cBeforeRaw = JSON.parse(readFileSync(cBefore.receipt.path, 'utf8'));
  assert.equal(parseTimeLockNotReleased(cBeforeRaw.sim.value).matched, true);

  const cAfter = p.cases.c.afterTimeLock[ep];
  assert.ok(cAfter, `Missing case (c) afterTimeLock for ${ep}`);
  assert.equal(cAfter.err, null);
  assert.equal(cAfter.diff.exactMatch, true);
  assert.equal(cAfter.baselineStable, true);
  const cAfterRaw = JSON.parse(readFileSync(cAfter.receipt.path, 'utf8'));
  assert.equal(cAfterRaw.sim.value.err, null);
}

assert.equal(p.finalR1.threshold, 1);
assert.equal(p.finalR1.timeLock, 0);
assert.equal(p.finalR1.rentCollector, R1_VAULT.toBase58());
assert.ok(p.closedAccounts.length >= 5);
assert.ok(p.closedAccounts.every(c => c.transactionClosed && c.proposalClosed));

if (process.argv.includes('--live')) {
  for (const entry of unique) {
    const tx = await finalizedTransaction(entry.signature);
    assert.ok(tx, `Missing finalized tx ${entry.signature}`);
    assert.equal(tx.meta.err, null);
    const keys = transactionKeys(tx);
    assert.ok(keys.slice(0, tx.transaction.message.header.numRequiredSignatures).includes(entry.signer));
    assert.ok(keys.includes(entry.programId));
  }
  const checkAddrs = [
    R1_MULTISIG,
    FROZEN_ALT,
    ...p.closedAccounts.flatMap(c => [new PublicKey(c.transactionPda), new PublicKey(c.proposalPda)]),
  ];
  const liveRead = await verified(checkAddrs, 'finalized');
  const r1Raw = liveRead.accounts[0];
  assert.ok(r1Raw && r1Raw.owner === SQUADS_PROGRAM_ID.toBase58());
  const ms = squads.accounts.Multisig.deserialize(Buffer.from(r1Raw.data, 'base64'))[0];
  assert.equal(ms.threshold, 1);
  assert.equal(ms.timeLock, 0);
  assert.equal(ms.rentCollector?.toBase58(), R1_VAULT.toBase58());

  const altState = AddressLookupTableAccount.deserialize(Buffer.from(liveRead.accounts[1].data, 'base64'));
  assert.equal(altState.authority, undefined);
  assert.ok(altState.addresses[ALT_SYSTEM_PROGRAM_INDEX].equals(SystemProgram.programId));
  assert.ok(altState.addresses[ALT_DEST_INDEX].equals(ALT_DEST_ADDRESS));

  for (let i = 2; i < liveRead.accounts.length; i++) {
    assert.equal(liveRead.accounts[i], null, `Account ${checkAddrs[i].toBase58()} should remain closed`);
  }
}

const receipt = {
  status: 'PASS',
  instrument: process.argv.includes('--live')
    ? 'Finalized transactions, R1 config, closed PDAs, and frozen ALT verified on both public RPCs plus pinned receipts'
    : 'Pinned receipts, cap reconciliation, and exact simulation assertions verified offline',
  proof: { path: FILE, sha256: hash(readFileSync(FILE)) },
  receipts: receiptCount,
  transactions: unique.length,
  acceptance: p.acceptance,
};
save('tools/gates/sim-rpc/receipts/acceptance.json', receipt);
console.log(`PASS receipts=${receiptCount} transactions=${unique.length} mode=${process.argv.includes('--live') ? 'live' : 'offline'}`);
