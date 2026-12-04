import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PublicKey } from '@solana/web3.js';
import * as squads from '@sqds/multisig';
import {
  advancesNonceFirst,
  checkDurableNonce,
  loadProposals,
  loadSquadron,
  parseWireTransaction,
  scanProposalSignatures,
} from '@opensquadron/squads';
import { proofEntries } from '../../../scripts/verify/files.mjs';
import {
  ENDPOINTS,
  MAX_PRIORITY_FEE_LAMPORTS,
  R2_MULTISIG,
  R2_VAULT,
  RIG,
  SQUADS_PROGRAM_ID,
  attributedDebits,
  checkCap,
  hash,
  nativeInteger,
  transactionKeys,
} from './core.mjs';
import { createSquadsReadClients, finalizedTransaction, save, verified } from './rpc.mjs';

const PROOF_PATH = 'proof/gates/n1.json';
const RECEIPT_PATH = 'tools/gates/n1/receipts/acceptance.json';

const proof = JSON.parse(readFileSync(PROOF_PATH, 'utf8'));
assert.equal(proof.status, 'PASS', proof.failure?.message ?? 'Gate status must be PASS');
assert.equal(proof.task, 'G-N1');
assert.equal(proof.rig, RIG.toBase58());
assert.equal(proof.multisig, R2_MULTISIG.toBase58());
assert.equal(proof.vault, R2_VAULT.toBase58());

// Every recorded acceptance predicate must be true.
assert.ok(proof.acceptance && Object.keys(proof.acceptance).length > 0);
for (const [name, passed] of Object.entries(proof.acceptance)) {
  assert.equal(passed, true, `Acceptance predicate failed: ${name}`);
}

// Spending cap check (0.015 SOL, 0 USDC) and zero vault movement.
checkCap(proof.spent, { sol: 0n, usdc: 0n });
assert.equal(proof.spent.usdc, '0', 'USDC net outflow must be 0');
assert.equal(proof.openItems.pendingTransaction, null, 'No pending transaction may remain');
assert.equal(proof.openItems.nonceAccountClosed, true, 'Nonce account must be closed');
assert.equal(
  proof.finalBalances.r2VaultLamports,
  proof.initialBalances.r2VaultLamports,
  'G-N1 must not move SOL into R2 vault',
);
assert.equal(
  proof.finalBalances.r2VaultUsdcRaw,
  proof.initialBalances.r2VaultUsdcRaw,
  'G-N1 must not move USDC into R2 vault',
);

// Verify every referenced receipt file exists under tools/gates/n1/ and matches its SHA-256.
let receiptCount = 0;
function verifyReceipts(node) {
  if (!node || typeof node !== 'object') return;
  if (typeof node.path === 'string' && typeof node.sha256 === 'string') {
    assert.ok(node.path.startsWith('tools/gates/n1/'), `Unexpected receipt path: ${node.path}`);
    assert.equal(hash(readFileSync(node.path)), node.sha256, `Receipt hash mismatch: ${node.path}`);
    receiptCount++;
  }
  for (const child of Object.values(node)) verifyReceipts(child);
}
verifyReceipts(proof);
assert.ok(receiptCount >= 12, `Expected at least 12 hashed receipts, found ${receiptCount}`);

// Verify all 5 transactions, their simulation receipts, attributed debits, priority fee caps, and net accounting.
const expectedSteps = ['create-nonce', 'create-proposal', 'approve-nonce', 'cancel-proposal', 'close-nonce'];
assert.deepEqual(
  proof.transactions.map((t) => t.step),
  expectedSteps,
);

let sumLamports = 0n;
let sumUsdc = 0n;
let sumFees = 0n;
for (const record of proof.transactions) {
  assert.ok(record.transactionBytes <= 1232, `Packet size exceeded: ${record.step}`);
  assert.ok(
    nativeInteger(record.maxPriorityFeeLamports) <= MAX_PRIORITY_FEE_LAMPORTS,
    `Priority fee exceeded cap on ${record.step}`,
  );
  const sim = JSON.parse(readFileSync(record.simulation.path, 'utf8'));
  assert.equal(sim.value.err, null, `Simulation error recorded on ${record.step}`);
  const tx = JSON.parse(readFileSync(record.transaction.path, 'utf8'));
  assert.equal(tx.meta.err, null, `Transaction error on ${record.step}`);
  const debit = attributedDebits(tx, proof.rig);
  assert.deepEqual(debit, record.attributedRigDebit, `Attributed debit mismatch on ${record.step}`);
  sumLamports += nativeInteger(debit.lamports);
  sumUsdc += nativeInteger(debit.usdcRaw);
  sumFees += nativeInteger(tx.meta.fee);
}
assert.equal(String(sumLamports), proof.spent.sol, 'Sum of attributed SOL debits must equal proof.spent.sol');
assert.equal(String(sumUsdc), proof.spent.usdc, 'Sum of attributed USDC debits must equal proof.spent.usdc');

// Verify nonce account created, advanced, and closed with 100% rent returned.
const nonceRent = nativeInteger(proof.nonceAfterCreate.lamports);
const closeRecord = proof.steps['close-nonce'];
const closeDebit = nativeInteger(closeRecord.attributedRigDebit.lamports);
const closeFee = nativeInteger(closeRecord.feeLamports);
assert.equal(
  closeFee - closeDebit,
  nonceRent,
  'Nonce close must return 100% of nonce account rent to rig',
);
assert.equal(proof.finalNonceState.exists, false, 'Nonce account must be closed');
assert.notEqual(
  proof.nonceBeforeAdvance.nonce,
  proof.nonceAfterAdvance.nonce,
  'Durable nonce value must have advanced on approval',
);

// Verify remaining rent + our fees == net spent SOL.
const proposalResidualRent = proof.remainingAccounts
  .filter((a) => a.address === proof.proposal.transactionPda || a.address === proof.proposal.proposalPda)
  .reduce((acc, a) => acc + nativeInteger(a.lamports), 0n);
assert.equal(
  String(proposalResidualRent + sumFees),
  proof.spent.sol,
  'Net SOL outflow must equal remaining R2 proposal/transaction rent plus our 5 transaction fees',
);

// Verify approve-nonce wire receipt passes `@opensquadron/squads` durable-nonce detection offline.
const approveWire = JSON.parse(readFileSync(proof.steps['approve-nonce'].wireTransaction.path, 'utf8'));
const parsedApprove = parseWireTransaction(approveWire.transaction[0]);
assert.equal(advancesNonceFirst(parsedApprove), true, 'approve-nonce must have AdvanceNonceAccount at ix 0');
assert.equal(
  parsedApprove.recentBlockhash,
  proof.nonceBeforeAdvance.nonce,
  'approve-nonce recentBlockhash must equal pre-advance stored nonce',
);

// Verify authority filter results recorded for every configured endpoint.
assert.equal(proof.authorityFilterWhileOpen.perEndpoint.length, ENDPOINTS.length);
for (const ep of ENDPOINTS) {
  const entry = proof.authorityFilterWhileOpen.perEndpoint.find((r) => r.endpoint === ep);
  assert.ok(entry, `Missing authority filter result for ${ep}`);
  assert.ok(['found', 'empty', 'refused'].includes(entry.status));
}

// Verify every signature annotation conforms to repository-wide `scripts/verify/files.mjs`.
const entries = proofEntries(proof, PROOF_PATH);
const uniqueEntries = [...new Map(entries.map((e) => [e.signature, e])).values()];
assert.equal(uniqueEntries.length, 5, 'Expected exactly 5 unique annotated signatures');

const isLive = process.argv.includes('--live');
let liveChecks = null;
if (isLive) {
  for (const entry of uniqueEntries) {
    const tx = await finalizedTransaction(entry.signature, 'json');
    assert.ok(tx, `Missing finalized tx on mainnet: ${entry.signature}`);
    assert.equal(tx.meta.err, entry.expectedError);
    const keys = transactionKeys(tx);
    const signers = keys.slice(0, tx.transaction.message.header.numRequiredSignatures);
    assert.ok(signers.includes(entry.signer), `Signer missing on ${entry.signature}`);
    assert.ok(keys.includes(entry.programId), `Program missing on ${entry.signature}`);
  }

  // Re-verify on-chain final state on BOTH public RPC endpoints.
  const read = await verified([
    new PublicKey(proof.nonceAccount),
    new PublicKey(proof.proposal.proposalPda),
    new PublicKey(proof.proposal.transactionPda),
  ]);
  assert.equal(read.accounts[0], null, 'Nonce account must still be closed on mainnet');
  assert.ok(read.accounts[1], 'Cancelled R2 Proposal PDA must exist on mainnet');
  const [prop] = squads.accounts.Proposal.deserialize(Buffer.from(read.accounts[1].data, 'base64'));
  assert.equal(prop.status.__kind, 'Cancelled');
  assert.ok(read.accounts[2], 'R2 VaultTransaction PDA must exist on mainnet');
  assert.equal(proof.finalBalances.r2VaultLamports, proof.initialBalances.r2VaultLamports, 'G-N1 must not move SOL into R2 vault');
  assert.equal(proof.finalBalances.r2VaultUsdcRaw, proof.initialBalances.r2VaultUsdcRaw, 'G-N1 must not move USDC into R2 vault');

  // Re-run `@opensquadron/squads` live per-proposal signature scan across BOTH public endpoints.
  const { readRpc, primaryHistory, secondaryHistory } = createSquadsReadClients();
  const snapshot = await loadSquadron(readRpc, R2_MULTISIG.toBase58(), { commitment: 'finalized' });
  const proposals = await loadProposals(readRpc, R2_MULTISIG.toBase58(), {
    commitment: 'finalized',
    limit: 50,
    minContextSlot: snapshot.slot,
  });
  const scanPrimary = await scanProposalSignatures(primaryHistory, proposals);
  const scanSecondary = await scanProposalSignatures(secondaryHistory, proposals);
  const approveSig = proof.steps['approve-nonce'].signature;
  const idx = proof.proposal.transactionIndex;
  assert.ok(
    scanPrimary.hits.some(
      (h) => h.proposalIndex === idx && h.signature === approveSig && h.reason === 'advanceNonceFirst',
    ),
    'Live primary per-proposal signature scan did not flag approve-nonce',
  );
  assert.ok(
    scanSecondary.hits.some(
      (h) => h.proposalIndex === idx && h.signature === approveSig && h.reason === 'advanceNonceFirst',
    ),
    'Live secondary per-proposal signature scan did not flag approve-nonce',
  );
  const h6 = checkDurableNonce(
    snapshot,
    proposals,
    { accounts: { found: [] }, signatures: scanPrimary },
    { now: Date.now(), endpoint: readRpc.endpoint },
  );
  assert.equal(h6.verdict, 'stop');
  assert.equal(h6.code, 'NONCE_USE');
  liveChecks = {
    endpoints: ENDPOINTS,
    verifiedSlots: read.slots,
    nonceClosed: true,
    proposalStatus: 'Cancelled',
    primaryScanFlagged: true,
    secondaryScanFlagged: true,
    h6Verdict: h6.verdict,
    h6Code: h6.code,
  };
}

const receipt = {
  status: 'PASS',
  mode: isLive ? 'live' : 'offline',
  observedAt: new Date().toISOString(),
  instrument: isLive
    ? 'Finalized transactions, dual-RPC account state, and live per-proposal signature scans on both public RPCs plus pinned receipts'
    : 'Pinned receipts, SHA-256 verification, wire decode, and exact accounting checks',
  proof: { path: PROOF_PATH, sha256: hash(readFileSync(PROOF_PATH)) },
  receiptsChecked: receiptCount,
  transactionsChecked: uniqueEntries.length,
  spent: proof.spent,
  acceptance: proof.acceptance,
  ...(liveChecks ? { liveChecks } : {}),
};
const receiptSha = save(RECEIPT_PATH, receipt);
console.log(
  `PASS G-N1 mode=${receipt.mode} txs=${uniqueEntries.length} receipts=${receiptCount} spentLamports=${proof.spent.sol} spentUsdc=${proof.spent.usdc} receiptSha=${receiptSha}`,
);
