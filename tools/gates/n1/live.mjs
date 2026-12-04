import { appendFileSync, existsSync, mkdirSync, readFileSync, rmdirSync } from 'node:fs';
import { Keypair, PublicKey } from '@solana/web3.js';
import * as squads from '@sqds/multisig';
import bs58 from 'bs58';
import {
  advancesNonceFirst,
  checkApprovedUnexecuted,
  checkDurableNonce,
  findMemberNonceAccounts,
  loadHealth,
  loadProposals,
  loadSquadron,
  parseNonceAccount,
  parseWireTransaction,
  scanProposalSignatures,
} from '@opensquadron/squads';
import {
  DEFAULT_CU_LIMIT,
  DEFAULT_CU_PRICE_MICRO_LAMPORTS,
  ENDPOINTS,
  MAX_PRIORITY_FEE_LAMPORTS,
  NONCE_ACCOUNT_SPACE,
  NONCE_SEED,
  R2_MULTISIG,
  R2_TEST_AGENT,
  R2_VAULT,
  RIG,
  SOL_CAP_LAMPORTS,
  SQUADS_PROGRAM_ID,
  SYSTEM_PROGRAM_ID,
  USDC_CAP_RAW,
  annotateSignature,
  assertSame,
  attributedDebits,
  buildApproveWithNonceInstructions,
  buildCancelProposalInstructions,
  buildCloseNonceInstructions,
  buildCreateNonceInstructions,
  buildCreateProposalInstructions,
  checkCap,
  compileV0Transaction,
  deriveNonceAddress,
  hash,
  nativeInteger,
  transactionKeys,
  usdcAta,
} from './core.mjs';
import {
  createSquadsReadClients,
  finalizedTransaction,
  pause,
  rpc,
  rpcRaw,
  save,
  verified,
  verifiedRent,
} from './rpc.mjs';

const ROOT = 'tools/gates/n1';
const STATE_PATH = `${ROOT}/state.json`;
const CONFIRMED_LOG = `${ROOT}/confirmed.jsonl`;
const PROOF_PATH = 'proof/gates/n1.json';
const LOCK_PATH = `${ROOT}/.run-lock`;
const RIG_KEY_PATH = '/home/claude/.secrets/opensquadron/project-wallet.json';

const mode = process.argv[2] ?? 'run';
if (!['preflight', 'run'].includes(mode)) {
  throw new Error(`Unknown mode: ${mode}. Expected "preflight" or "run".`);
}

const noncePubkey = await deriveNonceAddress(RIG, NONCE_SEED);

let state = existsSync(STATE_PATH)
  ? JSON.parse(readFileSync(STATE_PATH, 'utf8'))
  : {
      format: 'opensquadron-n1-v1',
      task: 'G-N1',
      network: 'mainnet-beta',
      status: 'INCOMPLETE',
      endpoints: ENDPOINTS,
      rig: RIG.toBase58(),
      multisig: R2_MULTISIG.toBase58(),
      vault: R2_VAULT.toBase58(),
      nonceAccount: noncePubkey.toBase58(),
      nonceSeed: NONCE_SEED,
      caps: {
        lamports: String(SOL_CAP_LAMPORTS),
        usdcRaw: String(USDC_CAP_RAW),
        maxPriorityFeeLamports: String(MAX_PRIORITY_FEE_LAMPORTS),
      },
      spent: { sol: '0', usdc: '0' },
      steps: {},
      transactions: [],
      startedAt: new Date().toISOString(),
    };

let rigKeypair = null;

const persist = () => save(STATE_PATH, state);

function saveReceipt(name, value) {
  const path = `${ROOT}/receipts/${name}.json`;
  const sha256 = save(path, value);
  return { path, sha256 };
}

function tokenRawAmount(account) {
  if (!account) return '0';
  const buf = Buffer.from(account.data, 'base64');
  if (buf.length < 72) throw new Error('Invalid SPL token account length');
  return buf.readBigUInt64LE(64).toString();
}

async function readBalances() {
  const read = await verified([RIG, usdcAta(RIG), R2_VAULT, usdcAta(R2_VAULT), noncePubkey]);
  return {
    rigLamports: read.accounts[0]?.lamports ?? '0',
    rigUsdcRaw: tokenRawAmount(read.accounts[1]),
    r2VaultLamports: read.accounts[2]?.lamports ?? '0',
    r2VaultUsdcRaw: tokenRawAmount(read.accounts[3]),
    nonceLamports: read.accounts[4]?.lamports ?? '0',
    nonceExists: read.accounts[4] !== null,
    slots: read.slots,
  };
}

async function readVerifiedNonce() {
  const read = await verified([noncePubkey]);
  const acc = read.accounts[0];
  if (!acc) return { exists: false, slots: read.slots };
  const parsed = parseNonceAccount({
    address: noncePubkey.toBase58(),
    owner: acc.owner,
    lamports: acc.lamports,
    executable: acc.executable,
    dataB64: acc.data,
    slot: read.slots[0],
  });
  if (!parsed) throw new Error('Nonce account exists on chain but failed initialized nonce decode');
  return {
    exists: true,
    address: parsed.address,
    authority: parsed.authority,
    nonce: parsed.nonce,
    lamports: acc.lamports,
    owner: acc.owner,
    dataBytes: Buffer.from(acc.data, 'base64').length,
    dataSha256: hash(Buffer.from(acc.data, 'base64')),
    slots: read.slots,
  };
}

async function readVerifiedR2() {
  const read = await verified([R2_MULTISIG]);
  const acc = read.accounts[0];
  if (!acc || acc.owner !== SQUADS_PROGRAM_ID.toBase58()) {
    throw new Error('R2 multisig account missing or wrong owner');
  }
  const [ms] = squads.accounts.Multisig.deserialize(Buffer.from(acc.data, 'base64'));
  const members = ms.members.map((m) => [m.key.toBase58(), m.permissions.mask]);
  if (
    ms.threshold !== 1 ||
    ms.timeLock !== 0 ||
    ms.configAuthority.toBase58() !== SYSTEM_PROGRAM_ID.toBase58() ||
    ms.rentCollector?.toBase58() !== R2_VAULT.toBase58() ||
    members.length !== 2 ||
    !members.some(([k, mask]) => k === RIG.toBase58() && mask === 7) ||
    !members.some(([k, mask]) => k === R2_TEST_AGENT.toBase58() && mask === 1)
  ) {
    throw new Error(`R2 configuration mismatch: ${JSON.stringify({ threshold: ms.threshold, timeLock: ms.timeLock, members })}`);
  }
  return {
    multisig: ms,
    transactionIndex: BigInt(ms.transactionIndex.toString()),
    staleTransactionIndex: BigInt(ms.staleTransactionIndex.toString()),
    dataSha256: hash(Buffer.from(acc.data, 'base64')),
    slots: read.slots,
  };
}

async function confirmFinalized(signature) {
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    const statuses = await Promise.all(
      ENDPOINTS.map((ep) =>
        rpc(ep, 'getSignatureStatuses', [[signature], { searchTransactionHistory: true }]),
      ),
    );
    for (const s of statuses) {
      if (s.value[0]?.err) {
        throw new Error(`Finalization failed for ${signature}: ${JSON.stringify(s.value[0].err)}`);
      }
    }
    if (statuses.every((s) => s.value[0]?.confirmationStatus === 'finalized')) {
      const tx = await finalizedTransaction(signature, 'json');
      if (tx) return tx;
    }
    await pause(4_000);
  }
  throw new Error(`Unresolved pending signature after timeout: ${signature}`);
}

async function completePending(tx) {
  const pending = state.pending;
  if (!pending) return;
  if (tx.meta?.err) {
    throw new Error(`Pending transaction ${pending.signature} failed on chain: ${JSON.stringify(tx.meta.err)}`);
  }
  const keys = transactionKeys(tx);
  const debit = attributedDebits(tx, RIG.toBase58());
  const nextSpent = {
    sol: String(nativeInteger(state.spent.sol) + nativeInteger(debit.lamports)),
    usdc: String(nativeInteger(state.spent.usdc) + nativeInteger(debit.usdcRaw)),
  };
  const after = await readBalances();
  const txReceipt = saveReceipt(`tx-${pending.label}`, tx);
  let wireReceipt = null;
  if (pending.saveWire) {
    const wireTx = await finalizedTransaction(pending.signature, 'base64');
    if (!wireTx) throw new Error(`Missing finalized base64 wire for ${pending.signature}`);
    wireReceipt = saveReceipt(`wire-${pending.label}`, wireTx);
  }
  const record = {
    ...annotateSignature(pending.signature, pending.programId, RIG.toBase58(), null),
    step: pending.label,
    slot: tx.slot,
    blockTime: tx.blockTime,
    feeLamports: String(nativeInteger(tx.meta.fee)),
    maxPriorityFeeLamports: pending.maxPriorityFeeLamports,
    unitsConsumed: tx.meta.computeUnitsConsumed ?? null,
    accountCount: keys.length,
    transactionBytes: pending.bytes,
    recentBlockhash: pending.recentBlockhash,
    usesDurableNonce: pending.usesDurableNonce,
    rigBefore: pending.before,
    rigAfter: after,
    attributedRigDebit: debit,
    capBefore: pending.capBefore,
    simulation: pending.simulation,
    transaction: txReceipt,
    ...(wireReceipt ? { wireTransaction: wireReceipt } : {}),
  };
  state.spent = nextSpent;
  state.transactions.push(record);
  state.steps[pending.label] = record;
  if (pending.meta?.proposal) state.proposal = pending.meta.proposal;
  delete state.pending;
  persist();
  appendFileSync(
    CONFIRMED_LOG,
    `${JSON.stringify({
      step: record.step,
      ...annotateSignature(record.signature, record.programId, RIG.toBase58(), null),
      slot: record.slot,
      attributedRigDebit: record.attributedRigDebit,
      at: new Date().toISOString(),
    })}\n`,
  );
  return record;
}

async function simulateAndSend({
  label,
  instructions,
  maxSol,
  maxUsdc = 0n,
  programId,
  recentBlockhash = null,
  nonceFirst = false,
  saveWire = false,
  meta = null,
  computeUnitLimit = DEFAULT_CU_LIMIT,
  computeUnitPrice = DEFAULT_CU_PRICE_MICRO_LAMPORTS,
}) {
  if (state.steps[label]) return state.steps[label];
  if (state.pending) throw new Error(`Previous pending transaction unresolved: ${state.pending.signature}`);
  checkCap(state.spent, { sol: maxSol, usdc: maxUsdc });

  let before = await readBalances();
  let blockhash = recentBlockhash;
  let lastValidBlockHeight = null;
  if (!blockhash) {
    const latest = await rpc(ENDPOINTS[0], 'getLatestBlockhash', [{ commitment: 'finalized' }]);
    blockhash = latest.value.blockhash;
    lastValidBlockHeight = latest.value.lastValidBlockHeight;
  }

  const { tx, message, priorityFeeLamports } = compileV0Transaction({
    payerKey: RIG,
    recentBlockhash: blockhash,
    instructions,
    computeUnitLimit,
    computeUnitPrice,
    nonceFirst,
  });
  tx.sign([rigKeypair]);
  const wireBytes = tx.serialize();
  if (wireBytes.length > 1232) throw new Error(`Transaction exceeds 1232-byte packet limit: ${wireBytes.length}`);

  if (nonceFirst) {
    // getFeeForMessage checks the recent blockhash queue and returns null for a durable nonce value.
    // Bound the deterministic base fee (5,000 lamports per signer) + priority fee before simulation.
    const estimatedFee = 5_000n * BigInt(message.header.numRequiredSignatures) + priorityFeeLamports;
    if (estimatedFee > maxSol) {
      throw new Error(`Durable-nonce estimated fee ${estimatedFee} exceeds declared maxSol ${maxSol} for ${label}`);
    }
  } else {
    const feeRes = await rpc(ENDPOINTS[0], 'getFeeForMessage', [
      Buffer.from(message.serialize()).toString('base64'),
      { commitment: 'finalized' },
    ]);
    if (feeRes.value === null) throw new Error(`getFeeForMessage returned null for ${label}`);
    const exactFee = nativeInteger(feeRes.value);
    if (exactFee > maxSol) {
      throw new Error(`Transaction fee ${exactFee} exceeds declared maxSol ${maxSol} for ${label}`);
    }
  }

  const wireB64 = Buffer.from(wireBytes).toString('base64');
  const signature = bs58.encode(tx.signatures[0]);

  const simParams = [
    wireB64,
    {
      encoding: 'base64',
      commitment: 'finalized',
      sigVerify: true,
      accounts: { encoding: 'base64', addresses: [RIG.toBase58()] },
    },
  ];
  let sim = await rpc(ENDPOINTS[0], 'simulateTransaction', simParams);
  let simReceipt = saveReceipt(`simulation-${label}`, sim);
  if (sim.value.err) {
    return { simulatedError: sim.value.err, simulation: simReceipt, logs: sim.value.logs ?? [] };
  }

  let simulatedRig = sim.value.accounts?.[0];
  if (!simulatedRig) throw new Error(`Simulation returned no post-state for rig account on ${label}`);
  let simDebit = nativeInteger(before.rigLamports) - nativeInteger(simulatedRig.lamports);
  if (simDebit > maxSol) {
    // Re-check once in case a concurrent task spent from RIG between `before` and `simulateTransaction`.
    const fresh = await readBalances();
    if (nativeInteger(fresh.rigLamports) !== nativeInteger(before.rigLamports)) {
      before = fresh;
      sim = await rpc(ENDPOINTS[0], 'simulateTransaction', simParams);
      simReceipt = saveReceipt(`simulation-${label}`, sim);
      if (sim.value.err) {
        return { simulatedError: sim.value.err, simulation: simReceipt, logs: sim.value.logs ?? [] };
      }
      simulatedRig = sim.value.accounts?.[0];
      simDebit = nativeInteger(before.rigLamports) - nativeInteger(simulatedRig.lamports);
    }
    if (simDebit > maxSol) {
      throw new Error(`Simulated rig debit ${simDebit} exceeds maxSol ${maxSol} for ${label}`);
    }
  }

  state.pending = {
    label,
    signature,
    programId,
    before,
    bytes: wireBytes.length,
    lastValidBlockHeight,
    recentBlockhash: blockhash,
    usesDurableNonce: nonceFirst,
    maxPriorityFeeLamports: String(priorityFeeLamports),
    saveWire,
    ...(meta ? { meta } : {}),
    capBefore: {
      spent: { ...state.spent },
      next: { sol: String(maxSol), usdc: String(maxUsdc) },
    },
    simulation: simReceipt,
  };
  persist();

  const sentSig = await rpc(ENDPOINTS[0], 'sendTransaction', [
    wireB64,
    { encoding: 'base64', skipPreflight: false, preflightCommitment: 'finalized', maxRetries: 3 },
  ]);
  if (sentSig !== signature) {
    throw new Error(`sendTransaction returned unexpected signature: ${sentSig} !== ${signature}`);
  }
  const finalized = await confirmFinalized(signature);
  return { record: await completePending(finalized) };
}

async function probeAuthorityFilter(stageLabel) {
  const results = [];
  for (const endpoint of ENDPOINTS) {
    const res = await rpcRaw(endpoint, 'getProgramAccounts', [
      SYSTEM_PROGRAM_ID.toBase58(),
      {
        encoding: 'base64',
        commitment: 'finalized',
        withContext: true,
        filters: [
          { dataSize: NONCE_ACCOUNT_SPACE },
          { memcmp: { offset: 8, bytes: RIG.toBase58() } },
        ],
      },
    ]);
    if (!res.ok) {
      results.push({
        endpoint,
        status: 'refused',
        httpStatus: res.httpStatus,
        latencyMs: res.latencyMs,
        foundOurNonceAccount: false,
        matchedCount: 0,
        error: res.error,
      });
      continue;
    }
    const slot = res.result.context.slot;
    const rows = res.result.value;
    const decoded = rows
      .map((row) => {
        const info = {
          address: row.pubkey,
          owner: row.account.owner,
          lamports: String(nativeInteger(row.account.lamports)),
          executable: Boolean(row.account.executable),
          dataB64: row.account.data[0],
          slot,
        };
        const parsed = parseNonceAccount(info);
        return parsed
          ? {
              ...parsed,
              lamports: info.lamports,
              dataSha256: hash(Buffer.from(info.dataB64, 'base64')),
            }
          : null;
      })
      .filter(Boolean);
    const foundOurs = decoded.some(
      (a) => a.address === noncePubkey.toBase58() && a.authority === RIG.toBase58(),
    );
    results.push({
      endpoint,
      status: foundOurs ? 'found' : 'empty',
      httpStatus: res.httpStatus,
      latencyMs: res.latencyMs,
      slot,
      foundOurNonceAccount: foundOurs,
      matchedCount: decoded.length,
      accounts: decoded,
    });
  }

  // Also execute `@opensquadron/squads` `findMemberNonceAccounts` directly against the primary RPC.
  const { readRpc } = createSquadsReadClients();
  let squadsPackageResult;
  try {
    const found = await findMemberNonceAccounts(
      readRpc,
      [R2_TEST_AGENT.toBase58(), RIG.toBase58()],
      { commitment: 'finalized' },
    );
    squadsPackageResult = {
      status: found.some((a) => a.address === noncePubkey.toBase58()) ? 'found' : 'empty',
      endpoint: readRpc.endpoint,
      foundCount: found.length,
      accounts: found,
    };
  } catch (error) {
    squadsPackageResult = {
      status: 'refused',
      endpoint: readRpc.endpoint,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  const probe = {
    stage: stageLabel,
    observedAt: new Date().toISOString(),
    targetAuthority: RIG.toBase58(),
    targetNonceAccount: noncePubkey.toBase58(),
    perEndpoint: results,
    squadsFindMemberNonceAccounts: squadsPackageResult,
  };
  const receipt = saveReceipt(`authority-filter-${stageLabel}`, probe);
  return { ...probe, receipt };
}

function annotateScanHits(hits) {
  return hits.map((h) => ({
    ...annotateSignature(h.signature, SQUADS_PROGRAM_ID.toBase58(), RIG.toBase58(), null),
    proposalIndex: h.proposalIndex,
    reason: h.reason,
  }));
}

async function runLiveDetectionScan(stageLabel) {
  const { readRpc, primaryHistory, secondaryHistory } = createSquadsReadClients();
  const now = Date.now();
  const snapshot = await loadSquadron(readRpc, R2_MULTISIG.toBase58(), { commitment: 'finalized' });
  const proposals = await loadProposals(readRpc, R2_MULTISIG.toBase58(), {
    commitment: 'finalized',
    limit: 50,
    minContextSlot: snapshot.slot,
  });

  let memberNonces;
  let memberNoncesError = null;
  try {
    memberNonces = await findMemberNonceAccounts(
      readRpc,
      snapshot.members.map((m) => m.key),
      { commitment: 'finalized', minContextSlot: snapshot.slot },
    );
  } catch (error) {
    memberNoncesError = error instanceof Error ? error.message : String(error);
  }

  const nonceValues = memberNonces ? memberNonces.map((a) => a.nonce) : [];
  const primaryScan = await scanProposalSignatures(primaryHistory, proposals, {
    perProposal: 25,
    nonceValues,
  });
  const secondaryScan = await scanProposalSignatures(secondaryHistory, proposals, {
    perProposal: 25,
    nonceValues,
  });

  const targetIndex = String(state.proposal.transactionIndex);
  const targetApproveSig = state.steps['approve-nonce'].signature;

  const primaryFlagged = primaryScan.hits.some(
    (h) => h.proposalIndex === targetIndex && h.signature === targetApproveSig && h.reason === 'advanceNonceFirst',
  );
  const secondaryFlagged = secondaryScan.hits.some(
    (h) => h.proposalIndex === targetIndex && h.signature === targetApproveSig && h.reason === 'advanceNonceFirst',
  );

  const h6 = checkDurableNonce(
    snapshot,
    proposals,
    {
      ...(memberNonces !== undefined ? { accounts: { found: memberNonces } } : {}),
      signatures: primaryScan,
    },
    { now, endpoint: readRpc.endpoint },
  );
  const h5 = checkApprovedUnexecuted(snapshot, proposals, { now, endpoint: readRpc.endpoint });

  const allFindings = await loadHealth(readRpc, R2_MULTISIG.toBase58(), {
    commitment: 'finalized',
    history: primaryHistory,
    now,
  });
  const loadHealthH6 = allFindings.find((f) => f.check === 'health.H6.durableNonce');
  const loadHealthH5 = allFindings.find((f) => f.check === 'health.H5.approvedUnexecuted');

  const result = {
    stage: stageLabel,
    observedAt: new Date().toISOString(),
    multisig: snapshot.multisig,
    slot: snapshot.slot,
    proposalsRead: proposals.length,
    targetProposalIndex: targetIndex,
    targetProposalStatus: proposals.find((p) => p.index === targetIndex)?.status ?? null,
    memberNonceAccounts: {
      foundCount: memberNonces?.length ?? 0,
      accounts: memberNonces ?? [],
      error: memberNoncesError,
    },
    perProposalScan: {
      primary: {
        endpoint: primaryHistory.endpoint,
        proposalsScanned: primaryScan.proposalsScanned,
        flaggedTargetApproval: primaryFlagged,
        hits: annotateScanHits(primaryScan.hits),
      },
      secondary: {
        endpoint: secondaryHistory.endpoint,
        proposalsScanned: secondaryScan.proposalsScanned,
        flaggedTargetApproval: secondaryFlagged,
        hits: annotateScanHits(secondaryScan.hits),
      },
    },
    findings: {
      h6,
      h5,
      loadHealthH6,
      loadHealthH5,
    },
  };
  const receipt = saveReceipt(`scan-${stageLabel}`, result);
  return { ...result, receipt };
}

async function runPreflight() {
  const [balances, r2, nonce, nonceRent, rent0] = await Promise.all([
    readBalances(),
    readVerifiedR2(),
    readVerifiedNonce(),
    verifiedRent(NONCE_ACCOUNT_SPACE),
    verifiedRent(0),
  ]);
  if (nativeInteger(balances.rigLamports) < SOL_CAP_LAMPORTS) {
    throw new Error(
      `Rig balance ${balances.rigLamports} lamports is below task spending cap ${SOL_CAP_LAMPORTS}`,
    );
  }
  const preflight = {
    observedAt: new Date().toISOString(),
    endpoints: ENDPOINTS,
    balances,
    r2: {
      multisig: R2_MULTISIG.toBase58(),
      vault: R2_VAULT.toBase58(),
      transactionIndex: String(r2.transactionIndex),
      staleTransactionIndex: String(r2.staleTransactionIndex),
      dataSha256: r2.dataSha256,
      slots: r2.slots,
    },
    nonceAccount: nonce,
    rents: {
      '0': rent0,
      '80': nonceRent,
    },
  };
  const receipt = saveReceipt('preflight', preflight);
  return { ...preflight, receipt };
}

function publishProof() {
  const { pending, ...rest } = state;
  const proof = {
    ...rest,
    stateReceipt: { path: STATE_PATH, sha256: hash(readFileSync(STATE_PATH)) },
    openItems: {
      pendingTransaction: pending
        ? annotateSignature(pending.signature, pending.programId, RIG.toBase58(), null)
        : null,
      nonceAccountClosed: state.finalNonceState?.exists === false,
      vaultLamports: state.finalBalances?.r2VaultLamports ?? null,
      vaultUsdcRaw: state.finalBalances?.r2VaultUsdcRaw ?? null,
    },
    acceptance: {
      perProposalSignatureScanFlagsApprovalPrimary:
        state.scanWhileOpen?.perProposalScan?.primary?.flaggedTargetApproval === true &&
        state.scanAfterClose?.perProposalScan?.primary?.flaggedTargetApproval === true,
      perProposalSignatureScanFlagsApprovalSecondary:
        state.scanWhileOpen?.perProposalScan?.secondary?.flaggedTargetApproval === true &&
        state.scanAfterClose?.perProposalScan?.secondary?.flaggedTargetApproval === true,
      h6VerdictStopWithNonceUse:
        state.scanWhileOpen?.findings?.loadHealthH6?.verdict === 'stop' &&
        state.scanWhileOpen?.findings?.loadHealthH6?.code === 'NONCE_USE' &&
        state.scanAfterClose?.findings?.loadHealthH6?.verdict === 'stop' &&
        state.scanAfterClose?.findings?.loadHealthH6?.code === 'NONCE_USE',
      authorityFilterRecordedAllEndpoints:
        Array.isArray(state.authorityFilterWhileOpen?.perEndpoint) &&
        state.authorityFilterWhileOpen.perEndpoint.length === ENDPOINTS.length &&
        state.authorityFilterWhileOpen.perEndpoint.every((r) => ['found', 'empty', 'refused'].includes(r.status)),
      durableNonceAdvancedOnApproval:
        Boolean(state.nonceBeforeAdvance?.nonce) &&
        Boolean(state.nonceAfterAdvance?.nonce) &&
        state.nonceBeforeAdvance.nonce !== state.nonceAfterAdvance.nonce,
      nonceAccountClosedAndRentReturned:
        state.finalNonceState?.exists === false &&
        Boolean(state.steps['close-nonce']) &&
        nativeInteger(state.steps['close-nonce'].attributedRigDebit.lamports) < 0n,
      r2ProposalCancelledNoLingeringApproved:
        state.scanAfterClose?.targetProposalStatus === 'cancelled' &&
        state.scanAfterClose?.findings?.h5?.verdict === 'pass',
      withinSpendingCap:
        nativeInteger(state.spent.sol) <= SOL_CAP_LAMPORTS &&
        nativeInteger(state.spent.usdc) <= USDC_CAP_RAW,
    },
  };
  save(PROOF_PATH, proof);
}

let locked = false;
try {
  mkdirSync(ROOT, { recursive: true });
  mkdirSync(LOCK_PATH);
  locked = true;

  const rawKey = JSON.parse(readFileSync(RIG_KEY_PATH, 'utf8'));
  rigKeypair = Keypair.fromSecretKey(Uint8Array.from(rawKey));
  if (!rigKeypair.publicKey.equals(RIG)) {
    throw new Error('Authorized rig key public address mismatch');
  }

  state.status = 'IN_PROGRESS';
  const pre = await runPreflight();
  state.preflight = pre;
  state.initialBalances ??= pre.balances;
  persist();

  if (state.pending) {
    console.log(`Resuming pending transaction ${state.pending.label}: ${state.pending.signature}`);
    await completePending(await confirmFinalized(state.pending.signature));
  }

  if (mode === 'preflight') {
    state.status = state.steps['close-nonce'] ? 'PASS' : 'PREFLIGHT_OK';
    state.lastPreflightAt = new Date().toISOString();
    persist();
    console.log(
      `PREFLIGHT OK rig=${pre.balances.rigLamports} lamports, usdc=${pre.balances.rigUsdcRaw}, R2 txIndex=${pre.r2.transactionIndex}, nonceRent=${pre.rents['80']}, nonceExists=${pre.nonceAccount.exists}`,
    );
  } else {
    const nonceRent = nativeInteger(pre.rents['80']);

    // Step 1: Create deterministic durable nonce account owned by RIG.
    if (!state.steps['create-nonce']) {
      const existingNonce = await readVerifiedNonce();
      if (existingNonce.exists) {
        throw new Error(
          `Nonce account ${noncePubkey.toBase58()} already exists on chain without a create-nonce receipt`,
        );
      }
      const res = await simulateAndSend({
        label: 'create-nonce',
        instructions: buildCreateNonceInstructions({
          payer: RIG,
          noncePubkey,
          seed: NONCE_SEED,
          lamports: nonceRent,
        }),
        maxSol: nonceRent + 25_000n,
        programId: SYSTEM_PROGRAM_ID.toBase58(),
      });
      if (res.simulatedError) {
        throw new Error(`SIMULATION_REFUSAL create-nonce: ${JSON.stringify(res.simulatedError)}`);
      }
      console.log(`Step 1/5 create-nonce finalized: ${res.record.signature}`);
    }

    if (!state.nonceAfterCreate) {
      const created = await readVerifiedNonce();
      if (!created.exists || created.authority !== RIG.toBase58()) {
        throw new Error('Created nonce account missing or wrong authority');
      }
      state.nonceAfterCreate = created;
      persist();
    }

    // Step 2 (read-only): Probe authority filter on BOTH public endpoints while nonce account is live.
    if (!state.authorityFilterWhileOpen) {
      state.authorityFilterWhileOpen = await probeAuthorityFilter('while-open');
      persist();
      console.log(
        'Authority filter (while open):',
        state.authorityFilterWhileOpen.perEndpoint.map((r) => `${r.endpoint}=${r.status}(${r.matchedCount})`).join(', '),
      );
    }

    // Step 3: Create VaultTransaction (inner Memo) + Active Proposal on R2 (with collision retry).
    if (!state.steps['create-proposal']) {
      let createdRecord = null;
      for (let attempt = 1; attempt <= 5; attempt++) {
        const r2Now = await readVerifiedR2();
        const txIndex = r2Now.transactionIndex + 1n;
        const [txPda] = squads.getTransactionPda({ multisigPda: R2_MULTISIG, index: txIndex });
        const [proposalPda] = squads.getProposalPda({ multisigPda: R2_MULTISIG, transactionIndex: txIndex });
        const res = await simulateAndSend({
          label: 'create-proposal',
          instructions: buildCreateProposalInstructions({
            multisig: R2_MULTISIG,
            vault: R2_VAULT,
            creator: RIG,
            transactionIndex: txIndex,
          }),
          maxSol: 5_000_000n,
          programId: SQUADS_PROGRAM_ID.toBase58(),
          meta: {
            proposal: {
              transactionIndex: String(txIndex),
              transactionPda: txPda.toBase58(),
              proposalPda: proposalPda.toBase58(),
            },
          },
        });
        if (!res.simulatedError) {
          createdRecord = res.record;
          break;
        }
        console.warn(`create-proposal attempt ${attempt} simulation failed (re-reading R2 index):`, res.simulatedError);
        if (attempt === 5) {
          throw new Error(`SIMULATION_REFUSAL create-proposal after 5 attempts: ${JSON.stringify(res.simulatedError)}`);
        }
        await pause(2_000);
      }
      console.log(
        `Step 2/5 create-proposal finalized (index=${state.proposal.transactionIndex}): ${createdRecord.signature}`,
      );
    }

    const txIndex = BigInt(state.proposal.transactionIndex);
    const txPda = new PublicKey(state.proposal.transactionPda);
    const proposalPda = new PublicKey(state.proposal.proposalPda);

    // Step 4: Approve the R2 proposal using AdvanceNonceAccount at instruction 0 and blockhash = stored nonce.
    if (!state.steps['approve-nonce']) {
      const checkAccounts = await verified([R2_MULTISIG, txPda, proposalPda, noncePubkey]);
      if (!checkAccounts.accounts[1] || !checkAccounts.accounts[2] || !checkAccounts.accounts[3]) {
        throw new Error('Required R2 proposal or nonce account absent before approve-nonce');
      }
      const [prop] = squads.accounts.Proposal.deserialize(Buffer.from(checkAccounts.accounts[2].data, 'base64'));
      if (prop.status.__kind !== 'Active') {
        throw new Error(`Expected Active proposal before approve-nonce, found ${prop.status.__kind}`);
      }
      const nonceState = await readVerifiedNonce();
      if (!nonceState.exists || nonceState.authority !== RIG.toBase58()) {
        throw new Error('Nonce account absent or authority mismatch before approve-nonce');
      }
      state.nonceBeforeAdvance = nonceState;
      persist();

      const res = await simulateAndSend({
        label: 'approve-nonce',
        instructions: buildApproveWithNonceInstructions({
          multisig: R2_MULTISIG,
          transactionIndex: txIndex,
          member: RIG,
          noncePubkey,
        }),
        maxSol: 50_000n,
        programId: SQUADS_PROGRAM_ID.toBase58(),
        recentBlockhash: nonceState.nonce,
        nonceFirst: true,
        saveWire: true,
      });
      if (res.simulatedError) {
        throw new Error(`SIMULATION_REFUSAL approve-nonce: ${JSON.stringify(res.simulatedError)}`);
      }
      console.log(`Step 3/5 approve-nonce finalized: ${res.record.signature}`);
    }

    if (!state.nonceAfterAdvance) {
      const afterNonce = await readVerifiedNonce();
      if (!afterNonce.exists) throw new Error('Nonce account unexpectedly closed after approve-nonce');
      if (afterNonce.nonce === state.nonceBeforeAdvance.nonce) {
        throw new Error('Durable nonce did not advance after approve-nonce');
      }
      // Verify the finalized wire bytes with `@opensquadron/squads` directly.
      const wireTx = JSON.parse(readFileSync(state.steps['approve-nonce'].wireTransaction.path, 'utf8'));
      const parsedWire = parseWireTransaction(wireTx.transaction[0]);
      if (!advancesNonceFirst(parsedWire)) {
        throw new Error('Finalized approve-nonce transaction failed advancesNonceFirst check');
      }
      if (parsedWire.recentBlockhash !== state.nonceBeforeAdvance.nonce) {
        throw new Error('Finalized approve-nonce recentBlockhash does not match pre-advance nonce value');
      }
      state.nonceAfterAdvance = afterNonce;
      state.approveWireVerification = {
        recentBlockhashMatchesInitialNonce: true,
        advancesNonceFirst: true,
        instructionCount: parsedWire.instructions.length,
        instruction0ProgramId: parsedWire.instructions[0].programId,
        instruction1ProgramId: parsedWire.instructions[1]?.programId ?? null,
      };
      persist();
    }

    // Step 5 (read-only): Run live per-proposal signature scan + H6 health check while nonce account is open.
    if (!state.scanWhileOpen) {
      state.scanWhileOpen = await runLiveDetectionScan('while-open');
      persist();
      console.log(
        `Live scan (while open): H6=${state.scanWhileOpen.findings.loadHealthH6?.verdict}, primaryFlagged=${state.scanWhileOpen.perProposalScan.primary.flaggedTargetApproval}, secondaryFlagged=${state.scanWhileOpen.perProposalScan.secondary.flaggedTargetApproval}`,
      );
    }

    // Step 6: Cancel the Approved R2 proposal via proposalCancelV2 so no unexecuted Approved proposal lingers.
    if (!state.steps['cancel-proposal']) {
      const checkProp = await verified([proposalPda]);
      const [prop] = squads.accounts.Proposal.deserialize(Buffer.from(checkProp.accounts[0].data, 'base64'));
      if (prop.status.__kind !== 'Approved') {
        throw new Error(`Expected Approved proposal before cancel-proposal, found ${prop.status.__kind}`);
      }
      const res = await simulateAndSend({
        label: 'cancel-proposal',
        instructions: buildCancelProposalInstructions({
          multisig: R2_MULTISIG,
          transactionIndex: txIndex,
          member: RIG,
        }),
        maxSol: 50_000n,
        programId: SQUADS_PROGRAM_ID.toBase58(),
      });
      if (res.simulatedError) {
        throw new Error(`SIMULATION_REFUSAL cancel-proposal: ${JSON.stringify(res.simulatedError)}`);
      }
      console.log(`Step 4/5 cancel-proposal finalized: ${res.record.signature}`);
    }

    // Step 7: Close the durable nonce account and return 100% of its rent to RIG.
    if (!state.steps['close-nonce']) {
      const liveNonce = await readVerifiedNonce();
      if (!liveNonce.exists) {
        throw new Error('Nonce account already absent without a close-nonce receipt');
      }
      const res = await simulateAndSend({
        label: 'close-nonce',
        instructions: buildCloseNonceInstructions({
          noncePubkey,
          authority: RIG,
          recipient: RIG,
          lamports: nativeInteger(liveNonce.lamports),
        }),
        maxSol: 50_000n,
        programId: SYSTEM_PROGRAM_ID.toBase58(),
      });
      if (res.simulatedError) {
        throw new Error(`SIMULATION_REFUSAL close-nonce: ${JSON.stringify(res.simulatedError)}`);
      }
      console.log(`Step 5/5 close-nonce finalized: ${res.record.signature}`);
    }

    // Final verified reads: nonce account is closed, rent returned, R2 vault untouched, H6 still flags approval.
    const finalNonceState = await readVerifiedNonce();
    if (finalNonceState.exists) {
      throw new Error('Nonce account still exists after close-nonce');
    }
    state.finalNonceState = finalNonceState;
    state.authorityFilterAfterClose = await probeAuthorityFilter('after-close');
    state.scanAfterClose = await runLiveDetectionScan('after-close');
    state.finalBalances = await readBalances();

    const finalRead = await verified([noncePubkey, txPda, proposalPda, R2_VAULT, usdcAta(R2_VAULT)]);
    const accountSpecs = [
      { address: noncePubkey.toBase58(), role: 'durable nonce account (closed; rent returned to rig)' },
      { address: txPda.toBase58(), role: 'R2 VaultTransaction PDA (cancelled proposal record retained for live H6 scan)' },
      { address: proposalPda.toBase58(), role: 'R2 Proposal PDA (cancelled; preserves approval signature history)' },
      { address: R2_VAULT.toBase58(), role: 'R2 vault 0 (untouched)' },
      { address: usdcAta(R2_VAULT).toBase58(), role: 'R2 vault 0 USDC ATA (untouched; created in F-06b)' },
    ];
    state.remainingAccounts = finalRead.accounts.map((acc, i) => ({
      ...accountSpecs[i],
      exists: acc !== null,
      lamports: acc?.lamports ?? '0',
      dataBytes: acc ? Buffer.from(acc.data, 'base64').length : 0,
      programOwner: acc?.owner ?? null,
    }));
    state.remainingSlots = finalRead.slots;
    state.finishedAt = new Date().toISOString();
    state.status = 'PASS';
    delete state.failure;
    persist();
    publishProof();
    console.log(
      `G-N1 PASS netSpent=${state.spent.sol} lamports (${state.spent.usdc} USDC), nonceClosed=true, proof=${PROOF_PATH}`,
    );
  }
} catch (error) {
  state.status = 'FAIL';
  state.failure = {
    message: error instanceof Error ? error.message : String(error),
    at: new Date().toISOString(),
  };
  persist();
  if (mode === 'run') {
    try {
      state.currentBalances = await readBalances();
      persist();
    } catch {
      // Best-effort snapshot on failure.
    }
    publishProof();
  }
  console.error(error instanceof Error ? error.stack : String(error));
  process.exitCode = 1;
} finally {
  if (locked) rmdirSync(LOCK_PATH);
}
