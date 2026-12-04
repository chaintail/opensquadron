#!/usr/bin/env node
// G-P1 mainnet gate runner: Squads v4 R1 vault -> Percolator open, close, withdraw, CloseAccount, sweep.
// Resumable: persists every finalized step to tools/gates/p1/state.json.
// Never prints, logs, copies or writes any secret key material.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';
import { createTransferCheckedInstruction } from '@solana/spl-token';
import * as multisig from '@sqds/multisig';
import {
  CAPS,
  ENDPOINTS,
  PERC,
  RIG_DEFAULTS,
  SIDE_LONG,
  SIDE_SHORT,
  SQUADS_PROGRAM,
  TOKEN_PROGRAM,
  TRADE_MODE_CLOSE,
  TRADE_MODE_NETTED,
  TRADE_MODE_OPEN,
  USDC_MINT,
  bilateralTradeIx,
  buildAnnotatedTxRecord,
  closeAccountIx,
  computeBilateralCounterpartyDeposit,
  computePriorityFeeMicroLamports,
  depositCollateralIx,
  formatRaw6,
  initPortfolioIx,
  isOnCurveAddress,
  legCloseCap,
  parsePortfolio,
  refreshLegIx,
  serializePortfolio,
  tradeWithMatcherIx,
  withdrawCollateralIx,
} from './lib.mjs';
import {
  createVerifiedConnectionShim,
  fetchFinalizedTransaction,
  getLatestBlockhash,
  getPortfolioRent,
  readLivePercolatorState,
  readRigAndR1State,
  readVerifiedAccounts,
  scanPortfolioOwners,
  simulateAndSendFinalized,
  waitForSignatureFinalized,
} from './rpc.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../../..');
const STATE_PATH = resolve(HERE, 'state.json');
const PROOF_PATH = resolve(ROOT, 'proof/gates/p1.json');
const DEFAULT_KEY_PATH = '/home/claude/.secrets/opensquadron/project-wallet.json';

function saveJsonAtomic(filePath, value) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n');
  renameSync(tmp, filePath);
}

function loadState() {
  if (!existsSync(STATE_PATH)) return null;
  return JSON.parse(readFileSync(STATE_PATH, 'utf8'));
}

function loadRigKeypair() {
  const keyPath = process.env.RIG_KEY_PATH ?? DEFAULT_KEY_PATH;
  const raw = JSON.parse(readFileSync(keyPath, 'utf8'));
  const kp = Keypair.fromSecretKey(Uint8Array.from(raw));
  if (!kp.publicKey.equals(RIG_DEFAULTS.rig)) {
    throw new Error(`Loaded keypair pubkey ${kp.publicKey.toBase58()} does not match expected rig ${RIG_DEFAULTS.rig.toBase58()}`);
  }
  return kp;
}

function buildV0Tx({ payer, signers, instructions, blockhash, lookupTableAccounts = [] }) {
  const msg = new TransactionMessage({
    payerKey: payer,
    recentBlockhash: blockhash,
    instructions,
  }).compileToV0Message(lookupTableAccounts);
  const tx = new VersionedTransaction(msg);
  tx.sign(signers);
  return tx;
}

function assertR1Settings(r1) {
  const ms = r1.multisig;
  if (ms.threshold !== 1) throw new Error(`Expected R1 threshold 1, got ${ms.threshold}`);
  if (ms.timeLock !== 0) throw new Error(`Expected R1 timeLock 0, got ${ms.timeLock}`);
  if (ms.rentCollector !== RIG_DEFAULTS.r1Vault.toBase58()) {
    throw new Error(`Expected R1 rentCollector ${RIG_DEFAULTS.r1Vault.toBase58()}, got ${ms.rentCollector}`);
  }
  const rigMember = ms.members.find((m) => m.key === RIG_DEFAULTS.rig.toBase58());
  if (ms.members.length !== 1 || !rigMember || rigMember.mask !== 7) {
    throw new Error(`Unexpected R1 members: ${JSON.stringify(ms.members)}`);
  }
}

function runningOutflowFromState(state) {
  let lamports = 0n;
  let usdc = 0n;
  let peakLamports = 0n;
  let peakUsdc = 0n;
  for (const tx of state.transactions ?? []) {
    lamports += BigInt(tx.rigOutflow.lamports);
    usdc += BigInt(tx.rigOutflow.usdc);
    if (lamports > peakLamports) peakLamports = lamports;
    if (usdc > peakUsdc) peakUsdc = usdc;
  }
  return { lamports, usdc, peakLamports, peakUsdc };
}

function recordCompletedTx(state, record) {
  state.transactions.push(record);
  state.pendingTx = null;
  const totals = runningOutflowFromState(state);
  state.outflow = {
    runningLamports: String(totals.lamports),
    runningUsdc: String(totals.usdc),
    peakLamports: String(totals.peakLamports),
    peakUsdc: String(totals.peakUsdc),
  };
  saveJsonAtomic(STATE_PATH, state);
}

async function sendStep({
  state,
  rigKeypair,
  name,
  programId,
  instructions,
  extraSigners = [],
  lookupTableAccounts = [],
  cuLimit,
  targetPriorityLamports = 8_000n,
  plannedOutflow,
  extraRecord = {},
}) {
  const { microLamports, priorityFeeLamports } = computePriorityFeeMicroLamports(cuLimit, targetPriorityLamports);
  const fullIxs = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: cuLimit }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports }),
    ...instructions,
  ];
  const beforeSnap = await readRigAndR1State({ commitment: 'finalized', minSlot: state.lastSlot ?? 0 });
  const signers = [rigKeypair, ...extraSigners.filter((k) => !k.publicKey.equals(rigKeypair.publicKey))];
  const running = runningOutflowFromState(state);

  let result;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const { blockhash, lastValidBlockHeight } = await getLatestBlockhash();
    const tx = buildV0Tx({
      payer: rigKeypair.publicKey,
      signers,
      instructions: fullIxs,
      blockhash,
      lookupTableAccounts,
    });
    try {
      result = await simulateAndSendFinalized({
        name,
        programId,
        tx,
        lastValidBlockHeight,
        priorityFeeLamports,
        plannedOutflow,
        runningOutflow: running,
        onBeforeSend: (pending) => {
          state.pendingTx = {
            ...pending,
            createdAtUtc: new Date().toISOString(),
            extraRecord,
          };
          saveJsonAtomic(STATE_PATH, state);
        },
      });
      break;
    } catch (error) {
      if (error?.expired && attempt < 3) {
        console.warn(`[WARN] ${name} expired without landing (attempt ${attempt}/3); retrying with fresh blockhash.`);
        state.pendingTx = null;
        saveJsonAtomic(STATE_PATH, state);
        continue;
      }
      throw error;
    }
  }

  const afterSnap = await readRigAndR1State({ commitment: 'finalized', minSlot: result.slot });
  state.lastSlot = Math.max(state.lastSlot ?? 0, result.slot);

  const record = buildAnnotatedTxRecord({
    name,
    signature: result.signature,
    programId,
    signer: RIG_DEFAULTS.rig.toBase58(),
    expectedError: null,
    slot: result.slot,
    txBytes: result.txBytes,
    accountCount: result.delta.accountCount,
    computeUnits: result.delta.computeUnits,
    maxInvokeDepth: result.delta.maxInvokeDepth,
    feeLamports: result.delta.feeLamports,
    priorityFeeLamports,
    rigOutflowLamports: result.delta.lamportsOutflow,
    rigOutflowUsdc: result.delta.usdcOutflow,
    before: {
      rigLamports: String(beforeSnap.rig.lamports),
      rigUsdc: String(beforeSnap.rig.usdc),
      r1VaultLamports: String(beforeSnap.r1.vaultLamports),
      r1Usdc: String(beforeSnap.r1.usdc),
      slots: beforeSnap.slots,
    },
    after: {
      rigLamports: String(afterSnap.rig.lamports),
      rigUsdc: String(afterSnap.rig.usdc),
      r1VaultLamports: String(afterSnap.r1.vaultLamports),
      r1Usdc: String(afterSnap.r1.usdc),
      slots: afterSnap.slots,
    },
    simulation: result.simulation,
    extra: extraRecord,
  });

  recordCompletedTx(state, record);
  console.log(
    `[OK] ${name}: sig=${result.signature} slot=${result.slot} bytes=${result.txBytes} accts=${result.delta.accountCount} cu=${result.delta.computeUnits} depth=${result.delta.maxInvokeDepth} rigDelta=(${result.delta.lamportsOutflow} lamports, ${result.delta.usdcOutflow} usdc)`,
  );
  return { record, result, afterSnap };
}

async function createProposeApproveVt({
  state,
  rigKeypair,
  name,
  buildInnerForIndex,
  ephemeralSigners = 0,
  cuLimit = 180_000,
  plannedLamports = 9_000_000n,
}) {
  // Retry up to 3 times on Squads transaction_index collision (another task may use R1 concurrently).
  for (let attempt = 1; attempt <= 3; attempt++) {
    const snap = await readRigAndR1State({ commitment: 'finalized', minSlot: state.lastSlot ?? 0 });
    assertR1Settings(snap.r1);
    const idx = snap.r1.multisig.transactionIndex + 1n;
    const [transactionPda] = multisig.getTransactionPda({ multisigPda: RIG_DEFAULTS.r1Multisig, index: idx });
    const [proposalPda] = multisig.getProposalPda({ multisigPda: RIG_DEFAULTS.r1Multisig, transactionIndex: idx });
    const [ephemeral0] = multisig.getEphemeralSignerPda({ transactionPda, ephemeralSignerIndex: 0 });

    const { inner, meta = {} } = await buildInnerForIndex({ idx, transactionPda, proposalPda, ephemeral0, snap });
    const innerMsg = new TransactionMessage({
      payerKey: RIG_DEFAULTS.r1Vault,
      recentBlockhash: PublicKey.default.toBase58(),
      instructions: inner,
    });
    const innerMsgBytes = multisig.utils.transactionMessageToMultisigTransactionMessageBytes({
      message: innerMsg,
      addressLookupTableAccounts: [],
      vaultPda: RIG_DEFAULTS.r1Vault,
    }).length;

    const createIx = multisig.instructions.vaultTransactionCreate({
      multisigPda: RIG_DEFAULTS.r1Multisig,
      transactionIndex: idx,
      creator: rigKeypair.publicKey,
      rentPayer: rigKeypair.publicKey,
      vaultIndex: 0,
      ephemeralSigners,
      transactionMessage: innerMsg,
      addressLookupTableAccounts: [],
    });
    const proposeIx = multisig.instructions.proposalCreate({
      multisigPda: RIG_DEFAULTS.r1Multisig,
      transactionIndex: idx,
      creator: rigKeypair.publicKey,
      rentPayer: rigKeypair.publicKey,
    });
    const approveIx = multisig.instructions.proposalApprove({
      multisigPda: RIG_DEFAULTS.r1Multisig,
      transactionIndex: idx,
      member: rigKeypair.publicKey,
    });

    try {
      const sent = await sendStep({
        state,
        rigKeypair,
        name,
        programId: SQUADS_PROGRAM.toBase58(),
        instructions: [createIx, proposeIx, approveIx],
        cuLimit,
        plannedOutflow: { lamports: plannedLamports, usdc: 0n },
        extraRecord: {
          squads: {
            transactionIndex: String(idx),
            transactionPda: transactionPda.toBase58(),
            proposalPda: proposalPda.toBase58(),
            ephemeralSigners,
            ...(ephemeralSigners > 0 ? { ephemeral0: ephemeral0.toBase58() } : {}),
            innerMsgBytes,
          },
          ...meta,
        },
      });
      return {
        idx,
        transactionPda: transactionPda.toBase58(),
        proposalPda: proposalPda.toBase58(),
        ephemeral0: ephemeralSigners > 0 ? ephemeral0.toBase58() : null,
        innerMsgBytes,
        slot: sent.result.slot,
        signature: sent.result.signature,
        meta,
      };
    } catch (error) {
      const msg = error?.message ?? '';
      if (attempt < 3 && /already in use|ConstraintSeeds|expired/i.test(msg)) {
        console.warn(`[WARN] ${name} attempt ${attempt} collided/expired, retrying with fresh R1 index: ${msg}`);
        continue;
      }
      throw error;
    }
  }
  throw new Error(`${name}: exhausted retries`);
}

async function executeVt({
  state,
  rigKeypair,
  name,
  idx,
  minSlot,
  outerPrelude = [],
  cuLimit = 180_000,
  extraRecord = {},
}) {
  const connectionShim = createVerifiedConnectionShim({ commitment: 'finalized', minSlot });
  const { instruction, lookupTableAccounts } = await multisig.instructions.vaultTransactionExecute({
    connection: connectionShim,
    multisigPda: RIG_DEFAULTS.r1Multisig,
    transactionIndex: BigInt(idx),
    member: rigKeypair.publicKey,
  });
  return sendStep({
    state,
    rigKeypair,
    name,
    programId: SQUADS_PROGRAM.toBase58(),
    instructions: [...outerPrelude, instruction],
    lookupTableAccounts,
    cuLimit,
    plannedOutflow: { lamports: 25_000n, usdc: 0n },
    extraRecord: {
      squads: {
        transactionIndex: String(idx),
        outerPreludeCount: outerPrelude.length,
        lookupTableCount: lookupTableAccounts.length,
      },
      ...extraRecord,
    },
  });
}

function buildProofDocument(state) {
  const txByName = new Map((state.transactions ?? []).map((t) => [t.name, t]));
  const refOf = (name) => {
    const t = txByName.get(name);
    if (!t) return null;
    return {
      signature: t.signature,
      programId: t.programId,
      signer: t.signer,
      expectedError: t.expectedError,
      slot: t.slot,
      txBytes: t.txBytes,
      accountCount: t.accountCount,
      computeUnits: t.computeUnits,
      maxInvokeDepth: t.maxInvokeDepth,
    };
  };

  const totals = runningOutflowFromState(state);
  const vaultReturnedRaw = BigInt(state.steps.vtExitCreate?.withdrawAmount ?? '0');
  const vaultDeltaUsdcRaw = CAPS.vaultDepositUsdc - vaultReturnedRaw;
  const absDelta = vaultDeltaUsdcRaw < 0n ? -vaultDeltaUsdcRaw : vaultDeltaUsdcRaw;

  const passed =
    state.status === 'pass' &&
    Boolean(txByName.get('vt-open-execute')) &&
    Boolean(txByName.get('vt-close-execute')) &&
    Boolean(txByName.get('vt-exit-execute')) &&
    Boolean(txByName.get('vt-sweep-execute')) &&
    state.afterOpen?.vaultPortfolio?.owner === RIG_DEFAULTS.r1Vault.toBase58() &&
    state.afterOpen?.vaultPortfolio?.ownerOffCurve === true &&
    state.afterExit?.vaultPortfolioClosed === true &&
    (state.path !== 'bilateral' || state.afterCpExit?.counterpartyPortfolioClosed === true) &&
    absDelta <= CAPS.vaultReturnToleranceUsdc &&
    (state.afterOwnerScan?.ownedByR1Vault?.length ?? 1) === 0 &&
    (state.afterOwnerScan?.ownedByRig?.length ?? 1) === 0;

  return {
    gate: 'G-P1',
    status: passed ? 'pass' : state.status ?? 'fail',
    ...(passed ? {} : { reason: state.failureReason ?? 'G-P1 did not complete all acceptance criteria' }),
    kind: 'mainnet',
    network: 'mainnet-beta',
    path: state.path,
    ammCloseAllowedAtStart: state.ammCloseAllowed,
    completedAtUtc: state.completedAtUtc ?? new Date().toISOString(),
    endpoints: ENDPOINTS,
    programs: {
      percolatorCore: PERC.core.toBase58(),
      oracleAmmMatcher: PERC.matcher.toBase58(),
      oracleAdapter: PERC.adapter.toBase58(),
      squadsV4: SQUADS_PROGRAM.toBase58(),
      dex: PERC.dex.toBase58(),
      dexVault: PERC.dexVault.toBase58(),
      btcMarket: PERC.btcMarket.toBase58(),
      ethMarket: PERC.ethMarket.toBase58(),
    },
    rig: {
      address: RIG_DEFAULTS.rig.toBase58(),
      usdcTokenAccount: RIG_DEFAULTS.rigUsdcAta.toBase58(),
      r1Multisig: RIG_DEFAULTS.r1Multisig.toBase58(),
      r1Vault: RIG_DEFAULTS.r1Vault.toBase58(),
      r1UsdcTokenAccount: RIG_DEFAULTS.r1UsdcAta.toBase58(),
    },
    caps: {
      lamports: String(CAPS.lamports),
      usdc: String(CAPS.usdc),
      priorityFeeLamportsPerTx: String(CAPS.priorityFeeLamports),
      vaultDepositUsdc: String(CAPS.vaultDepositUsdc),
      vaultReturnToleranceUsdc: String(CAPS.vaultReturnToleranceUsdc),
    },
    rigBalances: {
      before: state.initial,
      after: state.final,
      taskOutflow: {
        peakLamports: String(totals.peakLamports),
        peakUsdc: String(totals.peakUsdc),
        netLamports: String(totals.lamports),
        netUsdc: String(totals.usdc),
        netUsdcFormatted: formatRaw6(totals.usdc),
        withinLamportsCap: totals.peakLamports <= CAPS.lamports && totals.lamports <= CAPS.lamports,
        withinUsdcCap: totals.peakUsdc <= CAPS.usdc && totals.usdc <= CAPS.usdc,
      },
    },
    liveMarketBefore: state.liveMarketBefore,
    ownerScan: {
      before: state.beforeOwnerScan,
      after: state.afterOwnerScan,
    },
    portfolios: {
      vaultPortfolio: state.steps.vtOpenCreate?.ephemeral0 ?? null,
      counterpartyPortfolio: state.steps.cpSetup?.portfolio ?? null,
      counterpartyOwner: state.path === 'bilateral' ? RIG_DEFAULTS.rig.toBase58() : null,
      counterpartyDepositUsdc: state.cpDeposit ?? null,
      portfolioRentLamports: state.portfolioRent,
      tradeQtyRaw: String(CAPS.tradeQty),
      closeQtyRaw: state.steps.vtCloseCreate?.meta?.closeQty ?? null,
    },
    executeTransactions: {
      open: refOf('vt-open-execute'),
      close: refOf('vt-close-execute'),
      exit: refOf('vt-exit-execute'),
      sweep: refOf('vt-sweep-execute'),
    },
    acceptanceChecks: {
      hasThreePercolatorExecutes: Boolean(
        txByName.get('vt-open-execute') && txByName.get('vt-close-execute') && txByName.get('vt-exit-execute'),
      ),
      hasVaultSweepExecute: Boolean(txByName.get('vt-sweep-execute')),
      afterOpenOwnerEqualsVault: state.afterOpen?.vaultPortfolio?.owner === RIG_DEFAULTS.r1Vault.toBase58(),
      afterOpenOwnerIsOffCurve: state.afterOpen?.vaultPortfolio?.ownerOffCurve === true,
      afterOpenVaultLegSide: state.afterOpen?.vaultPortfolio?.legs?.[0]?.side ?? null,
      afterCloseVaultLegCount: state.afterClose?.vaultPortfolio?.legCount ?? null,
      afterExitVaultPortfolioClosed: state.afterExit?.vaultPortfolioClosed === true,
      afterExitCounterpartyPortfolioClosed:
        state.path === 'bilateral' ? state.afterCpExit?.counterpartyPortfolioClosed === true : null,
      vaultDepositedUsdc: String(CAPS.vaultDepositUsdc),
      vaultReturnedUsdc: String(vaultReturnedRaw),
      vaultUsdcDiffRaw: String(vaultDeltaUsdcRaw),
      vaultUsdcBackWithinTolerance: absDelta <= CAPS.vaultReturnToleranceUsdc,
      beforeOffCurveOwnerCount: state.beforeOwnerScan?.offCurveCount ?? null,
      afterOffCurveOwnerCount: state.afterOwnerScan?.offCurveCount ?? null,
      noPercolatorAccountsRemainingForRigOrVault:
        (state.afterOwnerScan?.ownedByR1Vault?.length ?? 1) === 0 &&
        (state.afterOwnerScan?.ownedByRig?.length ?? 1) === 0,
    },
    afterOpen: state.afterOpen ?? null,
    afterClose: state.afterClose ?? null,
    afterCpExit: state.afterCpExit ?? null,
    afterExit: state.afterExit ?? null,
    remainingAtEnd: state.remainingAtEnd ?? null,
    transactions: state.transactions ?? [],
  };
}

async function reconcilePendingTx(state) {
  if (!state?.pendingTx) return;
  const p = state.pendingTx;
  console.log(`[RESUME] Checking previously pending tx ${p.name}: ${p.signature}`);
  const status = await waitForSignatureFinalized(p.signature, p.lastValidBlockHeight);
  if (status.expired) {
    console.log(`[RESUME] Pending tx ${p.name} expired without landing; clearing pendingTx.`);
    state.pendingTx = null;
    saveJsonAtomic(STATE_PATH, state);
    return;
  }
  if (status.err) {
    throw new Error(`[RESUME] Pending tx ${p.name} failed on chain: ${JSON.stringify(status.err)} (sig ${p.signature})`);
  }
  const finalizedTx = await fetchFinalizedTransaction(p.signature);
  const delta = extractRigTxDelta(finalizedTx, RIG_DEFAULTS.rig.toBase58(), RIG_DEFAULTS.rigUsdcAta.toBase58());
  const afterSnap = await readRigAndR1State({ commitment: 'finalized', minSlot: finalizedTx.slot });
  state.lastSlot = Math.max(state.lastSlot ?? 0, finalizedTx.slot);
  const record = buildAnnotatedTxRecord({
    name: p.name,
    signature: p.signature,
    programId: p.programId,
    signer: RIG_DEFAULTS.rig.toBase58(),
    expectedError: null,
    slot: finalizedTx.slot,
    txBytes: p.txBytes,
    accountCount: delta.accountCount,
    computeUnits: delta.computeUnits,
    maxInvokeDepth: delta.maxInvokeDepth,
    feeLamports: delta.feeLamports,
    priorityFeeLamports: BigInt(p.priorityFeeLamports),
    rigOutflowLamports: delta.lamportsOutflow,
    rigOutflowUsdc: delta.usdcOutflow,
    before: null,
    after: {
      rigLamports: String(afterSnap.rig.lamports),
      rigUsdc: String(afterSnap.rig.usdc),
      r1VaultLamports: String(afterSnap.r1.vaultLamports),
      r1Usdc: String(afterSnap.r1.usdc),
      slots: afterSnap.slots,
    },
    simulation: p.simulation,
    extra: p.extraRecord ?? {},
  });
  recordCompletedTx(state, record);
  // Restore step marker from reconciled tx name
  const stepMap = {
    'fund-vault': ['fundVault', { done: true, signature: p.signature, slot: finalizedTx.slot }],
    'cp-setup': ['cpSetup', { done: true, signature: p.signature, slot: finalizedTx.slot, portfolio: p.extraRecord?.portfolio }],
    'vt-open-create': ['vtOpenCreate', { done: true, signature: p.signature, slot: finalizedTx.slot, ...(p.extraRecord?.squads ?? {}) }],
    'vt-open-execute': ['vtOpenExecute', { done: true, signature: p.signature, slot: finalizedTx.slot }],
    'vt-close-create': ['vtCloseCreate', { done: true, signature: p.signature, slot: finalizedTx.slot, ...(p.extraRecord?.squads ?? {}), meta: p.extraRecord }],
    'vt-close-execute': ['vtCloseExecute', { done: true, signature: p.signature, slot: finalizedTx.slot }],
    'cp-exit': ['cpExit', { done: true, signature: p.signature, slot: finalizedTx.slot }],
    'vt-exit-create': ['vtExitCreate', { done: true, signature: p.signature, slot: finalizedTx.slot, ...(p.extraRecord?.squads ?? {}), withdrawAmount: p.extraRecord?.withdrawAmount }],
    'vt-exit-execute': ['vtExitExecute', { done: true, signature: p.signature, slot: finalizedTx.slot }],
    'close-squads-accounts': ['closeSquadsAccounts', { done: true, signature: p.signature, slot: finalizedTx.slot, reclaimedLamports: p.extraRecord?.reclaimedLamports }],
    'vt-sweep-create': ['vtSweepCreate', { done: true, signature: p.signature, slot: finalizedTx.slot, ...(p.extraRecord?.squads ?? {}) }],
    'vt-sweep-execute': ['vtSweepExecute', { done: true, signature: p.signature, slot: finalizedTx.slot }],
  };
  if (stepMap[p.name]) {
    const [k, v] = stepMap[p.name];
    state.steps[k] = v;
    saveJsonAtomic(STATE_PATH, state);
  }
  console.log(`[RESUME] Reconciled finalized tx ${p.name}: ${p.signature} at slot ${finalizedTx.slot}`);
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const dryRun = args.has('--dry-run');
  const live = args.has('--live');
  const writeProofOnly = args.has('--write-proof');
  if (!dryRun && !live && !writeProofOnly) {
    console.error('Usage: node tools/gates/p1/run.mjs --dry-run | --live | --write-proof');
    process.exit(2);
  }

  if (writeProofOnly) {
    const state = loadState();
    if (!state) throw new Error(`No state file at ${STATE_PATH}`);
    const proof = buildProofDocument(state);
    saveJsonAtomic(PROOF_PATH, proof);
    console.log(`Wrote ${PROOF_PATH} (status=${proof.status})`);
    return;
  }

  console.log('=== Step 0: Live dual-endpoint Percolator state & pre-flight check ===');
  const liveMarket = await readLivePercolatorState();
  const rigAndR1 = await readRigAndR1State({ commitment: 'finalized' });
  assertR1Settings(rigAndR1.r1);
  const portfolioRent = await getPortfolioRent();
  const beforeScan = await scanPortfolioOwners();

  const pathChoice = liveMarket.ammCloseAllowed ? 'amm' : 'bilateral';
  console.log(`AMM_CLOSE_ALLOWED=${liveMarket.ammCloseAllowed} -> PATH=${pathChoice}`);
  console.log(
    `BTC mark=$${formatRaw6(liveMarket.btcMarket.markPrice)} adlShort=${liveMarket.btcMarket.adlShort} adlLong=${liveMarket.btcMarket.adlLong} oiShort=${liveMarket.btcMarket.oiShort} rawBasisShort=${liveMarket.btcMarket.rawBasisShort}`,
  );
  console.log(
    `RIG: lamports=${rigAndR1.rig.lamports} usdc=${rigAndR1.rig.usdc} | R1 vault: lamports=${rigAndR1.r1.vaultLamports} usdc=${rigAndR1.r1.usdc} txIndex=${rigAndR1.r1.multisig.transactionIndex}`,
  );
  console.log(
    `OWNER_SCAN_BEFORE: portfolios=${beforeScan.portfolioCount} uniqueOwners=${beforeScan.uniqueOwnerCount} offCurve=${beforeScan.offCurveCount} ownedByR1Vault=${beforeScan.ownedByR1Vault.length} ownedByRig=${beforeScan.ownedByRig.length}`,
  );

  let cpCalc = null;
  if (pathChoice === 'bilateral') {
    if (
      liveMarket.btcMarket.status !== 0 ||
      liveMarket.btcMarket.deficitMode !== 0 ||
      liveMarket.btcMarket.oiShort === 0n ||
      liveMarket.btcMarket.rawBasisShort === 0n
    ) {
      const skipped = {
        gate: 'G-P1',
        status: 'skipped',
        reason: 'skipped: no close path (AMM close refused and BTC market bilateral preconditions unmet)',
        kind: 'mainnet',
        network: 'mainnet-beta',
        endpoints: ENDPOINTS,
        liveMarketBefore: liveMarket.endpoints,
        ownerScan: { before: beforeScan },
      };
      if (live) saveJsonAtomic(PROOF_PATH, skipped);
      console.log('SKIPPED: no close path');
      return;
    }
    cpCalc = computeBilateralCounterpartyDeposit(liveMarket.btcMarket, CAPS.tradeQty);
    console.log(
      `BILATERAL_SIZING: qty=${CAPS.tradeQty} notional=$${formatRaw6(cpCalc.notionalMicro)} im=$${formatRaw6(cpCalc.imMicro)} fee=$${formatRaw6(cpCalc.feeMicro)} vaultDeposit=$${formatRaw6(CAPS.vaultDepositUsdc)} cpDeposit=$${formatRaw6(cpCalc.deposit)} peakUsdc=$${formatRaw6(CAPS.vaultDepositUsdc + cpCalc.deposit)} (cap $${formatRaw6(CAPS.usdc)})`,
    );
  }

  if (dryRun) {
    console.log('DRY_RUN_OK: dual-endpoint pre-flight passed, no key loaded, no transactions sent.');
    return;
  }

  // ---- LIVE EXECUTION ----
  const rigKeypair = loadRigKeypair();
  let state = loadState();
  if (!state) {
    if (beforeScan.ownedByR1Vault.length > 0 || beforeScan.ownedByRig.length > 0) {
      throw new Error(
        `Unexpected pre-existing Percolator portfolio before fresh start: vault=${JSON.stringify(beforeScan.ownedByR1Vault)}, rig=${JSON.stringify(beforeScan.ownedByRig)}`,
      );
    }
    state = {
      gate: 'G-P1',
      status: 'in_progress',
      startedAtUtc: new Date().toISOString(),
      path: pathChoice,
      ammCloseAllowed: liveMarket.ammCloseAllowed,
      portfolioRent: String(portfolioRent),
      cpDeposit: cpCalc ? String(cpCalc.deposit) : null,
      liveMarketBefore: liveMarket.endpoints,
      beforeOwnerScan: beforeScan,
      initial: {
        rigLamports: String(rigAndR1.rig.lamports),
        rigUsdc: String(rigAndR1.rig.usdc),
        r1VaultLamports: String(rigAndR1.r1.vaultLamports),
        r1Usdc: String(rigAndR1.r1.usdc),
        r1TxIndex: String(rigAndR1.r1.multisig.transactionIndex),
        slots: rigAndR1.slots,
      },
      lastSlot: Math.max(...rigAndR1.slots),
      pendingTx: null,
      steps: {},
      transactions: [],
      outflow: { runningLamports: '0', runningUsdc: '0', peakLamports: '0', peakUsdc: '0' },
    };
    saveJsonAtomic(STATE_PATH, state);
  } else {
    console.log(`[RESUME] Loaded existing state (status=${state.status}, path=${state.path}, txs=${state.transactions.length})`);
    await reconcilePendingTx(state);
    if (state.status === 'pass') {
      console.log('[RESUME] G-P1 already completed with status=pass; writing proof file without sending transactions.');
      const proof = buildProofDocument(state);
      saveJsonAtomic(PROOF_PATH, proof);
      return;
    }
  }

  const rentLamports = BigInt(state.portfolioRent);
  const cpDeposit = state.cpDeposit ? BigInt(state.cpDeposit) : 0n;

  try {
    // 1. Fund R1 vault with portfolioRent SOL + 3 USDC
    if (!state.steps.fundVault?.done) {
      const sent = await sendStep({
        state,
        rigKeypair,
        name: 'fund-vault',
        programId: TOKEN_PROGRAM.toBase58(),
        instructions: [
          SystemProgram.transfer({
            fromPubkey: rigKeypair.publicKey,
            toPubkey: RIG_DEFAULTS.r1Vault,
            lamports: Number(rentLamports),
          }),
          createTransferCheckedInstruction(
            RIG_DEFAULTS.rigUsdcAta,
            USDC_MINT,
            RIG_DEFAULTS.r1UsdcAta,
            rigKeypair.publicKey,
            CAPS.vaultDepositUsdc,
            6,
          ),
        ],
        cuLimit: 40_000,
        targetPriorityLamports: 5_000n,
        plannedOutflow: { lamports: rentLamports + 15_000n, usdc: CAPS.vaultDepositUsdc },
        extraRecord: {
          fundedSolLamports: String(rentLamports),
          fundedUsdcRaw: String(CAPS.vaultDepositUsdc),
        },
      });
      state.steps.fundVault = { done: true, signature: sent.result.signature, slot: sent.result.slot };
      saveJsonAtomic(STATE_PATH, state);
    }

    // 2. Bilateral counterparty portfolio setup (owned by rig key)
    if (state.path === 'bilateral' && !state.steps.cpSetup?.done) {
      // Check chain first so a crash cannot create a second rig portfolio
      const checkScan = await scanPortfolioOwners();
      if (checkScan.ownedByRig.length > 0) {
        throw new Error(`Found existing rig portfolio on chain while cpSetup not marked done: ${JSON.stringify(checkScan.ownedByRig)}`);
      }
      const cpPflKp = Keypair.generate(); // ephemeral in-memory only; never written to disk
      const cpPubkey = cpPflKp.publicKey.toBase58();
      const sent = await sendStep({
        state,
        rigKeypair,
        name: 'cp-setup',
        programId: PERC.core.toBase58(),
        extraSigners: [cpPflKp],
        instructions: [
          SystemProgram.createAccount({
            fromPubkey: rigKeypair.publicKey,
            newAccountPubkey: cpPflKp.publicKey,
            lamports: Number(rentLamports),
            space: CAPS.portfolioSpace,
            programId: PERC.core,
          }),
          initPortfolioIx(cpPflKp.publicKey, rigKeypair.publicKey),
          depositCollateralIx(cpPflKp.publicKey, rigKeypair.publicKey, RIG_DEFAULTS.rigUsdcAta, cpDeposit),
        ],
        cuLimit: 80_000,
        targetPriorityLamports: 5_000n,
        plannedOutflow: { lamports: rentLamports + 20_000n, usdc: cpDeposit },
        extraRecord: { portfolio: cpPubkey, depositUsdcRaw: String(cpDeposit) },
      });
      // Verify cp portfolio on BOTH endpoints
      const { accounts } = await readVerifiedAccounts([cpPubkey], { commitment: 'finalized', minSlot: sent.result.slot });
      const cpParsed = parsePortfolio(accounts[0].data);
      if (cpParsed.owner !== RIG_DEFAULTS.rig.toBase58() || cpParsed.capital !== cpDeposit || cpParsed.legCount !== 0) {
        throw new Error(`Unexpected counterparty portfolio state after setup: ${JSON.stringify(serializePortfolio(cpParsed))}`);
      }
      state.steps.cpSetup = {
        done: true,
        signature: sent.result.signature,
        slot: sent.result.slot,
        portfolio: cpPubkey,
      };
      saveJsonAtomic(STATE_PATH, state);
    }

    const cpPortfolioPk = state.steps.cpSetup?.portfolio ? new PublicKey(state.steps.cpSetup.portfolio) : null;

    // 3a. VT-open create + propose + approve
    if (!state.steps.vtOpenCreate?.done) {
      const vt = await createProposeApproveVt({
        state,
        rigKeypair,
        name: 'vt-open-create',
        ephemeralSigners: 1,
        cuLimit: 180_000,
        plannedLamports: 10_000_000n,
        buildInnerForIndex: async ({ ephemeral0 }) => {
          const tradeIx =
            state.path === 'bilateral'
              ? bilateralTradeIx({
                  market: PERC.btcMarket,
                  longPortfolio: cpPortfolioPk,
                  longOwner: rigKeypair.publicKey,
                  shortPortfolio: ephemeral0,
                  shortOwner: RIG_DEFAULTS.r1Vault,
                  mode: TRADE_MODE_OPEN,
                  qty: CAPS.tradeQty,
                  execPrice: 0n,
                })
              : tradeWithMatcherIx(
                  ephemeral0,
                  RIG_DEFAULTS.r1Vault,
                  [
                    {
                      market: PERC.btcMarket,
                      mode: TRADE_MODE_NETTED,
                      takerIsLong: false,
                      maxQty: CAPS.tradeQty,
                      limitPrice: ((await readLivePercolatorState()).btcMarket.markPrice * 98n) / 100n,
                    },
                  ],
                  [PERC.btcFeed, PERC.ethMarket],
                );
          return {
            inner: [
              SystemProgram.createAccount({
                fromPubkey: RIG_DEFAULTS.r1Vault,
                newAccountPubkey: ephemeral0,
                lamports: Number(rentLamports),
                space: CAPS.portfolioSpace,
                programId: PERC.core,
              }),
              initPortfolioIx(ephemeral0, RIG_DEFAULTS.r1Vault),
              depositCollateralIx(ephemeral0, RIG_DEFAULTS.r1Vault, RIG_DEFAULTS.r1UsdcAta, CAPS.vaultDepositUsdc),
              tradeIx,
            ],
            meta: { vaultPortfolio: ephemeral0.toBase58(), tradeQty: String(CAPS.tradeQty) },
          };
        },
      });
      state.steps.vtOpenCreate = {
        done: true,
        signature: vt.signature,
        slot: vt.slot,
        transactionIndex: String(vt.idx),
        transactionPda: vt.transactionPda,
        proposalPda: vt.proposalPda,
        ephemeral0: vt.ephemeral0,
        innerMsgBytes: vt.innerMsgBytes,
      };
      saveJsonAtomic(STATE_PATH, state);
    }

    const e0Pk = new PublicKey(state.steps.vtOpenCreate.ephemeral0);

    // 3b. VT-open execute
    if (!state.steps.vtOpenExecute?.done) {
      let outerPrelude = [];
      if (state.path === 'amm') {
        const cur = await readLivePercolatorState();
        outerPrelude = cur.lpPortfolio.legs
          .filter((l) => l.side !== 0)
          .map((l) => refreshLegIx(new PublicKey(l.market), PERC.lpPortfolio));
      }
      const sent = await executeVt({
        state,
        rigKeypair,
        name: 'vt-open-execute',
        idx: state.steps.vtOpenCreate.transactionIndex,
        minSlot: state.steps.vtOpenCreate.slot,
        outerPrelude,
        cuLimit: 180_000,
      });

      const checkAddrs = state.path === 'bilateral' ? [e0Pk.toBase58(), cpPortfolioPk.toBase58()] : [e0Pk.toBase58()];
      const { slots, accounts } = await readVerifiedAccounts(checkAddrs, {
        commitment: 'finalized',
        minSlot: sent.result.slot,
      });
      const e0Parsed = parsePortfolio(accounts[0].data);
      const cpParsed = state.path === 'bilateral' ? parsePortfolio(accounts[1].data) : null;
      if (e0Parsed.owner !== RIG_DEFAULTS.r1Vault.toBase58()) {
        throw new Error(`Post-open E0 owner mismatch: expected ${RIG_DEFAULTS.r1Vault.toBase58()}, got ${e0Parsed.owner}`);
      }
      if (isOnCurveAddress(e0Parsed.owner)) {
        throw new Error(`Post-open E0 owner is unexpectedly on-curve: ${e0Parsed.owner}`);
      }
      if (e0Parsed.legCount !== 1 || e0Parsed.legs[0]?.side !== SIDE_SHORT) {
        throw new Error(`Post-open E0 missing expected short leg: ${JSON.stringify(serializePortfolio(e0Parsed))}`);
      }
      const matcherInvoked = sent.result.logs.some((l) => l.includes(PERC.matcher.toBase58()));
      if (state.path === 'bilateral' && matcherInvoked) {
        throw new Error('Unexpected OracleAmm matcher invocation on bilateral open');
      }
      state.afterOpen = {
        slots,
        matcherInvoked,
        vaultPortfolioAddress: e0Pk.toBase58(),
        vaultPortfolio: serializePortfolio(e0Parsed),
        counterpartyPortfolio: serializePortfolio(cpParsed),
        tradeLogs: sent.result.logs.filter((l) => /Program data:|Program log:/.test(l)).slice(0, 8),
      };
      state.steps.vtOpenExecute = { done: true, signature: sent.result.signature, slot: sent.result.slot };
      saveJsonAtomic(STATE_PATH, state);
    }

    // 4a. VT-close create + propose + approve (immediately after open finalizes to minimize price drift)
    if (!state.steps.vtCloseCreate?.done) {
      const vt = await createProposeApproveVt({
        state,
        rigKeypair,
        name: 'vt-close-create',
        ephemeralSigners: 0,
        cuLimit: 150_000,
        plannedLamports: 8_000_000n,
        buildInnerForIndex: async () => {
          const curMarket = await readLivePercolatorState();
          const checkAddrs = state.path === 'bilateral' ? [e0Pk.toBase58(), cpPortfolioPk.toBase58()] : [e0Pk.toBase58()];
          const { accounts } = await readVerifiedAccounts(checkAddrs, {
            commitment: 'finalized',
            minSlot: state.steps.vtOpenExecute.slot,
          });
          const e0Parsed = parsePortfolio(accounts[0].data);
          if (state.path === 'bilateral') {
            const cpParsed = parsePortfolio(accounts[1].data);
            const capVault = legCloseCap(curMarket.btcMarket, e0Parsed, PERC.btcMarket.toBase58(), SIDE_SHORT);
            const capCp = legCloseCap(curMarket.btcMarket, cpParsed, PERC.btcMarket.toBase58(), SIDE_LONG);
            const closeQty = capVault < capCp ? capVault : capCp;
            if (closeQty <= 0n) {
              throw new Error(`Computed invalid closeQty=${closeQty} (capVault=${capVault}, capCp=${capCp})`);
            }
            return {
              inner: [
                bilateralTradeIx({
                  market: PERC.btcMarket,
                  longPortfolio: cpPortfolioPk,
                  longOwner: rigKeypair.publicKey,
                  shortPortfolio: e0Pk,
                  shortOwner: RIG_DEFAULTS.r1Vault,
                  mode: TRADE_MODE_CLOSE,
                  qty: closeQty,
                  execPrice: 0n,
                }),
              ],
              meta: {
                closeQty: String(closeQty),
                vaultShortCloseCap: String(capVault),
                counterpartyLongCloseCap: String(capCp),
              },
            };
          }
          return {
            inner: [
              tradeWithMatcherIx(
                e0Pk,
                RIG_DEFAULTS.r1Vault,
                [
                  {
                    market: PERC.btcMarket,
                    mode: TRADE_MODE_NETTED,
                    takerIsLong: true,
                    maxQty: CAPS.tradeQty,
                    limitPrice: (curMarket.btcMarket.markPrice * 102n) / 100n,
                  },
                ],
                [PERC.btcFeed, PERC.ethMarket],
              ),
            ],
            meta: { closeQty: String(CAPS.tradeQty) },
          };
        },
      });
      state.steps.vtCloseCreate = {
        done: true,
        signature: vt.signature,
        slot: vt.slot,
        transactionIndex: String(vt.idx),
        transactionPda: vt.transactionPda,
        proposalPda: vt.proposalPda,
        innerMsgBytes: vt.innerMsgBytes,
        meta: vt.meta,
      };
      saveJsonAtomic(STATE_PATH, state);
    }

    // 4b. VT-close execute
    if (!state.steps.vtCloseExecute?.done) {
      let outerPrelude = [];
      if (state.path === 'amm') {
        const cur = await readLivePercolatorState();
        outerPrelude = cur.lpPortfolio.legs
          .filter((l) => l.side !== 0)
          .map((l) => refreshLegIx(new PublicKey(l.market), PERC.lpPortfolio));
      }
      const sent = await executeVt({
        state,
        rigKeypair,
        name: 'vt-close-execute',
        idx: state.steps.vtCloseCreate.transactionIndex,
        minSlot: state.steps.vtCloseCreate.slot,
        outerPrelude,
        cuLimit: 140_000,
      });

      const checkAddrs = state.path === 'bilateral' ? [e0Pk.toBase58(), cpPortfolioPk.toBase58()] : [e0Pk.toBase58()];
      const { slots, accounts } = await readVerifiedAccounts(checkAddrs, {
        commitment: 'finalized',
        minSlot: sent.result.slot,
      });
      const e0Parsed = parsePortfolio(accounts[0].data);
      const cpParsed = state.path === 'bilateral' ? parsePortfolio(accounts[1].data) : null;
      const matcherInvoked = sent.result.logs.some((l) => l.includes(PERC.matcher.toBase58()));
      if (state.path === 'bilateral' && matcherInvoked) {
        throw new Error('Unexpected OracleAmm matcher invocation on bilateral close');
      }
      state.afterClose = {
        slots,
        matcherInvoked,
        vaultPortfolio: serializePortfolio(e0Parsed),
        counterpartyPortfolio: serializePortfolio(cpParsed),
        tradeLogs: sent.result.logs.filter((l) => /Program data:|Program log:/.test(l)).slice(0, 8),
      };
      state.steps.vtCloseExecute = { done: true, signature: sent.result.signature, slot: sent.result.slot };
      saveJsonAtomic(STATE_PATH, state);
    }

    // 5. Bilateral counterparty exit BEFORE VT-exit (returns ~7.68M lamports + ~0.95 USDC immediately, keeping peak SOL < 0.04 SOL)
    if (state.path === 'bilateral' && !state.steps.cpExit?.done) {
      let { accounts } = await readVerifiedAccounts([cpPortfolioPk.toBase58()], {
        commitment: 'finalized',
        minSlot: state.steps.vtCloseExecute.slot,
      });
      if (accounts[0]) {
        let cpParsed = parsePortfolio(accounts[0].data);
        if (cpParsed.legs.length > 0) {
          const rf = await sendStep({
            state,
            rigKeypair,
            name: 'cp-pre-exit-refresh',
            programId: PERC.core.toBase58(),
            instructions: cpParsed.legs.map((l) => refreshLegIx(new PublicKey(l.market), cpPortfolioPk)),
            cuLimit: 60_000,
            targetPriorityLamports: 5_000n,
            plannedOutflow: { lamports: 15_000n, usdc: 0n },
          });
          ({ accounts } = await readVerifiedAccounts([cpPortfolioPk.toBase58()], {
            commitment: 'finalized',
            minSlot: rf.result.slot,
          }));
          cpParsed = parsePortfolio(accounts[0].data);
        }
        if (cpParsed.legCount !== 0 || cpParsed.legs.length !== 0) {
          throw new Error(`Counterparty portfolio still has open/unsettled legs: ${JSON.stringify(serializePortfolio(cpParsed))}`);
        }
        const cpExitIxs = [
          ...(cpParsed.capital > 0n
            ? [withdrawCollateralIx(cpPortfolioPk, rigKeypair.publicKey, RIG_DEFAULTS.rigUsdcAta, cpParsed.capital, [])]
            : []),
          closeAccountIx(cpPortfolioPk, rigKeypair.publicKey, rigKeypair.publicKey),
        ];
        const sent = await sendStep({
          state,
          rigKeypair,
          name: 'cp-exit',
          programId: PERC.core.toBase58(),
          instructions: cpExitIxs,
          cuLimit: 60_000,
          targetPriorityLamports: 5_000n,
          plannedOutflow: { lamports: 15_000n, usdc: 0n },
          extraRecord: { withdrawAmount: String(cpParsed.capital), portfolio: cpPortfolioPk.toBase58() },
        });
        const verifyAfter = await readVerifiedAccounts([cpPortfolioPk.toBase58()], {
          commitment: 'finalized',
          minSlot: sent.result.slot,
        });
        const closed = verifyAfter.accounts[0] === null;
        if (!closed) throw new Error(`Counterparty portfolio ${cpPortfolioPk.toBase58()} still exists after cp-exit`);
        state.afterCpExit = {
          slots: verifyAfter.slots,
          counterpartyPortfolioClosed: true,
          withdrawnUsdcRaw: String(cpParsed.capital),
        };
        state.steps.cpExit = { done: true, signature: sent.result.signature, slot: sent.result.slot };
        saveJsonAtomic(STATE_PATH, state);
      } else {
        state.afterCpExit = { counterpartyPortfolioClosed: true, note: 'already closed on chain' };
        state.steps.cpExit = { done: true };
        saveJsonAtomic(STATE_PATH, state);
      }
    }

    // 6a. Pre-exit RefreshLeg on E0 if any flat/unsettled leg remains
    if (!state.steps.vtExitCreate?.done) {
      let { accounts } = await readVerifiedAccounts([e0Pk.toBase58()], {
        commitment: 'finalized',
        minSlot: state.lastSlot,
      });
      if (!accounts[0]) throw new Error(`E0 ${e0Pk.toBase58()} missing before vt-exit-create`);
      let e0Parsed = parsePortfolio(accounts[0].data);
      if (e0Parsed.legs.length > 0 && !state.steps.e0PreExitRefresh?.done) {
        const rf = await sendStep({
          state,
          rigKeypair,
          name: 'e0-pre-exit-refresh',
          programId: PERC.core.toBase58(),
          instructions: e0Parsed.legs.map((l) => refreshLegIx(new PublicKey(l.market), e0Pk)),
          cuLimit: 60_000,
          targetPriorityLamports: 5_000n,
          plannedOutflow: { lamports: 15_000n, usdc: 0n },
        });
        state.steps.e0PreExitRefresh = { done: true, signature: rf.result.signature, slot: rf.result.slot };
        saveJsonAtomic(STATE_PATH, state);
        ({ accounts } = await readVerifiedAccounts([e0Pk.toBase58()], {
          commitment: 'finalized',
          minSlot: rf.result.slot,
        }));
        e0Parsed = parsePortfolio(accounts[0].data);
      }
      if (e0Parsed.legCount !== 0 || e0Parsed.legs.length !== 0 || e0Parsed.totalLockedMm !== 0n) {
        throw new Error(`Vault portfolio E0 not flat before exit: ${JSON.stringify(serializePortfolio(e0Parsed))}`);
      }

      // 6b. VT-exit create + propose + approve
      const vt = await createProposeApproveVt({
        state,
        rigKeypair,
        name: 'vt-exit-create',
        ephemeralSigners: 0,
        cuLimit: 150_000,
        plannedLamports: 8_000_000n,
        buildInnerForIndex: async () => ({
          inner: [
            ...(e0Parsed.capital > 0n
              ? [withdrawCollateralIx(e0Pk, RIG_DEFAULTS.r1Vault, RIG_DEFAULTS.r1UsdcAta, e0Parsed.capital, [])]
              : []),
            closeAccountIx(e0Pk, RIG_DEFAULTS.r1Vault, RIG_DEFAULTS.r1Vault),
          ],
          meta: { withdrawAmount: String(e0Parsed.capital) },
        }),
      });
      state.steps.vtExitCreate = {
        done: true,
        signature: vt.signature,
        slot: vt.slot,
        transactionIndex: String(vt.idx),
        transactionPda: vt.transactionPda,
        proposalPda: vt.proposalPda,
        innerMsgBytes: vt.innerMsgBytes,
        withdrawAmount: String(e0Parsed.capital),
      };
      saveJsonAtomic(STATE_PATH, state);
    }

    // 6c. VT-exit execute
    if (!state.steps.vtExitExecute?.done) {
      const sent = await executeVt({
        state,
        rigKeypair,
        name: 'vt-exit-execute',
        idx: state.steps.vtExitCreate.transactionIndex,
        minSlot: state.steps.vtExitCreate.slot,
        cuLimit: 140_000,
        extraRecord: { withdrawAmount: state.steps.vtExitCreate.withdrawAmount },
      });
      const verifyAfter = await readVerifiedAccounts([e0Pk.toBase58()], {
        commitment: 'finalized',
        minSlot: sent.result.slot,
      });
      if (verifyAfter.accounts[0] !== null) {
        throw new Error(`Vault portfolio E0 ${e0Pk.toBase58()} still exists after vt-exit-execute`);
      }
      const r1AfterExit = await readRigAndR1State({ commitment: 'finalized', minSlot: sent.result.slot });
      const returnedUsdc = BigInt(state.steps.vtExitCreate.withdrawAmount);
      const diff = CAPS.vaultDepositUsdc > returnedUsdc ? CAPS.vaultDepositUsdc - returnedUsdc : returnedUsdc - CAPS.vaultDepositUsdc;
      state.afterExit = {
        slots: r1AfterExit.slots,
        vaultPortfolioClosed: true,
        withdrawnUsdcRaw: String(returnedUsdc),
        vaultUsdcDiffFrom3UsdcRaw: String(diff),
        withinTolerance: diff <= CAPS.vaultReturnToleranceUsdc,
        r1VaultLamports: String(r1AfterExit.r1.vaultLamports),
        r1Usdc: String(r1AfterExit.r1.usdc),
      };
      state.steps.vtExitExecute = { done: true, signature: sent.result.signature, slot: sent.result.slot };
      saveJsonAtomic(STATE_PATH, state);
    }

    // 7. Close our 3 executed Squads VaultTransaction + Proposal pairs -> rent returns to R1 vault (rentCollector)
    if (!state.steps.closeSquadsAccounts?.done) {
      const idxs = [
        BigInt(state.steps.vtOpenCreate.transactionIndex),
        BigInt(state.steps.vtCloseCreate.transactionIndex),
        BigInt(state.steps.vtExitCreate.transactionIndex),
      ];
      const pdaAddrs = [];
      for (const idx of idxs) {
        pdaAddrs.push(
          multisig.getTransactionPda({ multisigPda: RIG_DEFAULTS.r1Multisig, index: idx })[0].toBase58(),
          multisig.getProposalPda({ multisigPda: RIG_DEFAULTS.r1Multisig, transactionIndex: idx })[0].toBase58(),
        );
      }
      const { accounts } = await readVerifiedAccounts(pdaAddrs, { commitment: 'finalized', minSlot: state.lastSlot });
      let reclaimedLamports = 0n;
      const closeIxs = [];
      for (let i = 0; i < idxs.length; i++) {
        const txAcc = accounts[2 * i];
        const propAcc = accounts[2 * i + 1];
        if (txAcc || propAcc) {
          reclaimedLamports += (txAcc?.lamports ?? 0n) + (propAcc?.lamports ?? 0n);
          closeIxs.push(
            multisig.instructions.vaultTransactionAccountsClose({
              multisigPda: RIG_DEFAULTS.r1Multisig,
              rentCollector: RIG_DEFAULTS.r1Vault,
              transactionIndex: idxs[i],
            }),
          );
        }
      }
      if (closeIxs.length > 0) {
        const sent = await sendStep({
          state,
          rigKeypair,
          name: 'close-squads-accounts',
          programId: SQUADS_PROGRAM.toBase58(),
          instructions: closeIxs,
          cuLimit: 120_000,
          targetPriorityLamports: 5_000n,
          plannedOutflow: { lamports: 15_000n, usdc: 0n },
          extraRecord: {
            closedTransactionIndices: idxs.map(String),
            reclaimedLamports: String(reclaimedLamports),
          },
        });
        state.steps.closeSquadsAccounts = {
          done: true,
          signature: sent.result.signature,
          slot: sent.result.slot,
          reclaimedLamports: String(reclaimedLamports),
        };
      } else {
        state.steps.closeSquadsAccounts = { done: true, reclaimedLamports: '0' };
      }
      saveJsonAtomic(STATE_PATH, state);
    }

    // 8a. VT-sweep create + propose + approve (sweep OUR exact USDC + OUR exact SOL from R1 vault back to rig)
    if (!state.steps.vtSweepCreate?.done) {
      const r1Now = await readRigAndR1State({ commitment: 'finalized', minSlot: state.lastSlot });
      const sweepUsdc = BigInt(state.steps.vtExitCreate.withdrawAmount);
      const sweepSol = rentLamports + BigInt(state.steps.closeSquadsAccounts.reclaimedLamports);
      if (sweepUsdc > r1Now.r1.usdc) {
        throw new Error(`R1 vault USDC ${r1Now.r1.usdc} is less than expected sweepUsdc ${sweepUsdc}`);
      }
      if (sweepSol > r1Now.r1.vaultLamports) {
        throw new Error(`R1 vault lamports ${r1Now.r1.vaultLamports} is less than expected sweepSol ${sweepSol}`);
      }
      const leftoverSol = r1Now.r1.vaultLamports - sweepSol;
      if (leftoverSol > 0n && leftoverSol < 890_880n) {
        throw new Error(`Refusing sweep that would leave non-rent-exempt dust ${leftoverSol} lamports in R1 vault`);
      }

      const vt = await createProposeApproveVt({
        state,
        rigKeypair,
        name: 'vt-sweep-create',
        ephemeralSigners: 0,
        cuLimit: 150_000,
        plannedLamports: 7_500_000n,
        buildInnerForIndex: async () => ({
          inner: [
            createTransferCheckedInstruction(
              RIG_DEFAULTS.r1UsdcAta,
              USDC_MINT,
              RIG_DEFAULTS.rigUsdcAta,
              RIG_DEFAULTS.r1Vault,
              sweepUsdc,
              6,
            ),
            SystemProgram.transfer({
              fromPubkey: RIG_DEFAULTS.r1Vault,
              toPubkey: RIG_DEFAULTS.rig,
              lamports: Number(sweepSol),
            }),
          ],
          meta: {
            sweepUsdcRaw: String(sweepUsdc),
            sweepSolLamports: String(sweepSol),
          },
        }),
      });
      state.steps.vtSweepCreate = {
        done: true,
        signature: vt.signature,
        slot: vt.slot,
        transactionIndex: String(vt.idx),
        transactionPda: vt.transactionPda,
        proposalPda: vt.proposalPda,
        innerMsgBytes: vt.innerMsgBytes,
        sweepUsdcRaw: String(sweepUsdc),
        sweepSolLamports: String(sweepSol),
      };
      saveJsonAtomic(STATE_PATH, state);
    }

    // 8b. VT-sweep execute
    if (!state.steps.vtSweepExecute?.done) {
      const sent = await executeVt({
        state,
        rigKeypair,
        name: 'vt-sweep-execute',
        idx: state.steps.vtSweepCreate.transactionIndex,
        minSlot: state.steps.vtSweepCreate.slot,
        cuLimit: 120_000,
        extraRecord: {
          sweepUsdcRaw: state.steps.vtSweepCreate.sweepUsdcRaw,
          sweepSolLamports: state.steps.vtSweepCreate.sweepSolLamports,
        },
      });
      state.steps.vtSweepExecute = { done: true, signature: sent.result.signature, slot: sent.result.slot };
      saveJsonAtomic(STATE_PATH, state);
    }

    // 9. Final verification on BOTH endpoints + post-run off-curve portfolio owner scan
    const finalSnap = await readRigAndR1State({ commitment: 'finalized', minSlot: state.lastSlot });
    const afterScan = await scanPortfolioOwners();
    const finalAccountsCheck = await readVerifiedAccounts(
      [
        e0Pk.toBase58(),
        ...(cpPortfolioPk ? [cpPortfolioPk.toBase58()] : []),
        state.steps.vtSweepCreate.transactionPda,
        state.steps.vtSweepCreate.proposalPda,
      ],
      { commitment: 'finalized', minSlot: state.lastSlot },
    );

    const sweepVtLamports = finalAccountsCheck.accounts[cpPortfolioPk ? 2 : 1]?.lamports ?? 0n;
    const sweepPropLamports = finalAccountsCheck.accounts[cpPortfolioPk ? 3 : 2]?.lamports ?? 0n;

    state.final = {
      rigLamports: String(finalSnap.rig.lamports),
      rigUsdc: String(finalSnap.rig.usdc),
      r1VaultLamports: String(finalSnap.r1.vaultLamports),
      r1Usdc: String(finalSnap.r1.usdc),
      r1TxIndex: String(finalSnap.r1.multisig.transactionIndex),
      slots: finalSnap.slots,
    };
    state.afterOwnerScan = afterScan;
    state.remainingAtEnd = {
      percolatorVaultPortfolio: {
        address: e0Pk.toBase58(),
        exists: finalAccountsCheck.accounts[0] !== null,
        lamports: String(finalAccountsCheck.accounts[0]?.lamports ?? 0n),
      },
      ...(cpPortfolioPk
        ? {
            percolatorCounterpartyPortfolio: {
              address: cpPortfolioPk.toBase58(),
              exists: finalAccountsCheck.accounts[1] !== null,
              lamports: String(finalAccountsCheck.accounts[1]?.lamports ?? 0n),
            },
          }
        : {}),
      r1Vault: {
        address: RIG_DEFAULTS.r1Vault.toBase58(),
        lamports: String(finalSnap.r1.vaultLamports),
        usdc: String(finalSnap.r1.usdc),
      },
      r1SweepSquadsAccounts: {
        note: 'Executed VaultTransaction + Proposal for vt-sweep; reclaimable to R1 vault via vault_transaction_accounts_close',
        transactionPda: state.steps.vtSweepCreate.transactionPda,
        transactionLamports: String(sweepVtLamports),
        proposalPda: state.steps.vtSweepCreate.proposalPda,
        proposalLamports: String(sweepPropLamports),
      },
      rig: {
        address: RIG_DEFAULTS.rig.toBase58(),
        lamports: String(finalSnap.rig.lamports),
        usdc: String(finalSnap.rig.usdc),
      },
    };
    state.completedAtUtc = new Date().toISOString();
    state.status = 'pass';
    saveJsonAtomic(STATE_PATH, state);

    const proof = buildProofDocument(state);
    saveJsonAtomic(PROOF_PATH, proof);
    console.log(`\n=== G-P1 COMPLETE: status=${proof.status} path=${proof.path} ===`);
    console.log(
      `Task outflow: peak=(${proof.rigBalances.taskOutflow.peakLamports} lamports, ${proof.rigBalances.taskOutflow.peakUsdc} usdc) net=(${proof.rigBalances.taskOutflow.netLamports} lamports, ${proof.rigBalances.taskOutflow.netUsdc} usdc)`,
    );
    console.log(`Proof written to ${PROOF_PATH}`);
  } catch (error) {
    state.status = 'fail';
    state.failureReason = error instanceof Error ? error.message : String(error);
    state.failedAtUtc = new Date().toISOString();
    saveJsonAtomic(STATE_PATH, state);
    const proof = buildProofDocument(state);
    saveJsonAtomic(PROOF_PATH, proof);
    console.error(`\n[STOP] G-P1 halted without improvising: ${state.failureReason}`);
    console.error(`Recorded state in ${STATE_PATH} and failure proof in ${PROOF_PATH}`);
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack : String(error));
  process.exit(1);
});
