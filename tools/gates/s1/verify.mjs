import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ComputeBudgetProgram, PublicKey } from '@solana/web3.js';
import * as squads from '@sqds/multisig';
import { proofEntries } from '../../../scripts/verify/files.mjs';
import {
  HEAP_FRAME_BYTES,
  MAX_PRIORITY_FEE_LAMPORTS,
  PACKET_BYTES,
  R1_MULTISIG,
  R1_USDC_ATA,
  R1_VAULT,
  R1_WSOL_ATA,
  SWAP_AMOUNT_USDC,
  USDC_MINT,
  checkCap,
  hash,
  parseExecutionLogs,
  solBalanceDelta,
  tokenBalanceDelta,
  transactionKeys,
} from './core.mjs';
import { finalizedTransaction, save, verified } from './rpc.mjs';

const file = 'proof/gates/s1.json';
const p = JSON.parse(readFileSync(file, 'utf8'));

assert.equal(p.status, 'PASS', p.failure?.message ?? 'Gate status must be PASS');
assert.ok(Object.values(p.acceptance).every(Boolean), 'All acceptance predicates must pass');
assert.equal(p.openItems.pendingTransaction, null, 'No pending transaction may remain');
assert.equal(p.openItems.unclosedSquadsTransactionIndices.length, 0, 'All gate Squads accounts must be closed');

// Check source proofs (s0.json and rig.json) hashes match committed files
assert.equal(hash(readFileSync(p.jupiter.sourceProof.path)), p.jupiter.sourceProof.sha256);
assert.equal(hash(readFileSync(p.rigProof.path)), p.rigProof.sha256);

// Check spending cap on final total AND on every intermediate step
checkCap(p.spent, { sol: 0n, usdc: 0n });
let runningSol = 0n;
let runningUsdc = 0n;
let totalFees = 0n;
for (const t of p.transactions) {
  assert.ok(BigInt(t.priorityFeeLamports) <= MAX_PRIORITY_FEE_LAMPORTS, `Priority fee cap exceeded on ${t.step}`);
  assert.ok(t.transactionBytes <= PACKET_BYTES, `Packet size exceeded on ${t.step}`);
  const tx = JSON.parse(readFileSync(t.transaction.path, 'utf8'));
  const sim = JSON.parse(readFileSync(t.simulation.path, 'utf8'));
  assert.equal(sim.value.err, null, `Simulation had error on ${t.step}`);
  assert.equal(tx.meta.err, null, `Finalized tx had error on ${t.step}`);
  const rigSol = solBalanceDelta(tx, p.rig);
  assert.equal(String(-rigSol.delta), t.attributedRigDebit.lamports, `Rig SOL debit mismatch on ${t.step}`);
  const rigUsdc = tokenBalanceDelta(tx, p.rig, USDC_MINT.toBase58());
  assert.equal(String(-rigUsdc.delta), t.attributedRigDebit.usdcRaw, `Rig USDC debit mismatch on ${t.step}`);
  runningSol += -rigSol.delta;
  runningUsdc += -rigUsdc.delta;
  totalFees += BigInt(t.feeLamports);
  checkCap({ sol: String(runningSol), usdc: String(runningUsdc) }, { sol: 0n, usdc: 0n });
}
assert.equal(String(runningSol), p.spent.sol, 'Sum of attributed SOL debits must equal proof.spent.sol');
assert.equal(String(runningUsdc), p.spent.usdc, 'Sum of attributed USDC debits must equal proof.spent.usdc');

// Verify exact lamport conservation identity:
// net SOL outflow == total fees + final reclaimed rent added to R1 vault + net SOL swap difference (0 unless AMM rounding dust)
const residualInR1Vault = BigInt(p.remainingOnChain.r1VaultAddedByGateLamports);
const directSolIn = BigInt(p.routes.direct.vaultBalanceDelta.solDelta);
const routedSolIn = BigInt(p.routes.routed.vaultBalanceDelta.solDelta);
const reb1 = p.steps['rebalance-sol-to-usdc'];
const reb2 = p.steps['final-rebalance-sol-to-usdc'];
const rebSolOut =
  (BigInt(reb1.attributedRigDebit.lamports) - BigInt(reb1.feeLamports)) +
  (BigInt(reb2.attributedRigDebit.lamports) - BigInt(reb2.feeLamports));
const netSwapSolDiff = rebSolOut - (directSolIn + routedSolIn);
assert.ok(
  netSwapSolDiff <= 0n && netSwapSolDiff >= -100n,
  `Unexpected net swap SOL discrepancy: ${netSwapSolDiff}`,
);
assert.equal(
  String(totalFees + residualInR1Vault + netSwapSolDiff),
  p.spent.sol,
  'Net SOL outflow must equal total transaction fees plus final reclaimed rent in R1 vault plus any swap dust',
);
assert.equal(p.remainingOnChain.r1VaultUsdcAddedByGateRaw, '0');
assert.equal(p.remainingOnChain.r1WsolAccountExists, false);

// Verify all pinned receipts under tools/gates/s1/
let receipts = 0;
function verifyReceipts(value) {
  if (!value || typeof value !== 'object') return;
  if (value.path && value.sha256 && value.path.startsWith('tools/gates/s1/')) {
    assert.equal(hash(readFileSync(value.path)), value.sha256, `Receipt hash mismatch: ${value.path}`);
    receipts++;
  }
  for (const child of Object.values(value)) verifyReceipts(child);
}
verifyReceipts(p);
assert.ok(receipts > 0, 'Expected pinned receipts');

// Verify all signature entries using repository verifier rules
const entries = proofEntries(p, file);
const unique = [...new Map(entries.map((e) => [e.signature, e])).values()];
assert.ok(unique.length >= 8, `Expected at least 8 unique transactions, saw ${unique.length}`);

// Re-verify direct and routed execute receipts independently
const labelsDoc = JSON.parse(readFileSync(p.programLabelsReceipt.path, 'utf8'));
for (const kind of ['direct', 'routed']) {
  const route = p.routes[kind];
  assert.equal(route.status, 'PASS', `Route ${kind} must pass`);
  assert.ok(['inline', 'lookup_table', 'buffer'].includes(route.path), `Invalid path on ${kind}: ${route.path}`);
  assert.equal(route.heapFrameBytes, HEAP_FRAME_BYTES);
  if (kind === 'direct') assert.equal(route.quote.routeHops, 1, 'Direct route must be 1 hop');
  if (kind === 'routed') assert.ok(route.quote.routeHops >= 2, 'Routed route must be >= 2 hops');

  assert.ok(
    !route.keptInnerInstructions.some(
      (ix) => ix.programId === ComputeBudgetProgram.programId.toBase58(),
    ),
    `ComputeBudget survived in ${kind}`,
  );

  const tx = JSON.parse(readFileSync(route.execute.transaction.path, 'utf8'));
  const usdc = tokenBalanceDelta(tx, R1_VAULT.toBase58(), USDC_MINT.toBase58());
  const sol = solBalanceDelta(tx, R1_VAULT.toBase58());
  assert.equal(usdc.delta, -SWAP_AMOUNT_USDC, `${kind} vault USDC delta must be -2,000,000`);
  assert.equal(String(sol.delta), route.vaultBalanceDelta.solDelta, `${kind} SOL delta mismatch`);
  assert.ok(
    sol.delta >= BigInt(route.quote.otherAmountThreshold),
    `${kind} SOL output ${sol.delta} below quoted minimum ${route.quote.otherAmountThreshold}`,
  );

  const parsed = parseExecutionLogs(
    tx.meta.logMessages ?? [],
    tx.meta.innerInstructions ?? [],
    transactionKeys(tx),
    labelsDoc.labels ?? {},
    route.quote.routePlan,
  );
  assert.equal(parsed.deepestInvokeLevel, route.deepestInvokeLevel, `${kind} invoke depth mismatch`);
  assert.ok(parsed.deepestInvokeLevel >= 3, `${kind} invoke depth unexpectedly shallow`);
  assert.ok(parsed.dexPrograms.length >= (kind === 'routed' ? 2 : 1), `${kind} missing DEX programs`);
  assert.deepEqual(
    parsed.dexPrograms.map((d) => d.programId),
    route.dexPrograms.map((d) => d.programId),
    `${kind} DEX program list mismatch`,
  );
}

assert.ok(p.dexProgramsPassed.length >= 2, 'Expected passed DEX programs recorded');

if (process.argv.includes('--live')) {
  for (const entry of unique) {
    const tx = await finalizedTransaction(entry.signature);
    assert.ok(tx, `Missing finalized tx ${entry.signature}`);
    assert.equal(tx.meta.err, null, `Finalized tx failed ${entry.signature}`);
    const keys = transactionKeys(tx);
    const signers = keys.slice(0, tx.transaction.message.header.numRequiredSignatures);
    assert.ok(signers.includes(entry.signer), `Signer mismatch on ${entry.signature}`);
    assert.ok(keys.includes(entry.programId), `Program missing on ${entry.signature}`);
  }
  const closedPdas = p.vaultTransactionsSummary.flatMap((v) => {
    const idx = BigInt(v.index);
    return [
      squads.getTransactionPda({ multisigPda: R1_MULTISIG, index: idx })[0],
      squads.getProposalPda({ multisigPda: R1_MULTISIG, transactionIndex: idx })[0],
    ];
  });
  const liveCheck = await verified([R1_VAULT, R1_USDC_ATA, R1_WSOL_ATA, ...closedPdas]);
  assert.equal(liveCheck.accounts[2], null, 'R1 wSOL ATA must be closed on chain');
  for (let i = 0; i < closedPdas.length; i++) {
    assert.equal(liveCheck.accounts[3 + i], null, `Squads PDA ${closedPdas[i].toBase58()} must be closed`);
  }
}

const receipt = {
  status: 'PASS',
  instrument: process.argv.includes('--live')
    ? 'Finalized transactions at both public RPCs plus pinned receipts and log/balance re-verification'
    : 'Pinned receipts, exact balance/cap identities, and execution log re-verification',
  proof: { path: file, sha256: hash(readFileSync(file)) },
  receipts,
  transactions: unique.length,
  dexProgramsPassed: p.dexProgramsPassed,
  acceptance: p.acceptance,
};
save('tools/gates/s1/receipts/acceptance.json', receipt);
console.log(
  `PASS mode=${process.argv.includes('--live') ? 'live' : 'offline'} txs=${unique.length} receipts=${receipts} dexes=${p.dexProgramsPassed.map((d) => d.label).join(',')}`,
);
