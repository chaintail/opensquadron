import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmdirSync } from 'node:fs';
import { Keypair, PublicKey, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import * as squads from '@sqds/multisig';
import bs58 from 'bs58';
import {
  RIG, TEST_AGENT, R2_MULTISIG, R2_VAULT, R2_USDC_ATA, SQUADS_PROGRAM_ID,
  ENDPOINTS, RIG_SOL_CAP, RIG_USDC_CAP, PACKET_LIMIT,
  UNAUTHORIZED_CODE, CONSTRAINT_SEEDS_CODE,
  hash, nativeInteger, usdcAta, tokenAccountAmount, checkCap, computeBudget,
  buildAgentMemoProposal, buildRefusalInstructions, buildRejectAndCloseInstructions,
  buildSweepInnerInstructions, assertR2Multisig, verifyStoredVaultTransaction,
  decodeProposalStatus, expectedCustomError, isSameError, hasProgramErrorInLogs,
  transactionKeys, attributedDebit, makeVerifiedConnection, serializeInnerInstructions,
  deserializeInnerInstructions,
} from './core.mjs';
import { rpc, verified, save, pause, finalizedTransaction } from './rpc.mjs';
import { preflight } from './preflight.mjs';

const ROOT = 'tools/gates/ag1';
const STATE_PATH = `${ROOT}/state.json`;
const CONFIRMED_PATH = `${ROOT}/confirmed.jsonl`;
const PROOF_PATH = 'proof/gates/ag1.json';
const LOCK_PATH = `${ROOT}/.run-lock`;

const RIG_KEY_PATH = '/home/claude/.secrets/opensquadron/project-wallet.json';
const AGENT_KEY_PATH = '/home/claude/.secrets/opensquadron/test-agent.json';

const mode = process.argv[2] ?? 'run';
if (!['preflight', 'run', 'cleanup'].includes(mode)) {
  throw new Error(`Unknown mode "${mode}"; expected preflight, run, or cleanup`);
}

let state = existsSync(STATE_PATH)
  ? JSON.parse(readFileSync(STATE_PATH, 'utf8'))
  : {
      format: 'opensquadron-ag1-v1',
      task: 'G-AG1',
      network: 'mainnet-beta',
      status: 'INCOMPLETE',
      endpoints: ENDPOINTS,
      rig: RIG.toBase58(),
      testAgent: TEST_AGENT.toBase58(),
      multisig: R2_MULTISIG.toBase58(),
      vault: R2_VAULT.toBase58(),
      usdcTokenAccount: R2_USDC_ATA.toBase58(),
      caps: { rigSol: RIG_SOL_CAP.toString(), rigUsdc: RIG_USDC_CAP.toString() },
      spent: { sol: '0', usdc: '0' },
      agentSpent: { sol: '0' },
      steps: {},
      transactions: [],
      startedAt: new Date().toISOString(),
    };

const persist = () => save(STATE_PATH, state);

function evidence(name, value) {
  const path = `${ROOT}/receipts/${name}.json`;
  const sha256 = save(path, value);
  return { path, sha256 };
}

function loadAuthorizedKey(filePath, expectedPubkey, role) {
  const secret = Uint8Array.from(JSON.parse(readFileSync(filePath, 'utf8')));
  const kp = Keypair.fromSecretKey(secret);
  if (!kp.publicKey.equals(expectedPubkey)) {
    throw new Error(`Key public address mismatch for ${role}`);
  }
  return kp;
}

async function readBalances() {
  const read = await verified([RIG, usdcAta(RIG), TEST_AGENT, R2_VAULT, R2_USDC_ATA]);
  return {
    rigLamports: read.accounts[0]?.lamports ?? '0',
    rigUsdcRaw: tokenAccountAmount(read.accounts[1]).toString(),
    testAgentLamports: read.accounts[2]?.lamports ?? '0',
    r2VaultLamports: read.accounts[3]?.lamports ?? '0',
    r2VaultUsdcRaw: tokenAccountAmount(read.accounts[4]).toString(),
    slots: read.slots,
  };
}

async function readR2() {
  const read = await verified([R2_MULTISIG]);
  return { r2: assertR2Multisig(read.accounts[0]), account: read.accounts[0], slots: read.slots };
}

function annotate(signature, { programId = SQUADS_PROGRAM_ID.toBase58(), signer, expectedError = null, expectedErrorName = null }) {
  return {
    signature,
    programId,
    signer,
    expectedError,
    ...(expectedErrorName ? { expectedErrorName } : {}),
  };
}

async function confirmOne(signature, { wire = null, lastValidBlockHeight = null, allowExpired = false, rebroadcastEndpoints = ENDPOINTS } = {}) {
  const deadline = Date.now() + 180_000;
  let lastBroadcast = Date.now();
  while (Date.now() < deadline) {
    const statuses = await Promise.all(
      ENDPOINTS.map(e => rpc(e, 'getSignatureStatuses', [[signature], { searchTransactionHistory: true }])),
    );
    const values = statuses.map(r => r.value[0]);
    if (values.every(v => v?.confirmationStatus === 'finalized')) {
      const tx = await finalizedTransaction(signature);
      if (tx) return { finalized: true, tx };
    }
    const anyObserved = values.some(v => v !== null);
    if (!anyObserved && wire && Date.now() - lastBroadcast >= 5_000) {
      const heights = await Promise.all(ENDPOINTS.map(e => rpc(e, 'getBlockHeight', [{ commitment: 'confirmed' }])));
      const minHeight = Math.min(...heights);
      if (lastValidBlockHeight !== null && minHeight > lastValidBlockHeight + 5) {
        if (allowExpired) return { finalized: false, expired: true, blockHeights: heights };
        throw new Error(`Signature ${signature} expired at blockHeight=${minHeight} > ${lastValidBlockHeight}`);
      }
      for (const ep of rebroadcastEndpoints) {
        await rpc(ep, 'sendTransaction', [wire, { encoding: 'base64', skipPreflight: true, maxRetries: 0 }], { allowError: true });
      }
      lastBroadcast = Date.now();
    }
    await pause(3_000);
  }
  throw new Error(`Timed out waiting for finalized status on ${signature}`);
}

async function recordFinalized(pending, tx) {
  assert(tx && tx.meta, `Missing finalized tx metadata for ${pending.label}`);
  if (!isSameError(tx.meta.err, pending.expectedError)) {
    throw new Error(
      `${pending.label}: unexpected on-chain error ${JSON.stringify(tx.meta.err)} (expected ${JSON.stringify(pending.expectedError)})`,
    );
  }
  if (pending.expectedErrorName) {
    const matched = hasProgramErrorInLogs(
      tx.meta.logMessages,
      pending.programId,
      pending.expectedErrorName,
      pending.expectedErrorCode ?? null,
      pending.expectedAccountName ?? null,
    );
    if (!matched) {
      throw new Error(`${pending.label}: expected log Error Code: ${pending.expectedErrorName} absent under ${pending.programId}`);
    }
  }
  const rigDebit = attributedDebit(tx, RIG.toBase58());
  const agentDebit = attributedDebit(tx, TEST_AGENT.toBase58());
  const newSpent = {
    sol: (nativeInteger(state.spent.sol) + rigDebit.lamports).toString(),
    usdc: (nativeInteger(state.spent.usdc) + rigDebit.usdcRaw).toString(),
  };
  checkCap(newSpent, { sol: 0n, usdc: 0n });
  const newAgentSpent = {
    sol: (nativeInteger(state.agentSpent.sol) + agentDebit.lamports).toString(),
  };
  const after = await readBalances();
  const keys = transactionKeys(tx);
  const record = {
    ...annotate(pending.signature, {
      programId: pending.programId,
      signer: pending.signer,
      expectedError: pending.expectedError,
      expectedErrorName: pending.expectedErrorName,
    }),
    step: pending.label,
    feePayer: pending.feePayer,
    signers: pending.signers,
    slot: tx.slot,
    blockTime: tx.blockTime,
    feeLamports: nativeInteger(tx.meta.fee).toString(),
    priorityFeeLamports: pending.priorityFeeLamports,
    unitsConsumed: tx.meta.computeUnitsConsumed ?? null,
    accountCount: keys.length,
    transactionBytes: pending.bytes,
    skipPreflight: pending.skipPreflight,
    before: pending.before,
    after,
    attributedRigDebit: {
      lamports: rigDebit.lamports.toString(),
      usdcRaw: rigDebit.usdcRaw.toString(),
    },
    attributedAgentDebit: {
      lamports: agentDebit.lamports.toString(),
    },
    capBefore: pending.capBefore,
    simulation: pending.simulation,
    transaction: evidence(`tx-${pending.label}`, tx),
  };
  state.spent = newSpent;
  state.agentSpent = newAgentSpent;
  state.steps[pending.label] = record;
  state.transactions.push(record);
  appendFileSync(
    CONFIRMED_PATH,
    JSON.stringify({
      step: record.step,
      ...annotate(record.signature, {
        programId: record.programId,
        signer: record.signer,
        expectedError: record.expectedError,
        expectedErrorName: record.expectedErrorName,
      }),
      slot: record.slot,
      feeLamports: record.feeLamports,
      rigDebitLamports: record.attributedRigDebit.lamports,
      agentDebitLamports: record.attributedAgentDebit.lamports,
      at: new Date().toISOString(),
    }) + '\n',
  );
  return record;
}

async function reconcilePending() {
  if (!state.pending) return null;
  const pending = state.pending;
  const result = await confirmOne(pending.signature, {
    wire: pending.wire,
    lastValidBlockHeight: pending.lastValidBlockHeight,
    allowExpired: false,
  });
  const record = await recordFinalized(pending, result.tx);
  delete state.pending;
  persist();
  return record;
}

async function buildAndSimulate({
  label,
  payer,
  signers,
  annotatedSigner,
  instructions,
  units,
  microLamports,
  maxRigSol,
  maxAgentSol,
  expectedSimError = null,
  expectedErrorName = null,
  expectedErrorCode = null,
  expectedAccountName = null,
  block = null,
}) {
  checkCap(state.spent, { sol: maxRigSol, usdc: 0n });
  const before = await readBalances();
  if (payer.publicKey.equals(RIG)) {
    assert(nativeInteger(before.rigLamports) >= maxRigSol, `Rig balance below upper bound ${maxRigSol}`);
  } else if (payer.publicKey.equals(TEST_AGENT)) {
    assert(nativeInteger(before.testAgentLamports) >= maxAgentSol, `Test agent balance below upper bound ${maxAgentSol}`);
  }
  const budget = computeBudget(units, microLamports);
  const recent = block ?? await rpc(ENDPOINTS[0], 'getLatestBlockhash', [{ commitment: 'finalized' }]);
  const message = new TransactionMessage({
    payerKey: payer.publicKey,
    recentBlockhash: recent.value.blockhash,
    instructions: [...budget.instructions, ...instructions],
  }).compileToV0Message();
  const tx = new VersionedTransaction(message);
  tx.sign(signers);
  const bytes = tx.serialize();
  if (bytes.length > PACKET_LIMIT) throw new Error(`${label}: transaction exceeds ${PACKET_LIMIT} bytes (${bytes.length})`);
  const wire = Buffer.from(bytes).toString('base64');
  const signature = bs58.encode(tx.signatures[0]);
  const feeResp = await rpc(ENDPOINTS[0], 'getFeeForMessage', [Buffer.from(message.serialize()).toString('base64'), { commitment: 'finalized' }]);
  assert(feeResp.value !== null, `${label}: getFeeForMessage returned null`);
  const feeLamports = nativeInteger(feeResp.value);
  if (payer.publicKey.equals(RIG)) assert(feeLamports <= maxRigSol, `${label}: fee exceeds maxRigSol`);
  if (payer.publicKey.equals(TEST_AGENT)) assert(feeLamports <= maxAgentSol, `${label}: fee exceeds maxAgentSol`);

  const sim = await rpc(ENDPOINTS[0], 'simulateTransaction', [wire, {
    encoding: 'base64',
    commitment: 'finalized',
    sigVerify: true,
    accounts: { encoding: 'base64', addresses: [RIG.toBase58(), TEST_AGENT.toBase58()] },
  }]);
  const simReceipt = evidence(`simulation-${label}`, sim);
  if (!isSameError(sim.value.err, expectedSimError)) {
    throw new Error(
      `SIMULATION_MISMATCH ${label}: got ${JSON.stringify(sim.value.err)}, expected ${JSON.stringify(expectedSimError)}; logs=${JSON.stringify(sim.value.logs?.slice(-6))}`,
    );
  }
  if (expectedSimError !== null && expectedErrorName) {
    assert(
      hasProgramErrorInLogs(sim.value.logs, SQUADS_PROGRAM_ID.toBase58(), expectedErrorName, expectedErrorCode, expectedAccountName),
      `SIMULATION_LOG_MISMATCH ${label}: expected Error Code: ${expectedErrorName}`,
    );
  }
  if (expectedSimError === null) {
    const simRig = sim.value.accounts?.[0];
    const simAgent = sim.value.accounts?.[1];
    assert(simRig && simAgent, `${label}: simulation missing post-account states`);
    const rigDelta = nativeInteger(before.rigLamports) - nativeInteger(simRig.lamports);
    const agentDelta = nativeInteger(before.testAgentLamports) - nativeInteger(simAgent.lamports);
    if (rigDelta > maxRigSol) throw new Error(`${label}: simulated rig debit ${rigDelta} exceeds bound ${maxRigSol}`);
    if (agentDelta > maxAgentSol) throw new Error(`${label}: simulated agent debit ${agentDelta} exceeds bound ${maxAgentSol}`);
  }
  return {
    label,
    signature,
    wire,
    bytes: bytes.length,
    programId: SQUADS_PROGRAM_ID.toBase58(),
    signer: annotatedSigner.toBase58(),
    feePayer: payer.publicKey.toBase58(),
    signers: signers.map(s => s.publicKey.toBase58()),
    priorityFeeLamports: budget.priorityFeeLamports.toString(),
    lastValidBlockHeight: recent.value.lastValidBlockHeight,
    before,
    capBefore: { spent: state.spent, next: { sol: maxRigSol.toString(), usdc: '0' } },
    expectedError: expectedSimError,
    expectedErrorName,
    expectedErrorCode,
    expectedAccountName,
    simulation: simReceipt,
  };
}

async function sendStep(opts) {
  if (state.steps[opts.label]) return state.steps[opts.label];
  if (state.pending) throw new Error('Unresolved pending step exists');
  const skipPreflight = opts.skipPreflight ?? false;
  const prepared = await buildAndSimulate(opts);
  state.pending = { ...prepared, skipPreflight };
  persist();
  const sent = await rpc(ENDPOINTS[0], 'sendTransaction', [prepared.wire, {
    encoding: 'base64',
    skipPreflight,
    ...(skipPreflight ? {} : { preflightCommitment: 'finalized' }),
    maxRetries: 3,
  }]);
  assert.equal(sent, prepared.signature, `${opts.label}: submitted signature mismatch`);
  return reconcilePending();
}

async function reconcilePendingRace() {
  if (!state.pendingRace) return null;
  const { raceIndex, addresses, a, b } = state.pendingRace;
  const [resA, resB] = await Promise.all([
    confirmOne(a.signature, { wire: a.wire, lastValidBlockHeight: a.lastValidBlockHeight, allowExpired: false, rebroadcastEndpoints: [ENDPOINTS[0], ENDPOINTS[1]] }),
    confirmOne(b.signature, { wire: b.wire, lastValidBlockHeight: b.lastValidBlockHeight, allowExpired: false, rebroadcastEndpoints: [ENDPOINTS[1], ENDPOINTS[0]] }),
  ]);
  const txA = resA.tx;
  const txB = resB.tx;
  const aOk = txA.meta.err === null;
  const bOk = txB.meta.err === null;
  assert(aOk !== bOk, `Race must produce exactly one winner and one loser: a.err=${JSON.stringify(txA.meta.err)} b.err=${JSON.stringify(txB.meta.err)}`);
  const winnerPending = aOk ? { ...a, expectedError: null, expectedErrorName: null, expectedErrorCode: null, expectedAccountName: null }
    : { ...b, expectedError: null, expectedErrorName: null, expectedErrorCode: null, expectedAccountName: null };
  const loserPending = aOk
    ? { ...b, expectedError: expectedCustomError(2, CONSTRAINT_SEEDS_CODE), expectedErrorName: 'ConstraintSeeds', expectedErrorCode: CONSTRAINT_SEEDS_CODE, expectedAccountName: 'transaction' }
    : { ...a, expectedError: expectedCustomError(2, CONSTRAINT_SEEDS_CODE), expectedErrorName: 'ConstraintSeeds', expectedErrorCode: CONSTRAINT_SEEDS_CODE, expectedAccountName: 'transaction' };
  const winnerTx = aOk ? txA : txB;
  const loserTx = aOk ? txB : txA;

  const winnerRecord = await recordFinalized(winnerPending, winnerTx);
  const loserRecord = await recordFinalized(loserPending, loserTx);
  state.race = {
    contestedIndex: raceIndex,
    contestedAddresses: addresses,
    winnerStep: winnerRecord.step,
    loserStep: loserRecord.step,
    winnerTag: aOk ? 'opensquadron:g-ag1:race-a' : 'opensquadron:g-ag1:race-b',
    loserTag: aOk ? 'opensquadron:g-ag1:race-b' : 'opensquadron:g-ag1:race-a',
    loserMemo: aOk ? 'ag1:race-b' : 'ag1:race-a',
    loserUsesRigPayer: aOk,
    winnerInnerInstructions: aOk ? a.innerInstructions : b.innerInstructions,
    loserOldInnerMessageSha256: aOk ? b.innerMessageSha256 : a.innerMessageSha256,
  };
  delete state.pendingRace;
  persist();
  return state.race;
}

async function runRace(rig, agent) {
  if (state.pendingRace) await reconcilePendingRace();
  if (!state.race) {
    const { r2 } = await readR2();
    const raceIndex = nativeInteger(r2.transactionIndex) + 1n;
    const planA = buildAgentMemoProposal({
      multisigPda: R2_MULTISIG,
      vaultPda: R2_VAULT,
      transactionIndex: raceIndex,
      creator: TEST_AGENT,
      rentPayer: TEST_AGENT,
      tag: 'opensquadron:g-ag1:race-a',
      memo: 'ag1:race-a',
    });
    const planB = buildAgentMemoProposal({
      multisigPda: R2_MULTISIG,
      vaultPda: R2_VAULT,
      transactionIndex: raceIndex,
      creator: TEST_AGENT,
      rentPayer: RIG,
      tag: 'opensquadron:g-ag1:race-b',
      memo: 'ag1:race-b',
    });
    const block = await rpc(ENDPOINTS[0], 'getLatestBlockhash', [{ commitment: 'finalized' }]);
    const prepA = await buildAndSimulate({
      label: 'race-a',
      payer: agent,
      signers: [agent],
      annotatedSigner: TEST_AGENT,
      instructions: planA.instructions,
      units: 200_000,
      microLamports: 25_000,
      maxRigSol: 0n,
      maxAgentSol: 5_000_000n,
      expectedSimError: null,
      block,
    });
    const prepB = await buildAndSimulate({
      label: 'race-b',
      payer: rig,
      signers: [rig, agent],
      annotatedSigner: TEST_AGENT,
      instructions: planB.instructions,
      units: 200_000,
      microLamports: 25_000,
      maxRigSol: 5_000_000n,
      maxAgentSol: 0n,
      expectedSimError: null,
      block,
    });
    state.pendingRace = {
      raceIndex: raceIndex.toString(),
      addresses: planA.addresses,
      a: { ...prepA, skipPreflight: true, innerInstructions: planA.innerInstructions, innerMessageSha256: planA.innerMessageSha256 },
      b: { ...prepB, skipPreflight: true, innerInstructions: planB.innerInstructions, innerMessageSha256: planB.innerMessageSha256 },
    };
    persist();
    // Fire both pre-simulated transactions simultaneously across both public endpoints.
    const [sentA, sentB] = await Promise.all([
      rpc(ENDPOINTS[0], 'sendTransaction', [prepA.wire, { encoding: 'base64', skipPreflight: true, maxRetries: 3 }]),
      rpc(ENDPOINTS[1], 'sendTransaction', [prepB.wire, { encoding: 'base64', skipPreflight: true, maxRetries: 3 }]),
    ]);
    assert.equal(sentA, prepA.signature, 'race-a submitted signature mismatch');
    assert.equal(sentB, prepB.signature, 'race-b submitted signature mismatch');
    await reconcilePendingRace();
  }

  // Retry the losing create after re-reading transaction_index and re-deriving all PDAs.
  if (!state.steps['race-retry']) {
    const { r2 } = await readR2();
    const observedIndex = nativeInteger(r2.transactionIndex);
    assert(observedIndex >= nativeInteger(state.race.contestedIndex), 'R2 transactionIndex did not advance after race winner');
    if (!state.race.retryPlan) {
      const retryIndex = observedIndex + 1n;
      const usesRig = state.race.loserUsesRigPayer;
      const retryBuilt = buildAgentMemoProposal({
        multisigPda: R2_MULTISIG,
        vaultPda: R2_VAULT,
        transactionIndex: retryIndex,
        creator: TEST_AGENT,
        rentPayer: usesRig ? RIG : TEST_AGENT,
        tag: state.race.loserTag,
        memo: state.race.loserMemo,
      });
      assert.notEqual(retryBuilt.addresses.transactionPda, state.race.contestedAddresses.transactionPda);
      assert.notEqual(retryBuilt.addresses.proposalPda, state.race.contestedAddresses.proposalPda);
      assert.notEqual(retryBuilt.addresses.ephemeralSignerPda, state.race.contestedAddresses.ephemeralSignerPda);
      assert.notEqual(retryBuilt.innerMessageSha256, state.race.loserOldInnerMessageSha256);
      state.race.retryPlan = {
        observedIndexBeforeRetry: observedIndex.toString(),
        retryIndex: retryIndex.toString(),
        rederivedAddresses: retryBuilt.addresses,
        innerInstructions: retryBuilt.innerInstructions,
        innerMessageSha256: retryBuilt.innerMessageSha256,
      };
      persist();
    }
    const retryPlan = state.race.retryPlan;
    const usesRig = state.race.loserUsesRigPayer;
    const rebuilt = buildAgentMemoProposal({
      multisigPda: R2_MULTISIG,
      vaultPda: R2_VAULT,
      transactionIndex: nativeInteger(retryPlan.retryIndex),
      creator: TEST_AGENT,
      rentPayer: usesRig ? RIG : TEST_AGENT,
      tag: state.race.loserTag,
      memo: state.race.loserMemo,
    });
    await sendStep({
      label: 'race-retry',
      payer: usesRig ? rig : agent,
      signers: usesRig ? [rig, agent] : [agent],
      annotatedSigner: TEST_AGENT,
      instructions: rebuilt.instructions,
      units: 200_000,
      microLamports: 10_000,
      maxRigSol: usesRig ? 5_000_000n : 0n,
      maxAgentSol: usesRig ? 0n : 5_000_000n,
      expectedSimError: null,
      skipPreflight: false,
    });
  }

  // Verify both winning and retried stored VaultTransactions on chain from both endpoints.
  const winTxPda = new PublicKey(state.race.contestedAddresses.transactionPda);
  const winPropPda = new PublicKey(state.race.contestedAddresses.proposalPda);
  const retryTxPda = new PublicKey(state.race.retryPlan.rederivedAddresses.transactionPda);
  const retryPropPda = new PublicKey(state.race.retryPlan.rederivedAddresses.proposalPda);
  if (!state.race.verifiedOnChain) {
    const read = await verified([winTxPda, winPropPda, retryTxPda, retryPropPda]);
    const winnerStored = verifyStoredVaultTransaction(read.accounts[0], state.race.winnerInnerInstructions, { ephemeralSigners: 1 });
    const winnerProp = decodeProposalStatus(read.accounts[1]);
    const retryStored = verifyStoredVaultTransaction(read.accounts[2], state.race.retryPlan.innerInstructions, { ephemeralSigners: 1 });
    const retryProp = decodeProposalStatus(read.accounts[3]);
    assert.equal(winnerStored.creator, TEST_AGENT.toBase58());
    assert.equal(retryStored.creator, TEST_AGENT.toBase58());
    assert.equal(winnerProp.status, 'Active');
    assert.equal(retryProp.status, 'Active');
    state.race.verifiedOnChain = { slots: read.slots, winnerStored, winnerProp, retryStored, retryProp };
    persist();
  }
}

async function runCleanup(rig) {
  state.cleanup ??= {};
  const indices = [
    state.initial.addresses.index,
    state.race.contestedAddresses.index,
    state.race.retryPlan.rederivedAddresses.index,
  ];
  state.cleanup.closedIndices = indices;

  if (!state.steps['cleanup-reject-close']) {
    const beforeVault = (await readBalances()).r2VaultLamports;
    state.cleanup.r2VaultBeforeReclaim ??= beforeVault;
    persist();
    const closeIxs = buildRejectAndCloseInstructions({
      multisigPda: R2_MULTISIG,
      rentCollector: R2_VAULT,
      member: RIG,
      indices,
    });
    await sendStep({
      label: 'cleanup-reject-close',
      payer: rig,
      signers: [rig],
      annotatedSigner: RIG,
      instructions: closeIxs,
      units: 200_000,
      microLamports: 10_000,
      maxRigSol: 30_000n,
      maxAgentSol: 0n,
      expectedSimError: null,
      skipPreflight: false,
    });
  }

  // Verify all 6 test PDAs are closed and measure reclaimed rent in R2 vault.
  if (!state.cleanup.reclaimedLamports) {
    const closedPdas = indices.flatMap(idx => {
      const i = nativeInteger(idx);
      return [
        squads.getTransactionPda({ multisigPda: R2_MULTISIG, index: i })[0],
        squads.getProposalPda({ multisigPda: R2_MULTISIG, transactionIndex: i })[0],
      ];
    });
    const check = await verified([...closedPdas, R2_VAULT]);
    assert(check.accounts.slice(0, 6).every(a => a === null), 'One or more reclaimed test PDAs still exist on chain');
    const vaultAfter = nativeInteger(check.accounts[6]?.lamports ?? '0');
    const vaultBefore = nativeInteger(state.cleanup.r2VaultBeforeReclaim);
    const reclaimed = vaultAfter - vaultBefore;
    assert(reclaimed > 0n, `Expected positive reclaimed rent, got ${reclaimed}`);
    const agentSpentTotal = nativeInteger(state.agentSpent.sol);
    assert(agentSpentTotal >= 0n && reclaimed >= agentSpentTotal, `Reclaimed ${reclaimed} cannot cover agent spent ${agentSpentTotal}`);
    state.cleanup.reclaimedLamports = reclaimed.toString();
    state.cleanup.agentRestoreLamports = agentSpentTotal.toString();
    state.cleanup.rigReturnLamports = (reclaimed - agentSpentTotal).toString();
    state.cleanup.closedPdas = closedPdas.map(p => p.toBase58());
    persist();
  }

  // Sweep reclaimed rent out of R2 vault (restoring test-agent float and returning remainder to rig).
  if (!state.cleanup.sweepPlan) {
    const { r2 } = await readR2();
    const sweepIndex = nativeInteger(r2.transactionIndex) + 1n;
    const inner = buildSweepInnerInstructions({
      vaultPda: R2_VAULT,
      testAgent: TEST_AGENT,
      rig: RIG,
      agentRestoreLamports: state.cleanup.agentRestoreLamports,
      rigReturnLamports: state.cleanup.rigReturnLamports,
    });
    const [txPda] = squads.getTransactionPda({ multisigPda: R2_MULTISIG, index: sweepIndex });
    const [propPda] = squads.getProposalPda({ multisigPda: R2_MULTISIG, transactionIndex: sweepIndex });
    state.cleanup.sweepPlan = {
      index: sweepIndex.toString(),
      transactionPda: txPda.toBase58(),
      proposalPda: propPda.toBase58(),
      innerInstructions: serializeInnerInstructions(inner),
    };
    persist();
  }

  const sweepPlan = state.cleanup.sweepPlan;
  const sweepIndex = nativeInteger(sweepPlan.index);
  const sweepInner = deserializeInnerInstructions(sweepPlan.innerInstructions);

  if (!state.steps['cleanup-sweep-prepare']) {
    const sweepMsg = new TransactionMessage({
      payerKey: R2_VAULT,
      recentBlockhash: PublicKey.default.toBase58(),
      instructions: sweepInner,
    });
    await sendStep({
      label: 'cleanup-sweep-prepare',
      payer: rig,
      signers: [rig],
      annotatedSigner: RIG,
      instructions: [
        squads.instructions.vaultTransactionCreate({
          multisigPda: R2_MULTISIG,
          transactionIndex: sweepIndex,
          creator: RIG,
          rentPayer: RIG,
          vaultIndex: 0,
          ephemeralSigners: 0,
          transactionMessage: sweepMsg,
          memo: 'ag1:sweep',
        }),
        squads.instructions.proposalCreate({
          multisigPda: R2_MULTISIG,
          transactionIndex: sweepIndex,
          creator: RIG,
          rentPayer: RIG,
        }),
        squads.instructions.proposalApprove({
          multisigPda: R2_MULTISIG,
          transactionIndex: sweepIndex,
          member: RIG,
        }),
      ],
      units: 200_000,
      microLamports: 10_000,
      maxRigSol: 5_000_000n,
      maxAgentSol: 0n,
      expectedSimError: null,
      skipPreflight: false,
    });
  }

  if (!state.steps['cleanup-sweep-execute']) {
    const txPda = new PublicKey(sweepPlan.transactionPda);
    const propPda = new PublicKey(sweepPlan.proposalPda);
    const snap = await verified([R2_MULTISIG, txPda, propPda]);
    verifyStoredVaultTransaction(snap.accounts[1], sweepPlan.innerInstructions, { ephemeralSigners: 0 });
    const verifiedMap = new Map([
      [R2_MULTISIG.toBase58(), snap.accounts[0]],
      [txPda.toBase58(), snap.accounts[1]],
      [propPda.toBase58(), snap.accounts[2]],
    ]);
    const { instruction: executeIx } = await squads.instructions.vaultTransactionExecute({
      connection: makeVerifiedConnection(verifiedMap),
      multisigPda: R2_MULTISIG,
      transactionIndex: sweepIndex,
      member: RIG,
    });
    await sendStep({
      label: 'cleanup-sweep-execute',
      payer: rig,
      signers: [rig],
      annotatedSigner: RIG,
      instructions: [executeIx],
      units: 200_000,
      microLamports: 10_000,
      maxRigSol: 30_000n,
      maxAgentSol: 0n,
      expectedSimError: null,
      skipPreflight: false,
    });
  }

  // Record final balances and remaining on-chain accounts.
  state.finalBalances = await readBalances();
  const txPda = new PublicKey(sweepPlan.transactionPda);
  const propPda = new PublicKey(sweepPlan.proposalPda);
  const remRead = await verified([R2_MULTISIG, R2_VAULT, R2_USDC_ATA, TEST_AGENT, txPda, propPda]);
  state.finalR2 = assertR2Multisig(remRead.accounts[0]);
  state.remainingCreatedAccounts = [
    {
      address: txPda.toBase58(),
      role: 'R2 cleanup sweep VaultTransaction (Executed)',
      lamports: remRead.accounts[4]?.lamports ?? '0',
      dataBytes: remRead.accounts[4] ? Buffer.from(remRead.accounts[4].data, 'base64').length : 0,
      programOwner: remRead.accounts[4]?.owner ?? null,
    },
    {
      address: propPda.toBase58(),
      role: 'R2 cleanup sweep Proposal (Executed)',
      lamports: remRead.accounts[5]?.lamports ?? '0',
      dataBytes: remRead.accounts[5] ? Buffer.from(remRead.accounts[5].data, 'base64').length : 0,
      programOwner: remRead.accounts[5]?.owner ?? null,
    },
  ];
  state.remainingRigAndR2Accounts = [
    { address: R2_MULTISIG.toBase58(), role: 'R2 multisig', lamports: remRead.accounts[0]?.lamports ?? '0', owner: remRead.accounts[0]?.owner ?? null },
    { address: R2_VAULT.toBase58(), role: 'R2 vault 0', lamports: remRead.accounts[1]?.lamports ?? '0', owner: remRead.accounts[1]?.owner ?? null },
    { address: R2_USDC_ATA.toBase58(), role: 'R2 USDC ATA', lamports: remRead.accounts[2]?.lamports ?? '0', usdcRaw: tokenAccountAmount(remRead.accounts[2]).toString(), owner: remRead.accounts[2]?.owner ?? null },
    { address: TEST_AGENT.toBase58(), role: 'test-agent float', lamports: remRead.accounts[3]?.lamports ?? '0', owner: remRead.accounts[3]?.owner ?? null },
  ];
  state.finishedAt = new Date().toISOString();
  persist();
}

function publish() {
  const { pending, pendingRace, ...proof } = state;
  proof.stateReceipt = { path: STATE_PATH, sha256: hash(readFileSync(STATE_PATH)) };
  const refusalSteps = ['refuse-approve', 'refuse-reject', 'refuse-cancel', 'refuse-execute'];
  const allRefusalsLanded = refusalSteps.every(label =>
    state.steps[label]?.expectedErrorName === 'Unauthorized'
    && isSameError(state.steps[label]?.expectedError, expectedCustomError(2, UNAUTHORIZED_CODE)),
  );
  const raceComplete = Boolean(
    state.race
    && state.steps[state.race.winnerStep]?.expectedError === null
    && state.steps[state.race.loserStep]?.expectedErrorName === 'ConstraintSeeds'
    && state.steps['race-retry']?.expectedError === null
    && state.race.retryPlan?.rederivedAddresses?.transactionPda !== state.race.contestedAddresses?.transactionPda
    && state.race.retryPlan?.rederivedAddresses?.proposalPda !== state.race.contestedAddresses?.proposalPda
    && state.race.retryPlan?.rederivedAddresses?.ephemeralSignerPda !== state.race.contestedAddresses?.ephemeralSignerPda,
  );
  proof.acceptance = {
    r2TestAgentInitiateOnly: state.finalR2?.members?.some(m => m.key === TEST_AGENT.toBase58() && m.permissionsMask === 1) ?? false,
    initialCreateOnChain: state.steps['create-initial']?.expectedError === null,
    fourUnauthorizedRefusalsOnChain: allRefusalsLanded,
    rpcForwardsFailingTxWithPreflightOff: allRefusalsLanded,
    raceLoserFailedOnSeeds: Boolean(state.race && state.steps[state.race.loserStep]?.expectedErrorName === 'ConstraintSeeds'),
    raceRetrySucceededWithRederivedAddresses: raceComplete,
    r2VaultSweptEmpty: state.finalBalances?.r2VaultLamports === '0' && state.finalBalances?.r2VaultUsdcRaw === '0',
    testAgentFloatRestored: state.finalBalances?.testAgentLamports === state.initialBalances?.testAgentLamports,
    withinSpendingCap: nativeInteger(state.spent.sol) <= RIG_SOL_CAP && nativeInteger(state.spent.usdc) <= RIG_USDC_CAP,
  };
  proof.openItems = {
    pendingStep: pending?.label ?? null,
    pendingRace: pendingRace ? true : false,
  };
  save(PROOF_PATH, proof);
}

let locked = false;
try {
  mkdirSync(`${ROOT}/receipts`, { recursive: true });
  mkdirSync(LOCK_PATH);
  locked = true;

  const pre = await preflight();
  state.status = 'IN_PROGRESS';
  state.preflight = pre;
  if (Object.keys(state.steps).length === 0 && !state.pending && !state.pendingRace) {
    state.initialBalances = await readBalances();
  }
  persist();

  const rig = loadAuthorizedKey(RIG_KEY_PATH, RIG, 'rig');
  const agent = loadAuthorizedKey(AGENT_KEY_PATH, TEST_AGENT, 'test-agent');

  await reconcilePending();
  if (state.pendingRace) await reconcilePendingRace();

  if (mode === 'preflight') {
    state.lastPreflightAt = new Date().toISOString();
    persist();
    console.log(JSON.stringify({ status: 'PREFLIGHT_PASS', r2Index: pre.r2.transactionIndex, balances: pre.balances }, null, 2));
  } else {
    if (mode === 'run') {
      // Step 1: Initial create by Initiate-only test-agent.
      if (!state.initial) {
        const { r2 } = await readR2();
        const idx1 = nativeInteger(r2.transactionIndex) + 1n;
        const plan = buildAgentMemoProposal({
          multisigPda: R2_MULTISIG,
          vaultPda: R2_VAULT,
          transactionIndex: idx1,
          creator: TEST_AGENT,
          rentPayer: TEST_AGENT,
          tag: 'opensquadron:g-ag1:initial',
          memo: 'ag1:initial',
        });
        state.initial = {
          addresses: plan.addresses,
          innerInstructions: plan.innerInstructions,
          innerMessageSha256: plan.innerMessageSha256,
        };
        persist();
      }
      if (!state.steps['create-initial']) {
        const rebuilt = buildAgentMemoProposal({
          multisigPda: R2_MULTISIG,
          vaultPda: R2_VAULT,
          transactionIndex: nativeInteger(state.initial.addresses.index),
          creator: TEST_AGENT,
          rentPayer: TEST_AGENT,
          tag: 'opensquadron:g-ag1:initial',
          memo: 'ag1:initial',
        });
        await sendStep({
          label: 'create-initial',
          payer: agent,
          signers: [agent],
          annotatedSigner: TEST_AGENT,
          instructions: rebuilt.instructions,
          units: 200_000,
          microLamports: 10_000,
          maxRigSol: 0n,
          maxAgentSol: 5_000_000n,
          expectedSimError: null,
          skipPreflight: false,
        });
      }

      // Verify initial transaction + proposal on chain from both endpoints before running refusals.
      const idx1 = nativeInteger(state.initial.addresses.index);
      const tx1Pda = new PublicKey(state.initial.addresses.transactionPda);
      const prop1Pda = new PublicKey(state.initial.addresses.proposalPda);
      const snap1 = await verified([R2_MULTISIG, tx1Pda, prop1Pda]);
      if (!state.initial.verifiedBeforeRefusals) {
        const stored = verifyStoredVaultTransaction(snap1.accounts[1], state.initial.innerInstructions, { ephemeralSigners: 1 });
        const prop = decodeProposalStatus(snap1.accounts[2]);
        assert.equal(stored.creator, TEST_AGENT.toBase58());
        assert.equal(prop.status, 'Active');
        state.initial.verifiedBeforeRefusals = { slots: snap1.slots, stored, proposal: prop };
        persist();
      }

      // Step 2: Simulate then send with skipPreflight=true for approve, reject, cancelV2, and execute.
      const verifiedMap1 = new Map([
        [R2_MULTISIG.toBase58(), snap1.accounts[0]],
        [tx1Pda.toBase58(), snap1.accounts[1]],
        [prop1Pda.toBase58(), snap1.accounts[2]],
      ]);
      const refusalIxs = await buildRefusalInstructions({
        multisigPda: R2_MULTISIG,
        transactionIndex: idx1,
        member: TEST_AGENT,
        verifiedAccounts: verifiedMap1,
      });
      const refusalOrder = [
        ['refuse-approve', refusalIxs.approve],
        ['refuse-reject', refusalIxs.reject],
        ['refuse-cancel', refusalIxs.cancelV2],
        ['refuse-execute', refusalIxs.execute],
      ];
      for (const [label, ix] of refusalOrder) {
        await sendStep({
          label,
          payer: agent,
          signers: [agent],
          annotatedSigner: TEST_AGENT,
          instructions: [ix],
          units: 100_000,
          microLamports: 25_000,
          maxRigSol: 0n,
          maxAgentSol: 30_000n,
          expectedSimError: expectedCustomError(2, UNAUTHORIZED_CODE),
          expectedErrorName: 'Unauthorized',
          expectedErrorCode: UNAUTHORIZED_CODE,
          skipPreflight: true,
        });
      }

      // Confirm proposal idx1 is still Active with zero votes after all four refusals.
      if (!state.initial.verifiedAfterRefusals) {
        const afterSnap = await verified([prop1Pda]);
        const propAfter = decodeProposalStatus(afterSnap.accounts[0]);
        assert.equal(propAfter.status, 'Active');
        assert.deepEqual(propAfter.approved, []);
        assert.deepEqual(propAfter.rejected, []);
        assert.deepEqual(propAfter.cancelled, []);
        state.initial.verifiedAfterRefusals = { slots: afterSnap.slots, proposal: propAfter };
        persist();
      }

      // Step 3: Race two creates for the same index, then retry the loser with re-derived addresses.
      await runRace(rig, agent);
    }

    // Step 4: Reject & close our 3 test proposals and sweep reclaimed rent back out of R2 vault.
    await runCleanup(rig);
    state.status = 'PASS';
    delete state.failure;
    persist();
    publish();
    console.log(JSON.stringify({
      status: 'PASS',
      rigSpent: state.spent,
      agentNetSpent: state.agentSpent,
      finalBalances: state.finalBalances,
      steps: Object.keys(state.steps).length,
    }, null, 2));
  }
} catch (error) {
  state.status = 'FAIL';
  state.failure = { message: error.message, at: new Date().toISOString() };
  persist();
  if (mode !== 'preflight') {
    try { state.currentBalances = await readBalances(); persist(); } catch {}
    publish();
  }
  console.error(error.stack);
  process.exitCode = 1;
} finally {
  if (locked) rmdirSync(LOCK_PATH);
}
