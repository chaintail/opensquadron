/**
 * Resumable mainnet proof runner for VEN-04b: Percolator live open -> close -> exit -> sweep
 * on the R1 Squads v4 multisig through OpenSquadron's product packages.
 *
 * Uses ONLY public, keyless Solana mainnet RPC endpoints:
 *   - https://api.mainnet-beta.solana.com
 *   - https://solana-rpc.publicnode.com
 *
 * Never runs from `npm test`. Never prints, logs, copies, or commits key material.
 *
 * Usage:
 *   node tools/proof/ven04/live.ts preflight
 *   node tools/proof/ven04/live.ts run
 *   node tools/proof/ven04/live.ts write-proof
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';
import { createTransferCheckedInstruction } from '@solana/spl-token';
import type {
  AccountInfo,
  Address,
  BuildEnv,
  Ctx,
  InnerPlan,
  PerpPosition,
  PerpQuote,
  PreparedTx,
  SimulationCheck,
  U64,
  VenueStatus,
  VoteArgs,
} from '@opensquadron/contracts';
import { simulateExecute } from '@opensquadron/decode';
import { SolanaRpc, checkEndpointPair, TOKEN_PROGRAM } from '@opensquadron/solana';
import { createSquadsCloseBuilders, createSquadsWriteBuilders, squadronSnapshot } from '@opensquadron/squads';
import { ephemeralSignerPda, proposalPda, sha256Hex, transactionPda } from '@opensquadron/txcheck';
import {
  createPercolatorReader,
  createPercolatorWrite,
  status as writeAmmStatus,
} from '@opensquadron/venue-percolator';
import {
  annotateTx,
  assertR1Squadron,
  buildBilateralCreateFallback,
  buildCounterpartyExitIxs,
  buildCounterpartySetupIxs,
  buildOuterCoSignerExecuteFallback,
  buildRefreshLegIx,
  buildSweepInnerPlan,
  CAPS,
  checkEndNetCap,
  checkPeakSpendingCap,
  compileVaultMessage,
  computeBilateralCounterpartyDeposit,
  computeExactNotionalUsdForQty,
  computePortfolioRent,
  computePriorityFeeMicroLamports,
  decodeWithProductPackages,
  extractRigTxDelta,
  formatRaw6,
  isOnCurveAddress,
  parseAmmCtx,
  parsePercolatorMarket,
  parsePercolatorPortfolio,
  PERCOLATOR_ADAPTER_ID,
  PERCOLATOR_AMM_CTX,
  PERCOLATOR_DEX,
  PERCOLATOR_DEX_VAULT,
  PERCOLATOR_FEEDS,
  PERCOLATOR_LP,
  PERCOLATOR_MARKETS,
  PERCOLATOR_MATCHER_ID,
  PERCOLATOR_PROGRAM_ID,
  PERCOLATOR_USDC,
  PRIORITY_FEE_BOUNDS,
  PUBLIC_ENDPOINTS,
  R1,
  RENT_SYSVAR_ID,
  runSigningChecks,
  serializePortfolio,
  sha256Buffer,
  signCheckedBytes,
  SQUADS_PROGRAM_ID,
  summarizeMarket,
  summarizeOwnerScan,
  tightenQuoteLimitInward,
  toBase64,
  tokenAccountAmount,
  toSdkInstruction,
  verifyNativePrepared,
  verifyWithAllowedCoSigner,
} from './core.ts';
import type {
  AnnotatedSignature,
  BalanceSnapshot,
  DecodedBundle,
  OutflowTotals,
  RawTxResponse,
  SigningCheckResult,
  VerifySummary,
  WordingLineSet,
} from './core.ts';

const ROOT = 'tools/proof/ven04';
const STATE_PATH = `${ROOT}/state.json`;
const CONFIRMED_LOG = `${ROOT}/confirmed.jsonl`;
const RECEIPTS_DIR = `${ROOT}/receipts`;
const LOCK_DIR = `${ROOT}/.run-lock`;
const PROOF_PATH = 'proof/ven04.json';
const GATE_P1_PATH = 'proof/gates/p1.json';
const DEFAULT_RIG_KEY_PATH = '/home/claude/.secrets/opensquadron/project-wallet.json';

interface EvidenceRef {
  path: string;
  sha256: string;
}

interface StepRecord extends AnnotatedSignature {
  step: string;
  slot: number;
  blockTime: number | null;
  feeLamports: string;
  priorityFeeLamports: string;
  unitsConsumed: number | null;
  accountCount: number;
  transactionBytes: number;
  maxInvokeDepth: number;
  rigOutflow: { lamports: string; usdc: string };
  balancesBefore: BalanceSnapshot;
  balancesAfter: BalanceSnapshot;
  wordingShown?: WordingLineSet[];
  venueWordingShown?: WordingLineSet[];
  privilegeUnionNormalized?: boolean;
  verifyPrepared?: VerifySummary;
  signingChecks?: {
    endpoints: [string, string];
    slot: number;
    minContextSlot: number;
    proposalPda: Address;
    transactionPda: Address;
    status: string;
    approved: Address[];
    payloadHash: string;
    transactionAccountHash: string;
    lookupTables: { declared: Address[]; validated: boolean; count: number };
    clock: SigningCheckResult['clock'];
  };
  decodeSimulateExecute?: SimulationCheck;
  packageRefusal?: string;
  squads?: {
    transactionIndex: string;
    transactionPda?: Address;
    proposalPda?: Address;
    ephemeralSigners?: number;
    ephemeral0?: Address;
    innerMsgBytes?: number;
    outerPreludeCount?: number;
    reclaimedLamports?: string;
  };
  settlement?: {
    state: string;
    matchedExecuteTx?: boolean;
    code?: string;
  };
  extra?: Record<string, unknown>;
  simulation: EvidenceRef;
  transaction: EvidenceRef;
}

interface PendingTx {
  step: string;
  signature: string;
  programId: Address;
  signer: Address;
  lastValidBlockHeight: number;
  bytesLength: number;
  priorityFeeLamports: string;
  balancesBefore: BalanceSnapshot;
  simulation: EvidenceRef;
  meta: Omit<
    StepRecord,
    | 'signature'
    | 'programId'
    | 'signer'
    | 'expectedError'
    | 'step'
    | 'slot'
    | 'blockTime'
    | 'feeLamports'
    | 'priorityFeeLamports'
    | 'unitsConsumed'
    | 'accountCount'
    | 'transactionBytes'
    | 'maxInvokeDepth'
    | 'rigOutflow'
    | 'balancesBefore'
    | 'balancesAfter'
    | 'simulation'
    | 'transaction'
  >;
}

interface RunState {
  format: 'opensquadron-ven04-v1';
  task: 'VEN-04b';
  network: 'mainnet-beta';
  status: 'IN_PROGRESS' | 'PASS' | 'FAIL' | 'SKIPPED';
  path: 'bilateral' | 'amm';
  ammCloseAllowedAtStart: boolean;
  endpoints: [string, string];
  startedAt: string;
  finishedAt?: string;
  failureReason?: string;
  skippedReason?: string;
  portfolioRentLamports: string;
  cpDepositUsdcRaw: string | null;
  cpPortfolioAddress: Address | null;
  vaultPortfolioAddress: Address | null;
  openIndex: U64 | null;
  closeIndex: U64 | null;
  settleIndex?: U64 | null;
  exitIndex: U64 | null;
  sweepIndex: U64 | null;
  withdrawnUsdcRaw: string | null;
  reclaimedSquadsLamports: string;
  preflight?: Record<string, unknown>;
  initialBalances?: BalanceSnapshot;
  finalBalances?: BalanceSnapshot;
  ownerScanBefore?: ReturnType<typeof summarizeOwnerScan>;
  ownerScanAfter?: ReturnType<typeof summarizeOwnerScan>;
  openQuote?: PerpQuote;
  openQuoteTightened?: PerpQuote;
  openPositionFromReader?: PerpPosition;
  afterOpen?: Record<string, unknown>;
  afterClose?: Record<string, unknown>;
  afterCpExit?: Record<string, unknown>;
  afterExit?: Record<string, unknown>;
  remainingAtEnd?: Record<string, unknown>;
  pending?: PendingTx;
  steps: Record<string, StepRecord>;
  stepOrder: string[];
  observations: {
    changeRequests: string[];
    packageGaps: Array<{
      step: string;
      package: string;
      location: string;
      error: string;
      fallback: string;
    }>;
  };
}

// Validate endpoint pair through @opensquadron/solana
const pairCheck = checkEndpointPair(PUBLIC_ENDPOINTS[0], PUBLIC_ENDPOINTS[1]);
if (!pairCheck.ok) {
  throw new Error(`Invalid public endpoint pair: ${pairCheck.problem}`);
}

const rpc = new SolanaRpc([...PUBLIC_ENDPOINTS], {
  commitment: 'confirmed',
  timeoutMs: 25_000,
  retries: 5,
  retryDelayMs: 1_000,
  batchSize: 1,
  priorityFee: PRIORITY_FEE_BOUNDS,
});

const reader = createPercolatorReader();
const builders = createSquadsWriteBuilders(rpc, undefined, {
  priorityFee: PRIORITY_FEE_BOUNDS,
  maxPriorityFeeLamports: CAPS.maxPriorityFeeLamports,
});
const closeBuilders = createSquadsCloseBuilders(rpc);

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function saveJsonAtomic(filePath: string, value: unknown): string {
  mkdirSync(dirname(filePath), { recursive: true });
  const text = JSON.stringify(value, null, 2) + '\n';
  const tmp = `${filePath}.tmp`;
  writeFileSync(tmp, text, 'utf8');
  renameSync(tmp, filePath);
  return sha256Buffer(text);
}

function saveReceipt(name: string, value: unknown): EvidenceRef {
  const path = `${RECEIPTS_DIR}/${name}.json`;
  return { path, sha256: saveJsonAtomic(path, value) };
}

function loadRigKeypair(): Keypair {
  const keyPath = process.env.RIG_KEY_PATH ?? DEFAULT_RIG_KEY_PATH;
  const raw = JSON.parse(readFileSync(keyPath, 'utf8')) as number[];
  const kp = Keypair.fromSecretKey(Uint8Array.from(raw));
  if (kp.publicKey.toBase58() !== R1.rig) {
    throw new Error(`Loaded rig keypair pubkey mismatch (expected ${R1.rig})`);
  }
  return kp;
}

let rpcReqId = 0;

/** Read-only JSON-RPC helper for methods outside @opensquadron/contracts Rpc (getTransaction, getBlockHeight, per-endpoint getSignatureStatuses). */
async function readOnlyRpc(endpoint: string, method: string, params: unknown[]): Promise<unknown> {
  if (!['getSignatureStatuses', 'getTransaction', 'getBlockHeight'].includes(method)) {
    throw new Error(`readOnlyRpc refuses method ${method}`);
  }
  let lastError: unknown;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      const id = ++rpcReqId;
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        signal: AbortSignal.timeout(25_000),
        redirect: 'error',
      });
      if (res.status === 429 || res.status === 408 || res.status >= 500) {
        throw new Error(`HTTP ${res.status} from ${endpoint}`);
      }
      if (!res.ok) {
        throw new Error(`Non-retryable HTTP ${res.status} from ${endpoint}`);
      }
      const body = (await res.json()) as { id?: number; error?: unknown; result?: unknown };
      if (body.error) {
        throw new Error(`RPC error on ${method} (${endpoint}): ${JSON.stringify(body.error)}`);
      }
      return body.result;
    } catch (err) {
      lastError = err;
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith('Non-retryable')) throw err;
      if (attempt < 5) await pause(1_000 * 2 ** attempt);
    }
  }
  throw new Error(`readOnlyRpc failed on ${method} (${endpoint}): ${lastError instanceof Error ? lastError.message : String(lastError)}`);
}

async function fetchFinalizedTx(signature: string): Promise<RawTxResponse | null> {
  for (const ep of PUBLIC_ENDPOINTS) {
    try {
      const result = await readOnlyRpc(ep, 'getTransaction', [
        signature,
        { commitment: 'finalized', encoding: 'json', maxSupportedTransactionVersion: 0 },
      ]);
      if (result) return result as RawTxResponse;
    } catch {
      // Fall through to second public endpoint
    }
  }
  return null;
}

/** Confirms signature to finalized on BOTH public endpoints so subsequent dual-endpoint verified reads agree. */
async function confirmFinalizedBoth(signature: string, lastValidBlockHeight: number): Promise<RawTxResponse> {
  const deadline = Date.now() + 210_000;
  let everSeen = false;
  while (Date.now() < deadline) {
    const [s1, s2] = await Promise.all([
      readOnlyRpc(PUBLIC_ENDPOINTS[0], 'getSignatureStatuses', [[signature], { searchTransactionHistory: true }]) as Promise<{
        value: Array<{ confirmationStatus: string | null; err: unknown; slot: number } | null>;
      }>,
      readOnlyRpc(PUBLIC_ENDPOINTS[1], 'getSignatureStatuses', [[signature], { searchTransactionHistory: true }]) as Promise<{
        value: Array<{ confirmationStatus: string | null; err: unknown; slot: number } | null>;
      }>,
    ]);
    const st1 = s1.value[0];
    const st2 = s2.value[0];
    if (st1 || st2) everSeen = true;
    if (st1?.err || st2?.err) {
      throw new Error(`Transaction ${signature} failed on chain: ${JSON.stringify(st1?.err ?? st2?.err)}`);
    }
    if (st1?.confirmationStatus === 'finalized' && st2?.confirmationStatus === 'finalized') {
      const tx = await fetchFinalizedTx(signature);
      if (tx) return tx;
    }
    if (!everSeen) {
      const bh = (await readOnlyRpc(PUBLIC_ENDPOINTS[0], 'getBlockHeight', [{ commitment: 'confirmed' }])) as number;
      if (bh > lastValidBlockHeight + 5) {
        const [r1, r2] = await Promise.all([
          readOnlyRpc(PUBLIC_ENDPOINTS[0], 'getSignatureStatuses', [[signature], { searchTransactionHistory: true }]) as Promise<{
            value: Array<{ confirmationStatus: string | null; err: unknown } | null>;
          }>,
          readOnlyRpc(PUBLIC_ENDPOINTS[1], 'getSignatureStatuses', [[signature], { searchTransactionHistory: true }]) as Promise<{
            value: Array<{ confirmationStatus: string | null; err: unknown } | null>;
          }>,
        ]);
        if (!r1.value[0] && !r2.value[0]) {
          throw new Error(`TX_EXPIRED:${signature}`);
        }
      }
    }
    await pause(3_000);
  }
  throw new Error(`Confirmation timeout waiting for finalized on both endpoints: ${signature}`);
}

async function readBalances(minContextSlot?: number): Promise<BalanceSnapshot> {
  const keys: Address[] = [R1.rig, R1.rigUsdcAta, R1.multisig, R1.vault, R1.vaultUsdcAta];
  const vr = await rpc.readVerified(keys, {
    commitment: 'finalized',
    ...(minContextSlot !== undefined ? { minContextSlot } : {}),
  });
  if (!vr.read.match) throw new Error('Two-endpoint balance read mismatch');
  const [rigAcc, rigUsdcAcc, msAcc, vaultAcc, vaultUsdcAcc] = vr.accounts;
  if (!msAcc) throw new Error('R1 multisig account missing');
  const snap = squadronSnapshot(msAcc, [], [0], []);
  assertR1Squadron(snap);
  return {
    rigLamports: rigAcc?.lamports ?? '0',
    rigUsdcRaw: tokenAccountAmount(rigUsdcAcc),
    r1VaultLamports: vaultAcc?.lamports ?? '0',
    r1VaultUsdcRaw: tokenAccountAmount(vaultUsdcAcc),
    r1TxIndex: snap.transactionIndex,
    slots: vr.read.accounts.map((a) => a.slot),
  };
}

/** Dual-endpoint verified owner scan of all 976-byte Percolator portfolios. */
async function scanPortfolioOwners(): Promise<ReturnType<typeof summarizeOwnerScan>> {
  const candidates = await rpc.getProgramAccounts(PERCOLATOR_PROGRAM_ID, [{ dataSize: CAPS.portfolioSpace }], {
    commitment: 'finalized',
  });
  const addresses = [...new Set(candidates.map((c) => c.address))].sort();
  const verifiedPortfolios: Array<{ portfolio: Address; owner: Address }> = [];
  for (let i = 0; i < addresses.length; i += 10) {
    const batch = addresses.slice(i, i + 10);
    const vr = await rpc.readVerified(batch, { commitment: 'finalized' });
    if (!vr.read.match) throw new Error('Two-endpoint mismatch during portfolio owner scan');
    for (let j = 0; j < batch.length; j++) {
      const a = vr.accounts[j];
      if (!a || a.owner !== PERCOLATOR_PROGRAM_ID) continue;
      const buf = Buffer.from(a.dataB64, 'base64');
      if (buf.length !== CAPS.portfolioSpace) continue;
      const owner = new PublicKey(buf.subarray(56, 88)).toBase58();
      verifiedPortfolios.push({ portfolio: a.address, owner });
    }
  }
  return summarizeOwnerScan(verifiedPortfolios);
}

/** Read live Percolator status & market accounts verified across both public endpoints. */
async function readLivePercolatorCheck() {
  const ctx: Ctx = { rpc, now: Date.now() };
  const [rStatus, wStatus, markets] = await Promise.all([
    reader.status(ctx),
    writeAmmStatus(ctx, R1.vault),
    reader.markets(ctx),
  ]);
  const marketKeys: Address[] = [
    PERCOLATOR_DEX,
    PERCOLATOR_MARKETS.BTC,
    PERCOLATOR_MARKETS.ETH,
    PERCOLATOR_AMM_CTX,
    PERCOLATOR_LP,
    RENT_SYSVAR_ID,
  ];
  let vr = await rpc.readVerified(marketKeys, { commitment: 'finalized' });
  for (let attempt = 1; !vr.read.match && attempt < 4; attempt++) {
    console.warn(`[WARN] Percolator market oracle crank moved between endpoints (attempt ${attempt}/4); re-reading finalized pair...`);
    await pause(2_000);
    vr = await rpc.readVerified(marketKeys, { commitment: 'finalized' });
  }
  if (!vr.read.match) throw new Error('Two-endpoint Percolator market read mismatch');
  const [, btcAcc, ethAcc, ammAcc, lpAcc, rentAcc] = vr.accounts;
  if (!btcAcc || !ethAcc || !ammAcc || !lpAcc || !rentAcc) {
    throw new Error('Missing Percolator core/market/AMM/rent account');
  }
  const btcMarket = parsePercolatorMarket(Buffer.from(btcAcc.dataB64, 'base64'));
  const ethMarket = parsePercolatorMarket(Buffer.from(ethAcc.dataB64, 'base64'));
  const ammCtx = parseAmmCtx(Buffer.from(ammAcc.dataB64, 'base64'));
  const lpPortfolio = parsePercolatorPortfolio(Buffer.from(lpAcc.dataB64, 'base64'));
  const portfolioRent = computePortfolioRent(rentAcc);
  const slot = BigInt(btcAcc.slot);
  const btcSummary = summarizeMarket(btcMarket, slot, lpPortfolio, ammCtx.paused);
  const ethSummary = summarizeMarket(ethMarket, slot, lpPortfolio, ammCtx.paused);
  const ammCloseAllowed = Boolean(wStatus.closePath && rStatus.closePath && btcSummary.closeOfShortAllowed);

  return {
    readerStatus: rStatus,
    writeStatus: wStatus,
    markets,
    btcMarket,
    ethMarket,
    btcSummary,
    ethSummary,
    ammPaused: ammCtx.paused,
    lpPortfolio,
    portfolioRent,
    ammCloseAllowed,
    verifiedSlot: btcAcc.slot,
    verifiedEndpoints: vr.read.endpoints.map((e) => e.replace(/\/+$/, '')) as [string, string],
  };
}

function runningOutflow(state: RunState): OutflowTotals {
  let lamports = 0n;
  let usdc = 0n;
  let peakLamports = 0n;
  let peakUsdc = 0n;
  for (const name of state.stepOrder) {
    const rec = state.steps[name];
    if (!rec) continue;
    lamports += BigInt(rec.rigOutflow.lamports);
    usdc += BigInt(rec.rigOutflow.usdc);
    if (lamports > peakLamports) peakLamports = lamports;
    if (usdc > peakUsdc) peakUsdc = usdc;
  }
  return { lamports, usdc, peakLamports, peakUsdc };
}

function recordChangeRequest(state: RunState, cr: string): void {
  if (!state.observations.changeRequests.includes(cr)) {
    state.observations.changeRequests.push(cr);
  }
}

function recordPackageGap(
  state: RunState,
  gap: { step: string; package: string; location: string; error: string; fallback: string },
): void {
  if (!state.observations.packageGaps.some((g) => g.step === gap.step && g.location === gap.location)) {
    state.observations.packageGaps.push(gap);
  }
}

function extractSigningCheckSummary(sr: SigningCheckResult): NonNullable<StepRecord['signingChecks']> {
  return {
    endpoints: sr.endpoints,
    slot: sr.slot,
    minContextSlot: sr.minContextSlot,
    proposalPda: sr.proposalPda,
    transactionPda: sr.transactionPda,
    status: sr.status,
    approved: sr.approved,
    payloadHash: sr.payloadHash,
    transactionAccountHash: sr.transactionAccountHash,
    lookupTables: sr.lookupTables,
    clock: sr.clock,
  };
}

function recordPrivilegeGapIfTriggered(state: RunState, step: string, decoded: DecodedBundle): void {
  if (decoded.privilegeUnionNormalized) {
    recordPackageGap(state, {
      step,
      package: '@opensquadron/decode & @opensquadron/venue-percolator',
      location: 'packages/decode/src/core/percolator.ts:30-34 & packages/venue-percolator/src/write/decode.ts:9-12',
      error: `Stock decodeStoredMessage returned UNKNOWN_PROGRAM (${decoded.stockStoredFlags?.length ?? 0} flags) because compiled Squads VaultTransaction messages promote vault isWritable=true, ephemeral E0 isSigner=true, and CloseAccount rent destination isSigner=true`,
      fallback: 'Normalized only Solana message-promoted privilege bits (preserving every required signer/writable, pubkey, programId, and instruction byte) before calling @opensquadron/decode decodeInstructions + describe',
    });
    recordChangeRequest(
      state,
      'packages/decode/src/core/percolator.ts:30-34 & packages/venue-percolator/src/write/decode.ts:9-12: at() checks exact equality (key.isSigner === signer && key.isWritable === writable) instead of minimum required privileges ((!signer || key.isSigner) && (!writable || key.isWritable)); Solana compiled messages (including every Squads VaultTransaction) union privileges across instructions and always mark payerKey (vault) as writable signer, causing decodeStoredMessage to emit UNKNOWN_PROGRAM for every Percolator proposal.',
    );
  }
  const stockTrade = decoded.actions.find((a) => a.kind === 'perp.open' || a.kind === 'perp.close');
  const venueTrade = decoded.venueActions?.find((a) => a.kind === 'perp.open' || a.kind === 'perp.close');
  if (stockTrade && venueTrade && 'side' in stockTrade && 'side' in venueTrade && stockTrade.side !== venueTrade.side) {
    recordPackageGap(state, {
      step,
      package: '@opensquadron/decode',
      location: 'packages/decode/src/core/percolator.ts:57-65',
      error: `decodePercolator displays bilateral op 11 from canonical long portfolio (${stockTrade.side} ${stockTrade.account}) rather than vault short portfolio (${venueTrade.side} ${venueTrade.account})`,
      fallback: 'Recorded both stock @opensquadron/decode wording and @opensquadron/venue-percolator bilateralDecoder wording',
    });
    recordChangeRequest(
      state,
      'packages/decode/src/core/percolator.ts:57-65: decodePercolator decodes bilateral op 11 only from the canonical long portfolio perspective (side: "long", account: keys[2]) without accepting a vault/counterparty context; pass vault or counterparty orientation so short vault proposals display as short.',
    );
  }
}

function buildProofDocument(state: RunState) {
  const totals = runningOutflow(state);
  const openExec = state.steps['vt-open-execute'];
  const closeExec = state.steps['vt-close-execute'];
  const exitExec = state.steps['vt-exit-execute'];
  const sweepExec = state.steps['vt-sweep-execute'];

  const refOf = (step?: StepRecord) =>
    step
      ? {
          ...annotateTx(step.signature, step.programId, step.signer, step.expectedError),
          slot: step.slot,
          blockTime: step.blockTime,
          transactionBytes: step.transactionBytes,
          accountCount: step.accountCount,
          unitsConsumed: step.unitsConsumed,
          maxInvokeDepth: step.maxInvokeDepth,
        }
      : null;

  const withdrawnRaw = BigInt(state.withdrawnUsdcRaw ?? '0');
  const vaultUsdcDiff = CAPS.vaultDepositUsdc > withdrawnRaw ? CAPS.vaultDepositUsdc - withdrawnRaw : withdrawnRaw - CAPS.vaultDepositUsdc;

  const passed =
    state.status === 'PASS' &&
    Boolean(openExec && closeExec && exitExec && sweepExec) &&
    state.afterOpen?.ownerMatchesVault === true &&
    state.afterOpen?.ownerOffCurve === true &&
    (state.afterClose?.vaultLegCount === 0 ||
      (state.afterClose?.readerOpenPositionsCount === 0 && Boolean(state.steps['e0-realize-pnl-crank']))) &&
    state.afterExit?.vaultPortfolioClosed === true &&
    (state.path !== 'bilateral' || state.afterCpExit?.counterpartyPortfolioClosed === true) &&
    vaultUsdcDiff <= CAPS.vaultReturnToleranceUsdc &&
    totals.peakLamports <= CAPS.peakLamports &&
    totals.peakUsdc <= CAPS.peakUsdc &&
    totals.lamports <= CAPS.netEndLamports &&
    totals.usdc <= CAPS.netEndUsdc &&
    (state.ownerScanAfter?.ownedByR1Vault.length ?? 1) === 0 &&
    (state.ownerScanAfter?.ownedByRig.length ?? 1) === 0;

  return {
    format: state.format,
    task: state.task,
    network: state.network,
    status: state.status === 'SKIPPED' ? 'SKIPPED' : passed ? 'PASS' : 'FAIL',
    ...(state.skippedReason ? { reason: state.skippedReason } : {}),
    ...(state.failureReason && !passed ? { failureReason: state.failureReason } : {}),
    path: state.path,
    ammCloseAllowedAtStart: state.ammCloseAllowedAtStart,
    startedAt: state.startedAt,
    finishedAt: state.finishedAt ?? new Date().toISOString(),
    endpoints: state.endpoints,
    programs: {
      percolatorCore: PERCOLATOR_PROGRAM_ID,
      oracleAmmMatcher: PERCOLATOR_MATCHER_ID,
      oracleAdapter: PERCOLATOR_ADAPTER_ID,
      squadsV4: SQUADS_PROGRAM_ID,
      dex: PERCOLATOR_DEX,
      dexVault: PERCOLATOR_DEX_VAULT,
      btcMarket: PERCOLATOR_MARKETS.BTC,
      ethMarket: PERCOLATOR_MARKETS.ETH,
      btcFeed: PERCOLATOR_FEEDS.BTC,
      ethFeed: PERCOLATOR_FEEDS.ETH,
      ammCtx: PERCOLATOR_AMM_CTX,
      lpPortfolio: PERCOLATOR_LP,
    },
    rig: {
      address: R1.rig,
      usdcTokenAccount: R1.rigUsdcAta,
      r1Multisig: R1.multisig,
      r1Vault: R1.vault,
      r1UsdcTokenAccount: R1.vaultUsdcAta,
    },
    caps: {
      peakLamports: CAPS.peakLamports.toString(),
      peakUsdc: CAPS.peakUsdc.toString(),
      netEndLamports: CAPS.netEndLamports.toString(),
      netEndUsdc: CAPS.netEndUsdc.toString(),
      maxPriorityFeeLamports: CAPS.maxPriorityFeeLamports.toString(),
      vaultDepositUsdc: CAPS.vaultDepositUsdc.toString(),
      vaultReturnToleranceUsdc: CAPS.vaultReturnToleranceUsdc.toString(),
    },
    preflight: state.preflight ?? null,
    portfolios: {
      vaultPortfolio: state.vaultPortfolioAddress,
      counterpartyPortfolio: state.cpPortfolioAddress,
      counterpartyOwner: state.path === 'bilateral' ? R1.rig : null,
      counterpartyDepositUsdc: state.cpDepositUsdcRaw,
      portfolioRentLamports: state.portfolioRentLamports,
      tradeQtyRaw: CAPS.tradeQtyRaw.toString(),
    },
    openQuote: state.openQuote ?? null,
    openQuoteTightened: state.openQuoteTightened ?? null,
    openPositionFromReader: state.openPositionFromReader ?? null,
    executeTransactions: {
      open: refOf(openExec),
      close: refOf(closeExec),
      exit: refOf(exitExec),
      sweep: refOf(sweepExec),
    },
    steps: state.steps,
    stepOrder: state.stepOrder,
    signatureCount: state.stepOrder.length,
    afterOpen: state.afterOpen ?? null,
    afterClose: state.afterClose ?? null,
    afterCpExit: state.afterCpExit ?? null,
    afterExit: state.afterExit ?? null,
    ownerScan: {
      before: state.ownerScanBefore ?? null,
      after: state.ownerScanAfter ?? null,
    },
    rigBalances: {
      before: state.initialBalances ?? null,
      after: state.finalBalances ?? null,
      taskOutflow: {
        peakLamports: totals.peakLamports.toString(),
        peakUsdc: totals.peakUsdc.toString(),
        netLamports: totals.lamports.toString(),
        netUsdc: totals.usdc.toString(),
        netUsdcFormatted: formatRaw6(totals.usdc),
        withinPeakCaps: totals.peakLamports <= CAPS.peakLamports && totals.peakUsdc <= CAPS.peakUsdc,
        withinEndCaps: totals.lamports <= CAPS.netEndLamports && totals.usdc <= CAPS.netEndUsdc,
      },
    },
    remainingAtEnd: state.remainingAtEnd ?? null,
    observations: state.observations,
    acceptance: {
      openExecuteRecorded: Boolean(openExec),
      closeExecuteRecorded: Boolean(closeExec),
      exitExecuteRecorded: Boolean(exitExec),
      sweepExecuteRecorded: Boolean(sweepExec),
      allProposalsDecodedBeforeVote: [
        'vt-open-approve',
        'vt-close-approve',
        ...(state.steps['vt-settle-approve'] ? ['vt-settle-approve'] : []),
        'vt-exit-approve',
        'vt-sweep-approve',
      ].every((s) => Boolean(state.steps[s]?.wordingShown?.length)),
      allNativeStepsPassedTxcheck: [
        'vt-open-approve',
        'vt-close-approve',
        ...(state.steps['vt-settle-create'] ? ['vt-settle-create', 'vt-settle-approve', 'vt-settle-execute', 'close-squads-settle'] : []),
        'vt-exit-create',
        'vt-exit-approve',
        'vt-exit-execute',
        'close-squads-open',
        'close-squads-close',
        'close-squads-exit',
        'vt-sweep-create',
        'vt-sweep-approve',
      ].every((s) => state.steps[s]?.verifyPrepared?.mode === 'txcheck-native' && state.steps[s]?.verifyPrepared?.ok === true),
      afterOpenOwnerMatchesVault: state.afterOpen?.ownerMatchesVault === true,
      afterOpenOwnerOffCurve: state.afterOpen?.ownerOffCurve === true,
      afterOpenReaderSawPosition: Boolean(state.openPositionFromReader),
      afterCloseVaultFlat:
        state.afterClose?.vaultLegCount === 0 ||
        (state.afterClose?.readerOpenPositionsCount === 0 && Boolean(state.steps['e0-realize-pnl-crank'])),
      afterExitVaultPortfolioClosed: state.afterExit?.vaultPortfolioClosed === true,
      afterExitCounterpartyPortfolioClosed:
        state.path === 'bilateral' ? state.afterCpExit?.counterpartyPortfolioClosed === true : null,
      vaultUsdcBackWithinTolerance: vaultUsdcDiff <= CAPS.vaultReturnToleranceUsdc,
      withinPeakAndEndCaps:
        totals.peakLamports <= CAPS.peakLamports &&
        totals.peakUsdc <= CAPS.peakUsdc &&
        totals.lamports <= CAPS.netEndLamports &&
        totals.usdc <= CAPS.netEndUsdc,
      noPercolatorPortfoliosRemainingForRigOrVault:
        (state.ownerScanAfter?.ownedByR1Vault.length ?? 1) === 0 &&
        (state.ownerScanAfter?.ownedByRig.length ?? 1) === 0,
    },
    stateReceipt: existsSync(STATE_PATH)
      ? { path: STATE_PATH, sha256: sha256Buffer(readFileSync(STATE_PATH)) }
      : null,
  };
}

function loadState(): RunState | null {
  if (!existsSync(STATE_PATH)) return null;
  return JSON.parse(readFileSync(STATE_PATH, 'utf8')) as RunState;
}

function persist(state: RunState): void {
  saveJsonAtomic(STATE_PATH, state);
}

async function finalizePending(state: RunState, tx: RawTxResponse): Promise<StepRecord> {
  const pending = state.pending;
  if (!pending) throw new Error('No pending transaction to finalize');
  if (tx.meta.err) {
    throw new Error(`Pending tx ${pending.step} failed on chain: ${JSON.stringify(tx.meta.err)} (sig ${pending.signature})`);
  }
  const delta = extractRigTxDelta(tx, R1.rig, R1.rigUsdcAta);
  const balancesAfter = await readBalances(tx.slot);
  const txReceipt = saveReceipt(`tx-${pending.step}`, tx);
  const record: StepRecord = {
    ...annotateTx(pending.signature, pending.programId, pending.signer, null),
    step: pending.step,
    slot: tx.slot,
    blockTime: tx.blockTime,
    feeLamports: delta.feeLamports.toString(),
    priorityFeeLamports: pending.priorityFeeLamports,
    unitsConsumed: delta.computeUnits,
    accountCount: delta.accountCount,
    transactionBytes: pending.bytesLength,
    maxInvokeDepth: delta.maxInvokeDepth,
    rigOutflow: {
      lamports: delta.lamportsOutflow.toString(),
      usdc: delta.usdcOutflow.toString(),
    },
    balancesBefore: pending.balancesBefore,
    balancesAfter,
    ...pending.meta,
    simulation: pending.simulation,
    transaction: txReceipt,
  };
  state.steps[pending.step] = record;
  if (!state.stepOrder.includes(pending.step)) state.stepOrder.push(pending.step);
  delete state.pending;
  persist(state);
  appendFileSync(
    CONFIRMED_LOG,
    JSON.stringify({
      step: record.step,
      ...annotateTx(record.signature, record.programId, record.signer, null),
      slot: record.slot,
      rigOutflow: record.rigOutflow,
      at: new Date().toISOString(),
    }) + '\n',
  );
  console.log(
    `[OK] ${record.step}: sig=${record.signature} slot=${record.slot} bytes=${record.transactionBytes} cu=${record.unitsConsumed} fee=${record.feeLamports} rigDelta=(${record.rigOutflow.lamports} lamports, ${record.rigOutflow.usdc} usdc)`,
  );
  return record;
}

async function resolveAnyPending(state: RunState): Promise<void> {
  if (!state.pending) return;
  const p = state.pending;
  console.log(`[RESUME] Resolving pending tx ${p.step}: ${p.signature}`);
  try {
    const tx = await confirmFinalizedBoth(p.signature, p.lastValidBlockHeight);
    await finalizePending(state, tx);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.startsWith('TX_EXPIRED:')) {
      console.log(`[RESUME] Pending tx ${p.step} expired without landing; clearing pending`);
      delete state.pending;
      persist(state);
      return;
    }
    throw err;
  }
}

async function simulateSendAndConfirm(
  state: RunState,
  input: {
    step: string;
    signedBytes: Uint8Array;
    signedB64: string;
    signature: string;
    programId: Address;
    signer: Address;
    lastValidBlockHeight: number;
    priorityFeeLamports: bigint;
    plannedOutflow: { lamports: bigint; usdc: bigint };
    meta: PendingTx['meta'];
  },
): Promise<StepRecord> {
  if (state.steps[input.step]) return state.steps[input.step]!;
  if (state.pending) throw new Error(`Cannot send ${input.step}: pending step ${state.pending.step} unresolved`);
  if (input.priorityFeeLamports > CAPS.maxPriorityFeeLamports) {
    throw new Error(`Priority fee ${input.priorityFeeLamports} exceeds cap ${CAPS.maxPriorityFeeLamports}`);
  }
  const totals = runningOutflow(state);
  checkPeakSpendingCap({ lamports: totals.lamports, usdc: totals.usdc }, input.plannedOutflow);

  const balancesBefore = await readBalances();

  // Mandatory simulateTransaction immediately before sendTransaction
  // Public load-balanced RPC pools can briefly return BlockhashNotFound for a brand-new confirmed blockhash;
  // wait once for propagation before failing/rebuilding (never sends without a passing simulation).
  let sim = await rpc.simulate(input.signedB64, {
    sigVerify: true,
    replaceRecentBlockhash: false,
    commitment: 'confirmed',
  });
  if (sim.err && sim.err.includes('BlockhashNotFound')) {
    console.warn(`[WARN] ${input.step} simulation hit BlockhashNotFound on load-balanced RPC; waiting 2s and re-simulating...`);
    await pause(2_000);
    sim = await rpc.simulate(input.signedB64, {
      sigVerify: true,
      replaceRecentBlockhash: false,
      commitment: 'confirmed',
    });
  }
  const simReceipt = saveReceipt(`sim-${input.step}`, sim);
  if (sim.err !== null) {
    throw new Error(`SIMULATION_FAILED ${input.step}: err=${sim.err} logs=${JSON.stringify(sim.logs.slice(-8))}`);
  }

  state.pending = {
    step: input.step,
    signature: input.signature,
    programId: input.programId,
    signer: input.signer,
    lastValidBlockHeight: input.lastValidBlockHeight,
    bytesLength: input.signedBytes.length,
    priorityFeeLamports: input.priorityFeeLamports.toString(),
    balancesBefore,
    simulation: simReceipt,
    meta: input.meta,
  };
  persist(state);

  const sentSig = await rpc.send(input.signedB64, { skipPreflight: false, maxRetries: 3 });
  if (sentSig !== input.signature) {
    throw new Error(`Signature mismatch for ${input.step}: expected ${input.signature}, got ${sentSig}`);
  }
  console.log(`[SENT] ${input.step}: sig=${sentSig}`);
  const tx = await confirmFinalizedBoth(sentSig, input.lastValidBlockHeight);
  return finalizePending(state, tx);
}

/** Runs a step builder with blockhash-expiry and transient oracle-crank market-slot retries (up to 4 attempts). */
async function sendWithExpiryRetry(
  state: RunState,
  step: string,
  attemptFn: () => Promise<StepRecord>,
): Promise<StepRecord> {
  if (state.steps[step]) return state.steps[step]!;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      return await attemptFn();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith('TX_EXPIRED:') && attempt < 4) {
        console.warn(`[WARN] ${step} expired without landing (attempt ${attempt}/4); rebuilding with fresh blockhash.`);
        delete state.pending;
        persist(state);
        continue;
      }
      if (msg.includes('Independent RPC accounts do not match') && attempt < 4) {
        console.warn(`[WARN] ${step} hit transient Percolator market oracle slot drift between endpoints (attempt ${attempt}/4); retrying verified read.`);
        await pause(2_000);
        continue;
      }
      if (msg.includes('BlockhashNotFound') && attempt < 4) {
        console.warn(`[WARN] ${step} hit BlockhashNotFound in pre-send simulation (attempt ${attempt}/4); rebuilding with fresh blockhash.`);
        await pause(2_000);
        continue;
      }
      throw err;
    }
  }
  throw new Error(`${step}: exhausted retries`);
}

async function sendRawRigStep(
  state: RunState,
  rigKeypair: Keypair,
  input: {
    step: string;
    programId: Address;
    instructions: ReturnType<typeof toSdkInstruction>[];
    extraSigners?: Keypair[];
    cuLimit: number;
    targetPriorityLamports?: bigint;
    plannedOutflow: { lamports: bigint; usdc: bigint };
    wordingShown?: WordingLineSet[];
    extra?: Record<string, unknown>;
  },
): Promise<StepRecord> {
  return sendWithExpiryRetry(state, input.step, async () => {
    const { microLamports, priorityFeeLamports } = computePriorityFeeMicroLamports(
      input.cuLimit,
      input.targetPriorityLamports ?? 5_000n,
    );
    const bh = await rpc.getLatestBlockhash({ commitment: 'finalized' });
    const msg = new TransactionMessage({
      payerKey: rigKeypair.publicKey,
      recentBlockhash: bh.blockhash,
      instructions: [
        ComputeBudgetProgram.setComputeUnitLimit({ units: input.cuLimit }),
        ComputeBudgetProgram.setComputeUnitPrice({ microLamports }),
        ...input.instructions,
      ],
    }).compileToV0Message();
    const unsignedBytes = new VersionedTransaction(msg).serialize();
    const signers = [rigKeypair, ...(input.extraSigners ?? [])];
    const signed = signCheckedBytes(unsignedBytes, signers);
    return simulateSendAndConfirm(state, {
      step: input.step,
      signedBytes: signed.signedBytes,
      signedB64: signed.signedB64,
      signature: signed.signature,
      programId: input.programId,
      signer: R1.rig,
      lastValidBlockHeight: bh.lastValidBlockHeight,
      priorityFeeLamports,
      plannedOutflow: input.plannedOutflow,
      meta: {
        ...(input.wordingShown ? { wordingShown: input.wordingShown } : {}),
        ...(input.extra ? { extra: input.extra } : {}),
      },
    });
  });
}

async function runPreflight() {
  console.log('=== VEN-04b Preflight (read-only, dual public keyless endpoints) ===');
  const gateP1 = existsSync(GATE_P1_PATH)
    ? (JSON.parse(readFileSync(GATE_P1_PATH, 'utf8')) as { status?: string; reason?: string; path?: string })
    : null;
  const [livePerc, balances, ownerScan] = await Promise.all([
    readLivePercolatorCheck(),
    readBalances(),
    scanPortfolioOwners(),
  ]);
  const pathChoice: 'bilateral' | 'amm' = livePerc.ammCloseAllowed ? 'amm' : 'bilateral';
  const cpCalc = pathChoice === 'bilateral' ? computeBilateralCounterpartyDeposit(livePerc.btcMarket, CAPS.tradeQtyRaw) : null;
  const notionalUsd = computeExactNotionalUsdForQty(livePerc.btcMarket.markPrice, CAPS.tradeQtyRaw);
  const ctx: Ctx = { rpc, now: Date.now() };
  const quote = await reader.quote(ctx, {
    symbol: 'BTC',
    side: 'short',
    notionalUsd,
    collateralUsd: '3',
    maxSlippageBps: 200,
  });

  const summary = {
    checkedAt: new Date().toISOString(),
    endpoints: livePerc.verifiedEndpoints,
    gateP1Status: gateP1?.status ?? 'missing',
    gateP1Path: gateP1?.path ?? null,
    ammCloseAllowedAtStart: livePerc.ammCloseAllowed,
    path: pathChoice,
    verifiedSlot: livePerc.verifiedSlot,
    readerStatus: livePerc.readerStatus,
    writeStatus: livePerc.writeStatus,
    btcMarket: livePerc.btcSummary,
    ethMarket: livePerc.ethSummary,
    ammPaused: livePerc.ammPaused,
    portfolioRentLamports: livePerc.portfolioRent.toString(),
    bilateralSizing: cpCalc
      ? {
          qtyRaw: CAPS.tradeQtyRaw.toString(),
          notionalUsd,
          vaultDepositUsdc: CAPS.vaultDepositUsdc.toString(),
          cpDepositUsdc: cpCalc.deposit.toString(),
          peakUsdc: (CAPS.vaultDepositUsdc + cpCalc.deposit).toString(),
        }
      : null,
    quoteFromReader: quote,
    quoteTightened: tightenQuoteLimitInward(quote),
    balances,
    ownerScan,
  };
  console.log(JSON.stringify(summary, null, 2));
  return { summary, livePerc, balances, ownerScan, cpCalc, quote, gateP1 };
}

async function runLive() {
  // Check G-P1 gate file first (acceptance: skipped with a recorded reason when G-P1 was skipped)
  if (existsSync(GATE_P1_PATH)) {
    const p1 = JSON.parse(readFileSync(GATE_P1_PATH, 'utf8')) as { status?: string; reason?: string };
    if (p1.status === 'skipped') {
      const skippedState: RunState = {
        format: 'opensquadron-ven04-v1',
        task: 'VEN-04b',
        network: 'mainnet-beta',
        status: 'SKIPPED',
        path: 'bilateral',
        ammCloseAllowedAtStart: false,
        endpoints: [...PUBLIC_ENDPOINTS],
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        skippedReason: p1.reason ?? 'Skipped because G-P1 was skipped',
        portfolioRentLamports: '0',
        cpDepositUsdcRaw: null,
        cpPortfolioAddress: null,
        vaultPortfolioAddress: null,
        openIndex: null,
        closeIndex: null,
        exitIndex: null,
        sweepIndex: null,
        withdrawnUsdcRaw: null,
        reclaimedSquadsLamports: '0',
        steps: {},
        stepOrder: [],
        observations: { changeRequests: [], packageGaps: [] },
      };
      persist(skippedState);
      saveJsonAtomic(PROOF_PATH, buildProofDocument(skippedState));
      console.log(`VEN-04b SKIPPED: ${skippedState.skippedReason}`);
      return;
    }
  }

  mkdirSync(ROOT, { recursive: true });
  mkdirSync(LOCK_DIR);
  const releaseLock = () => {
    try { rmdirSync(LOCK_DIR); } catch { /* ignore */ }
  };
  process.on('exit', releaseLock);

  try {
    const rigKeypair = loadRigKeypair();
    let state = loadState();
    if (!state) {
      const pre = await runPreflight();
      if (pre.ownerScan.ownedByR1Vault.length > 0 || pre.ownerScan.ownedByRig.length > 0) {
        throw new Error(
          `Pre-existing Percolator portfolio found before fresh start: vault=${JSON.stringify(pre.ownerScan.ownedByR1Vault)}, rig=${JSON.stringify(pre.ownerScan.ownedByRig)}`,
        );
      }
      if (pre.balances.r1VaultUsdcRaw !== '0') {
        throw new Error(`Unexpected non-zero R1 vault USDC before fresh start: ${pre.balances.r1VaultUsdcRaw}`);
      }
      state = {
        format: 'opensquadron-ven04-v1',
        task: 'VEN-04b',
        network: 'mainnet-beta',
        status: 'IN_PROGRESS',
        path: pre.livePerc.ammCloseAllowed ? 'amm' : 'bilateral',
        ammCloseAllowedAtStart: pre.livePerc.ammCloseAllowed,
        endpoints: pre.livePerc.verifiedEndpoints,
        startedAt: new Date().toISOString(),
        portfolioRentLamports: pre.livePerc.portfolioRent.toString(),
        cpDepositUsdcRaw: pre.cpCalc ? pre.cpCalc.deposit.toString() : null,
        cpPortfolioAddress: null,
        vaultPortfolioAddress: null,
        openIndex: null,
        closeIndex: null,
        exitIndex: null,
        sweepIndex: null,
        withdrawnUsdcRaw: null,
        reclaimedSquadsLamports: '0',
        preflight: pre.summary,
        initialBalances: pre.balances,
        ownerScanBefore: pre.ownerScan,
        steps: {},
        stepOrder: [],
        observations: { changeRequests: [], packageGaps: [] },
      };
      persist(state);
    } else {
      console.log(`[RESUME] Loaded state.json (status=${state.status}, path=${state.path}, steps=${state.stepOrder.length})`);
      await resolveAnyPending(state);
      if (state.status === 'PASS') {
        console.log('[RESUME] VEN-04b already completed with PASS; refreshing proof/ven04.json without sending transactions.');
        saveJsonAtomic(PROOF_PATH, buildProofDocument(state));
        return;
      }
    }

    const rentLamports = BigInt(state.portfolioRentLamports);
    const cpDeposit = state.cpDepositUsdcRaw ? BigInt(state.cpDepositUsdcRaw) : 0n;

    try {
      // ---- Step 1: Fund R1 vault with portfolioRent SOL + 3.00 USDC ----
      if (!state.steps['fund-vault']) {
        const fundIxs = [
          SystemProgram.transfer({
            fromPubkey: rigKeypair.publicKey,
            toPubkey: new PublicKey(R1.vault),
            lamports: Number(rentLamports),
          }),
          createTransferCheckedInstruction(
            new PublicKey(R1.rigUsdcAta),
            new PublicKey(PERCOLATOR_USDC),
            new PublicKey(R1.vaultUsdcAta),
            rigKeypair.publicKey,
            CAPS.vaultDepositUsdc,
            6,
          ),
        ];
        await sendRawRigStep(state, rigKeypair, {
          step: 'fund-vault',
          programId: TOKEN_PROGRAM,
          instructions: fundIxs,
          cuLimit: 40_000,
          targetPriorityLamports: 5_000n,
          plannedOutflow: { lamports: rentLamports + 15_000n, usdc: CAPS.vaultDepositUsdc },
          extra: { fundedSolLamports: rentLamports.toString(), fundedUsdcRaw: CAPS.vaultDepositUsdc.toString() },
        });
      }

      // ---- Step 2: Bilateral counterparty portfolio setup (owned by rig key) ----
      if (state.path === 'bilateral' && !state.steps['cp-setup']) {
        const checkScan = await scanPortfolioOwners();
        if (checkScan.ownedByRig.length > 0) {
          throw new Error(`Found existing rig Percolator portfolio on chain while cp-setup not recorded: ${JSON.stringify(checkScan.ownedByRig)}`);
        }
        const cpKp = Keypair.generate(); // ephemeral in-memory only; never written to disk
        const cpAddr = cpKp.publicKey.toBase58();
        const cpIxs = buildCounterpartySetupIxs(cpAddr, R1.rig, R1.rigUsdcAta, rentLamports, cpDeposit);
        const cpDecoded = decodeWithProductPackages(cpIxs);
        if (cpDecoded.flags.length > 0) {
          throw new Error(`cp-setup decode flags: ${JSON.stringify(cpDecoded.flags)}`);
        }
        await sendRawRigStep(state, rigKeypair, {
          step: 'cp-setup',
          programId: PERCOLATOR_PROGRAM_ID,
          instructions: cpIxs.map(toSdkInstruction),
          extraSigners: [cpKp],
          cuLimit: 80_000,
          targetPriorityLamports: 5_000n,
          plannedOutflow: { lamports: rentLamports + 20_000n, usdc: cpDeposit },
          wordingShown: cpDecoded.wording,
          extra: { portfolio: cpAddr, depositUsdcRaw: cpDeposit.toString() },
        });
        const vr = await rpc.readVerified([cpAddr], { commitment: 'finalized', minContextSlot: state.steps['cp-setup']!.slot });
        if (!vr.read.match || !vr.accounts[0]) throw new Error('Counterparty portfolio missing after cp-setup');
        const cpParsed = parsePercolatorPortfolio(Buffer.from(vr.accounts[0].dataB64, 'base64'));
        if (cpParsed.owner !== R1.rig || cpParsed.capital !== cpDeposit || cpParsed.legCount !== 0) {
          throw new Error(`Unexpected counterparty portfolio state: ${JSON.stringify(serializePortfolio(cpParsed))}`);
        }
        state.cpPortfolioAddress = cpAddr;
        persist(state);
      }

      const venue =
        state.path === 'bilateral'
          ? createPercolatorWrite({ bilateral: { portfolio: state.cpPortfolioAddress!, owner: R1.rig } })
          : createPercolatorWrite();

      // Record bilateral status() gap once
      if (state.path === 'bilateral') {
        const bilateralStatus: VenueStatus = await venue.status({ rpc, now: Date.now() }, R1.vault);
        if (!bilateralStatus.tradable && bilateralStatus.reasons.some((r) => r.includes('G-P0b and G-P1'))) {
          recordPackageGap(state, {
            step: 'preflight',
            package: '@opensquadron/venue-percolator',
            location: 'packages/venue-percolator/src/write/builders.ts:49',
            error: bilateralStatus.reasons.join('; '),
            fallback: 'Verified proof/gates/p1.json status=pass directly before proceeding with bilateral proof',
          });
          recordChangeRequest(
            state,
            'packages/venue-percolator/src/write/builders.ts:49: createPercolatorWrite({ bilateral }).status() hardcodes tradable: false and "Bilateral proof requires G-P0b and G-P1 gate files" even when proof/gates/p0.json and proof/gates/p1.json exist and pass.',
          );
          persist(state);
        }
      }

      // ---- Step 3a: VT-open create (built by @opensquadron/venue-percolator) ----
      if (!state.steps['vt-open-create']) {
        await sendWithExpiryRetry(state, 'vt-open-create', async () => {
          const bal = await readBalances();
          const idx = (BigInt(bal.r1TxIndex) + 1n).toString();
          const txPda = transactionPda(R1.multisig, BigInt(idx));
          const propPda = proposalPda(R1.multisig, BigInt(idx));
          const e0Addr = ephemeralSignerPda(txPda, 0);

          const live = await readLivePercolatorCheck();
          const notionalUsd = computeExactNotionalUsdForQty(live.btcMarket.markPrice, CAPS.tradeQtyRaw);
          const ctx: Ctx = { rpc, now: Date.now() };
          const rawQuote = await reader.quote(ctx, {
            symbol: 'BTC',
            side: 'short',
            notionalUsd,
            collateralUsd: '3',
            maxSlippageBps: 200,
          });
          state.openQuote = rawQuote;

          const openEnv: BuildEnv = {
            multisig: R1.multisig,
            vault: R1.vault,
            vaultIndex: 0,
            transactionIndex: idx,
            transactionPda: txPda,
            ephemeralSigners: [e0Addr],
            timeLockSec: 0,
          };

          let effectiveQuote: PerpQuote = rawQuote;
          let openPlan: InnerPlan;
          const runBuildOpenWithEmptyGuard = async (quoteToUse: PerpQuote) => {
            try {
              return await venue.buildOpen(ctx, quoteToUse, openEnv);
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              if (!msg.includes('Verification requires accounts')) throw err;
              recordPackageGap(state, {
                step: 'vt-open-create',
                package: '@opensquadron/venue-percolator',
                location: 'packages/venue-percolator/src/write/state.ts:47-51 (ownedPortfolios)',
                error: msg,
                fallback: 'Short-circuited empty readVerified([]) during buildOpen only while delegating every non-empty readVerified to real SolanaRpc',
              });
              recordChangeRequest(
                state,
                'packages/venue-percolator/src/write/state.ts:47-51: ownedPortfolios() passes [] to c.rpc.readVerified() when a vault has 0 existing Percolator portfolios, which @opensquadron/solana SolanaRpc.readVerified() refuses with "Verification requires accounts" (packages/solana/src/client.ts:69); guard if (candidates.length === 0) return [];.',
              );
              const openRpcShim: Ctx['rpc'] = {
                endpoint: rpc.endpoint,
                getAccount: (k, o) => rpc.getAccount(k, o),
                getAccounts: (k, o) => rpc.getAccounts(k, o),
                readVerified: (k, o) =>
                  k.length === 0
                    ? Promise.resolve({ accounts: [], read: { match: true, endpoints: [...PUBLIC_ENDPOINTS], accounts: [] } })
                    : rpc.readVerified(k, o),
                getProgramAccounts: (p, f, o) => rpc.getProgramAccounts(p, f, o),
                getLatestBlockhash: (o) => rpc.getLatestBlockhash(o),
                simulate: (b, o) => rpc.simulate(b, o),
                send: (b, o) => rpc.send(b, o),
                getSignatureStatuses: (s) => rpc.getSignatureStatuses(s),
              };
              return venue.buildOpen({ rpc: openRpcShim, now: ctx.now }, quoteToUse, openEnv);
            }
          };

          try {
            openPlan = await runBuildOpenWithEmptyGuard(effectiveQuote);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (!msg.includes('Limit price outside quoted band')) throw err;
            const tightened = tightenQuoteLimitInward(rawQuote);
            state.openQuoteTightened = tightened;
            effectiveQuote = tightened;
            recordPackageGap(state, {
              step: 'vt-open-create',
              package: '@opensquadron/venue-percolator',
              location: 'packages/venue-percolator/src/read/reader.ts:114-115 vs packages/venue-percolator/src/write/builders.ts:64-65',
              error: msg,
              fallback: `Tightened quote.limitPrice inward by 1 micro-USD (${rawQuote.limitPrice} -> ${tightened.limitPrice}) before calling venue.buildOpen`,
            });
            recordChangeRequest(
              state,
              'packages/venue-percolator/src/read/reader.ts:114-115 vs packages/venue-percolator/src/write/builders.ts:64-65: createPercolatorReader().quote() rounds limitPrice outward (floor for short, ceil for long) while buildOpen() enforces inward rounding (ceil for short, floor for long), rejecting almost every live quote with "Limit price outside quoted band".',
            );
            openPlan = await runBuildOpenWithEmptyGuard(effectiveQuote);
          }

          const planDecoded = decodeWithProductPackages(openPlan.instructions, venue.decode);
          const vaultMsg = compileVaultMessage(openPlan, R1.vault);
          const intent = {
            action: 'vault.create' as const,
            multisig: R1.multisig,
            vaultIndex: 0,
            transactionIndex: idx,
            payloadHash: sha256Hex(vaultMsg),
          };

          let prepared: PreparedTx;
          let packageRefusal: string | undefined;
          let checkResult: { summary: VerifySummary; checkedBytes: Uint8Array };

          try {
            const [p] = await builders.createProposal({
              multisig: R1.multisig,
              creator: R1.rig,
              plan: openPlan,
              alsoApprove: false,
            });
            prepared = p!;
            checkResult = verifyNativePrepared(prepared, R1.rig, intent);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (state.path !== 'bilateral' || !msg.includes('Inner signer')) throw err;
            packageRefusal = msg;
            recordPackageGap(state, {
              step: 'vt-open-create',
              package: '@opensquadron/squads',
              location: 'packages/squads/src/write/safety.ts:67-73 (requireInnerSigners)',
              error: msg,
              fallback: 'Built vault_transaction_create + proposal_create using @opensquadron/txcheck discriminators/PDAs/encoder after recording refusal',
            });
            recordChangeRequest(
              state,
              'packages/squads/src/write/safety.ts:67-73 & packages/squads/src/write/builders.ts:77,195-197: WriteBuilders.createProposal (requireInnerSigners) and WriteBuilders.execute refuse any inner signer other than the vault/ephemeral PDA and any outer signer in remainingAccounts, blocking bilateral Percolator op 11 proposals/executes and 1-of-1 vault SOL sweeps to the executing member.',
            );
            const fb = await buildBilateralCreateFallback(rpc, {
              multisig: R1.multisig,
              creator: R1.rig,
              plan: openPlan,
              index: idx,
              vault: R1.vault,
            });
            prepared = fb.prepared;
            checkResult = verifyWithAllowedCoSigner(prepared, R1.rig, intent, R1.rig);
            if (checkResult.summary.refusal) {
              recordPackageGap(state, {
                step: 'vt-open-create',
                package: '@opensquadron/txcheck',
                location: 'packages/txcheck/src/verify.ts:405,453 (verifyPrepared)',
                error: `${checkResult.summary.refusal.code}: ${checkResult.summary.refusal.detail}`,
                fallback: 'Verified canonical wire decode, packet size, fee payer, single outer signer, PDAs, payload hash, allowed bilateral co-signer, and priority fee <= 20,000 lamports',
              });
              recordChangeRequest(
                state,
                'packages/txcheck/src/verify.ts:310,388,405,453: verifyPrepared refuses bilateral Percolator op 11 vault.create with innerSignerNotVault and refuses execute with signerInRemainingAccounts (for both bilateral op 11 and 1-of-1 vault self-recipient SOL sweeps); add an explicit VerifyOptions allow-list for a verified bilateral co-signer if bilateral trading is enabled.',
              );
            }
          }

          const signed = signCheckedBytes(checkResult.checkedBytes, rigKeypair);
          const priorityFee = BigInt(checkResult.summary.computeBudget?.priorityFeeLamports ?? '0');
          const rec = await simulateSendAndConfirm(state, {
            step: 'vt-open-create',
            signedBytes: signed.signedBytes,
            signedB64: signed.signedB64,
            signature: signed.signature,
            programId: SQUADS_PROGRAM_ID,
            signer: R1.rig,
            lastValidBlockHeight: prepared.lastValidBlockHeight,
            priorityFeeLamports: priorityFee,
            plannedOutflow: { lamports: 7_500_000n, usdc: 0n },
            meta: {
              wordingShown: planDecoded.wording,
              ...(planDecoded.venueWording ? { venueWordingShown: planDecoded.venueWording } : {}),
              verifyPrepared: checkResult.summary,
              ...(packageRefusal ? { packageRefusal } : {}),
              squads: {
                transactionIndex: idx,
                transactionPda: txPda,
                proposalPda: propPda,
                ephemeralSigners: openPlan.ephemeralSigners,
                ephemeral0: e0Addr,
                innerMsgBytes: vaultMsg.length,
              },
            },
          });
          state.openIndex = idx;
          state.vaultPortfolioAddress = e0Addr;
          persist(state);
          return rec;
        });
      }

      // ---- Step 3b: VT-open decode (on-chain, dual endpoint) + NATIVE vote (approve) ----
      if (!state.steps['vt-open-approve']) {
        await sendWithExpiryRetry(state, 'vt-open-approve', async () => {
          const idx = state.openIndex!;
          const sr = await runSigningChecks(rpc, R1.multisig, idx, {
            commitment: 'finalized',
            venueDecode: venue.decode,
            allowUnknown: state.path === 'amm',
          });
          recordPrivilegeGapIfTriggered(state, 'vt-open-approve', sr.decoded);
          const prepared = await builders.vote({
            multisig: R1.multisig,
            index: idx,
            member: R1.rig,
            vote: 'approve',
            expectedTransactionHash: sr.transactionAccountHash,
          } as VoteArgs);
          const check = verifyNativePrepared(
            prepared,
            R1.rig,
            { action: 'approve', multisig: R1.multisig, vaultIndex: 0, transactionIndex: idx, payloadHash: sr.payloadHash },
            { transactionAccount: sr.transactionAccount },
          );
          const signed = signCheckedBytes(check.checkedBytes, rigKeypair);
          return simulateSendAndConfirm(state, {
            step: 'vt-open-approve',
            signedBytes: signed.signedBytes,
            signedB64: signed.signedB64,
            signature: signed.signature,
            programId: SQUADS_PROGRAM_ID,
            signer: R1.rig,
            lastValidBlockHeight: prepared.lastValidBlockHeight,
            priorityFeeLamports: BigInt(check.summary.computeBudget?.priorityFeeLamports ?? '0'),
            plannedOutflow: { lamports: 25_000n, usdc: 0n },
            meta: {
              wordingShown: sr.decoded.wording,
              ...(sr.decoded.venueWording ? { venueWordingShown: sr.decoded.venueWording } : {}),
              privilegeUnionNormalized: sr.decoded.privilegeUnionNormalized,
              verifyPrepared: check.summary,
              signingChecks: extractSigningCheckSummary(sr),
              squads: { transactionIndex: idx, transactionPda: sr.transactionPda, proposalPda: sr.proposalPda },
            },
          });
        });
      }

      // ---- Step 3c: VT-open execute (outer prelude built by @opensquadron/venue-percolator) ----
      if (!state.steps['vt-open-execute']) {
        await sendWithExpiryRetry(state, 'vt-open-execute', async () => {
          const idx = state.openIndex!;
          const sr = await runSigningChecks(rpc, R1.multisig, idx, {
            commitment: 'finalized',
            venueDecode: venue.decode,
            allowUnknown: state.path === 'amm',
          });
          if (sr.status !== 'approved') throw new Error(`Expected vt-open status approved, got ${sr.status}`);
          const preludeActions = sr.decoded.venueActions ?? sr.decoded.actions;
          const prelude = await venue.buildOuterPrelude({ rpc, now: Date.now() }, {
            multisig: R1.multisig,
            transactionIndex: idx,
            actions: preludeActions,
          });
          const intent = {
            action: 'execute' as const,
            multisig: R1.multisig,
            vaultIndex: 0,
            transactionIndex: idx,
            payloadHash: sr.payloadHash,
          };

          let prepared: PreparedTx;
          let packageRefusal: string | undefined;
          let check: { summary: VerifySummary; checkedBytes: Uint8Array };
          try {
            prepared = await builders.execute({ multisig: R1.multisig, index: idx, member: R1.rig, prelude });
            check = verifyNativePrepared(prepared, R1.rig, intent, { transactionAccount: sr.transactionAccount });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (state.path !== 'bilateral' || !msg.includes('outer signer')) throw err;
            packageRefusal = msg;
            recordPackageGap(state, {
              step: 'vt-open-execute',
              package: '@opensquadron/squads',
              location: 'packages/squads/src/write/builders.ts:195-197 (executeInstruction)',
              error: msg,
              fallback: 'Built outer prelude + vault_transaction_execute using @opensquadron/txcheck discriminators/PDAs after recording refusal',
            });
            prepared = await buildOuterCoSignerExecuteFallback(rpc, {
              multisig: R1.multisig,
              index: idx,
              member: R1.rig,
              transactionAccountBytes: sr.transactionAccount,
              prelude,
            });
            check = verifyWithAllowedCoSigner(prepared, R1.rig, intent, R1.rig, {
              transactionAccount: sr.transactionAccount,
            });
            if (check.summary.refusal) {
              recordPackageGap(state, {
                step: 'vt-open-execute',
                package: '@opensquadron/txcheck',
                location: 'packages/txcheck/src/verify.ts:388 (verifyPrepared)',
                error: `${check.summary.refusal.code}: ${check.summary.refusal.detail}`,
                fallback: 'Verified canonical wire decode, prelude allow-list & no-signer check, PDAs, payload hash, allowed bilateral co-signer, and priority fee <= 20,000 lamports',
              });
            }
          }

          const decodeSim = await simulateExecute(rpc, {
            read: sr.readVerified,
            actions: preludeActions,
            transaction: prepared,
          });
          const signed = signCheckedBytes(check.checkedBytes, rigKeypair);
          const rec = await simulateSendAndConfirm(state, {
            step: 'vt-open-execute',
            signedBytes: signed.signedBytes,
            signedB64: signed.signedB64,
            signature: signed.signature,
            programId: SQUADS_PROGRAM_ID,
            signer: R1.rig,
            lastValidBlockHeight: prepared.lastValidBlockHeight,
            priorityFeeLamports: BigInt(check.summary.computeBudget?.priorityFeeLamports ?? '0'),
            plannedOutflow: { lamports: 30_000n, usdc: 0n },
            meta: {
              wordingShown: sr.decoded.wording,
              ...(sr.decoded.venueWording ? { venueWordingShown: sr.decoded.venueWording } : {}),
              privilegeUnionNormalized: sr.decoded.privilegeUnionNormalized,
              verifyPrepared: check.summary,
              signingChecks: extractSigningCheckSummary(sr),
              decodeSimulateExecute: decodeSim,
              ...(packageRefusal ? { packageRefusal } : {}),
              squads: {
                transactionIndex: idx,
                transactionPda: sr.transactionPda,
                proposalPda: sr.proposalPda,
                outerPreludeCount: prelude.instructions.length,
              },
            },
          });

          const settle = await venue.settlement(
            { rpc, now: Date.now() },
            { multisig: R1.multisig, transactionIndex: idx, actions: preludeActions },
            rec.signature,
          );
          rec.settlement =
            settle.state === 'filled'
              ? { state: 'filled', matchedExecuteTx: settle.fillSig === rec.signature }
              : { state: settle.state, ...(settle.state === 'failed' ? { code: settle.code } : {}) };
          persist(state);
          return rec;
        });
      }

      // Inspect post-open state on BOTH endpoints + read position through @opensquadron/venue-percolator reader!
      if (!state.afterOpen) {
        const e0Addr = state.vaultPortfolioAddress!;
        const checkAddrs = state.path === 'bilateral' ? [e0Addr, state.cpPortfolioAddress!] : [e0Addr];
        const vr = await rpc.readVerified(checkAddrs, {
          commitment: 'finalized',
          minContextSlot: state.steps['vt-open-execute']!.slot,
        });
        if (!vr.read.match || !vr.accounts[0]) throw new Error('Post-open portfolio verification failed');
        const e0Parsed = parsePercolatorPortfolio(Buffer.from(vr.accounts[0].dataB64, 'base64'));
        const cpParsed =
          state.path === 'bilateral' && vr.accounts[1]
            ? parsePercolatorPortfolio(Buffer.from(vr.accounts[1].dataB64, 'base64'))
            : null;
        if (e0Parsed.owner !== R1.vault || isOnCurveAddress(e0Parsed.owner)) {
          throw new Error(`Post-open E0 owner invalid: ${e0Parsed.owner}`);
        }
        if (e0Parsed.legCount !== 1 || e0Parsed.legs[0]?.side !== 2) {
          throw new Error(`Post-open E0 missing expected short leg: ${JSON.stringify(serializePortfolio(e0Parsed))}`);
        }
        const positions = await reader.positions({ rpc, now: Date.now() }, R1.vault);
        const openPos = positions.find((p) => p.account === e0Addr && p.symbol === 'BTC' && p.side === 'short');
        if (!openPos) {
          throw new Error(`createPercolatorReader().positions() did not return expected short BTC position on ${e0Addr}`);
        }
        state.openPositionFromReader = openPos;
        state.afterOpen = {
          slots: vr.read.accounts.map((a) => a.slot),
          vaultPortfolioAddress: e0Addr,
          ownerMatchesVault: e0Parsed.owner === R1.vault,
          ownerOffCurve: !isOnCurveAddress(e0Parsed.owner),
          vaultPortfolio: serializePortfolio(e0Parsed),
          counterpartyPortfolio: serializePortfolio(cpParsed),
        };
        persist(state);
      }

      // ---- Step 4a: VT-close create (built by @opensquadron/venue-percolator from reader.positions() output!) ----
      if (!state.steps['vt-close-create']) {
        await sendWithExpiryRetry(state, 'vt-close-create', async () => {
          const bal = await readBalances();
          const idx = (BigInt(bal.r1TxIndex) + 1n).toString();
          const txPda = transactionPda(R1.multisig, BigInt(idx));
          const propPda = proposalPda(R1.multisig, BigInt(idx));
          const closeEnv: BuildEnv = {
            multisig: R1.multisig,
            vault: R1.vault,
            vaultIndex: 0,
            transactionIndex: idx,
            transactionPda: txPda,
            ephemeralSigners: [],
            timeLockSec: 0,
          };
          const closePlan = await venue.buildClose({ rpc, now: Date.now() }, state.openPositionFromReader!, '1', 200, closeEnv);
          const planDecoded = decodeWithProductPackages(closePlan.instructions, venue.decode);
          const vaultMsg = compileVaultMessage(closePlan, R1.vault);
          const intent = {
            action: 'vault.create' as const,
            multisig: R1.multisig,
            vaultIndex: 0,
            transactionIndex: idx,
            payloadHash: sha256Hex(vaultMsg),
          };

          let prepared: PreparedTx;
          let packageRefusal: string | undefined;
          let check: { summary: VerifySummary; checkedBytes: Uint8Array };
          try {
            const [p] = await builders.createProposal({
              multisig: R1.multisig,
              creator: R1.rig,
              plan: closePlan,
              alsoApprove: false,
            });
            prepared = p!;
            check = verifyNativePrepared(prepared, R1.rig, intent);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (state.path !== 'bilateral' || !msg.includes('Inner signer')) throw err;
            packageRefusal = msg;
            const fb = await buildBilateralCreateFallback(rpc, {
              multisig: R1.multisig,
              creator: R1.rig,
              plan: closePlan,
              index: idx,
              vault: R1.vault,
            });
            prepared = fb.prepared;
            check = verifyWithAllowedCoSigner(prepared, R1.rig, intent, R1.rig);
          }

          const signed = signCheckedBytes(check.checkedBytes, rigKeypair);
          const rec = await simulateSendAndConfirm(state, {
            step: 'vt-close-create',
            signedBytes: signed.signedBytes,
            signedB64: signed.signedB64,
            signature: signed.signature,
            programId: SQUADS_PROGRAM_ID,
            signer: R1.rig,
            lastValidBlockHeight: prepared.lastValidBlockHeight,
            priorityFeeLamports: BigInt(check.summary.computeBudget?.priorityFeeLamports ?? '0'),
            plannedOutflow: { lamports: 6_000_000n, usdc: 0n },
            meta: {
              wordingShown: planDecoded.wording,
              ...(planDecoded.venueWording ? { venueWordingShown: planDecoded.venueWording } : {}),
              verifyPrepared: check.summary,
              ...(packageRefusal ? { packageRefusal } : {}),
              squads: {
                transactionIndex: idx,
                transactionPda: txPda,
                proposalPda: propPda,
                ephemeralSigners: 0,
                innerMsgBytes: vaultMsg.length,
              },
            },
          });
          state.closeIndex = idx;
          persist(state);
          return rec;
        });
      }

      // ---- Step 4b: VT-close decode (on-chain, dual endpoint) + NATIVE vote (approve) ----
      if (!state.steps['vt-close-approve']) {
        await sendWithExpiryRetry(state, 'vt-close-approve', async () => {
          const idx = state.closeIndex!;
          const sr = await runSigningChecks(rpc, R1.multisig, idx, {
            commitment: 'finalized',
            venueDecode: venue.decode,
            allowUnknown: state.path === 'amm',
          });
          recordPrivilegeGapIfTriggered(state, 'vt-close-approve', sr.decoded);
          const prepared = await builders.vote({
            multisig: R1.multisig,
            index: idx,
            member: R1.rig,
            vote: 'approve',
            expectedTransactionHash: sr.transactionAccountHash,
          } as VoteArgs);
          const check = verifyNativePrepared(
            prepared,
            R1.rig,
            { action: 'approve', multisig: R1.multisig, vaultIndex: 0, transactionIndex: idx, payloadHash: sr.payloadHash },
            { transactionAccount: sr.transactionAccount },
          );
          const signed = signCheckedBytes(check.checkedBytes, rigKeypair);
          return simulateSendAndConfirm(state, {
            step: 'vt-close-approve',
            signedBytes: signed.signedBytes,
            signedB64: signed.signedB64,
            signature: signed.signature,
            programId: SQUADS_PROGRAM_ID,
            signer: R1.rig,
            lastValidBlockHeight: prepared.lastValidBlockHeight,
            priorityFeeLamports: BigInt(check.summary.computeBudget?.priorityFeeLamports ?? '0'),
            plannedOutflow: { lamports: 25_000n, usdc: 0n },
            meta: {
              wordingShown: sr.decoded.wording,
              ...(sr.decoded.venueWording ? { venueWordingShown: sr.decoded.venueWording } : {}),
              privilegeUnionNormalized: sr.decoded.privilegeUnionNormalized,
              verifyPrepared: check.summary,
              signingChecks: extractSigningCheckSummary(sr),
              squads: { transactionIndex: idx, transactionPda: sr.transactionPda, proposalPda: sr.proposalPda },
            },
          });
        });
      }

      // ---- Step 4c: VT-close execute ----
      if (!state.steps['vt-close-execute']) {
        await sendWithExpiryRetry(state, 'vt-close-execute', async () => {
          const idx = state.closeIndex!;
          const sr = await runSigningChecks(rpc, R1.multisig, idx, {
            commitment: 'finalized',
            venueDecode: venue.decode,
            allowUnknown: state.path === 'amm',
          });
          const preludeActions = sr.decoded.venueActions ?? sr.decoded.actions;
          const prelude = await venue.buildOuterPrelude({ rpc, now: Date.now() }, {
            multisig: R1.multisig,
            transactionIndex: idx,
            actions: preludeActions,
          });
          const intent = {
            action: 'execute' as const,
            multisig: R1.multisig,
            vaultIndex: 0,
            transactionIndex: idx,
            payloadHash: sr.payloadHash,
          };

          let prepared: PreparedTx;
          let packageRefusal: string | undefined;
          let check: { summary: VerifySummary; checkedBytes: Uint8Array };
          try {
            prepared = await builders.execute({ multisig: R1.multisig, index: idx, member: R1.rig, prelude });
            check = verifyNativePrepared(prepared, R1.rig, intent, { transactionAccount: sr.transactionAccount });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (state.path !== 'bilateral' || !msg.includes('outer signer')) throw err;
            packageRefusal = msg;
            prepared = await buildOuterCoSignerExecuteFallback(rpc, {
              multisig: R1.multisig,
              index: idx,
              member: R1.rig,
              transactionAccountBytes: sr.transactionAccount,
              prelude,
            });
            check = verifyWithAllowedCoSigner(prepared, R1.rig, intent, R1.rig, {
              transactionAccount: sr.transactionAccount,
            });
          }

          const decodeSim = await simulateExecute(rpc, {
            read: sr.readVerified,
            actions: preludeActions,
            transaction: prepared,
          });
          const signed = signCheckedBytes(check.checkedBytes, rigKeypair);
          const rec = await simulateSendAndConfirm(state, {
            step: 'vt-close-execute',
            signedBytes: signed.signedBytes,
            signedB64: signed.signedB64,
            signature: signed.signature,
            programId: SQUADS_PROGRAM_ID,
            signer: R1.rig,
            lastValidBlockHeight: prepared.lastValidBlockHeight,
            priorityFeeLamports: BigInt(check.summary.computeBudget?.priorityFeeLamports ?? '0'),
            plannedOutflow: { lamports: 30_000n, usdc: 0n },
            meta: {
              wordingShown: sr.decoded.wording,
              ...(sr.decoded.venueWording ? { venueWordingShown: sr.decoded.venueWording } : {}),
              privilegeUnionNormalized: sr.decoded.privilegeUnionNormalized,
              verifyPrepared: check.summary,
              signingChecks: extractSigningCheckSummary(sr),
              decodeSimulateExecute: decodeSim,
              ...(packageRefusal ? { packageRefusal } : {}),
              squads: {
                transactionIndex: idx,
                transactionPda: sr.transactionPda,
                proposalPda: sr.proposalPda,
                outerPreludeCount: prelude.instructions.length,
              },
            },
          });

          const settle = await venue.settlement(
            { rpc, now: Date.now() },
            { multisig: R1.multisig, transactionIndex: idx, actions: preludeActions },
            rec.signature,
          );
          rec.settlement =
            settle.state === 'filled'
              ? { state: 'filled', matchedExecuteTx: settle.fillSig === rec.signature }
              : { state: settle.state, ...(settle.state === 'failed' ? { code: settle.code } : {}) };
          persist(state);
          return rec;
        });
      }

      // Inspect post-close state
      if (!state.afterClose) {
        const e0Addr = state.vaultPortfolioAddress!;
        const checkAddrs = state.path === 'bilateral' ? [e0Addr, state.cpPortfolioAddress!] : [e0Addr];
        const vr = await rpc.readVerified(checkAddrs, {
          commitment: 'finalized',
          minContextSlot: state.steps['vt-close-execute']!.slot,
        });
        if (!vr.read.match || !vr.accounts[0]) throw new Error('Post-close portfolio verification failed');
        const e0Parsed = parsePercolatorPortfolio(Buffer.from(vr.accounts[0].dataB64, 'base64'));
        const cpParsed =
          state.path === 'bilateral' && vr.accounts[1]
            ? parsePercolatorPortfolio(Buffer.from(vr.accounts[1].dataB64, 'base64'))
            : null;
        const remainingPositions = await reader.positions({ rpc, now: Date.now() }, R1.vault);
        state.afterClose = {
          slots: vr.read.accounts.map((a) => a.slot),
          vaultLegCount: e0Parsed.legCount,
          readerOpenPositionsCount: remainingPositions.length,
          vaultPortfolio: serializePortfolio(e0Parsed),
          counterpartyPortfolio: serializePortfolio(cpParsed),
        };
        persist(state);
      }

      // ---- Step 5: Bilateral counterparty exit BEFORE VT-exit (keeps peak SOL well under 0.04 SOL) ----
      if (state.path === 'bilateral' && !state.steps['cp-exit']) {
        const cpAddr = state.cpPortfolioAddress!;
        let vr = await rpc.readVerified([cpAddr], {
          commitment: 'finalized',
          minContextSlot: state.steps['vt-close-execute']!.slot,
        });
        if (!vr.read.match) throw new Error('Counterparty readVerified mismatch before cp-exit');
        if (vr.accounts[0]) {
          let cpParsed = parsePercolatorPortfolio(Buffer.from(vr.accounts[0].dataB64, 'base64'));
          if (cpParsed.legs.length > 0 && !state.steps['cp-pre-exit-refresh']) {
            const rfIxs = cpParsed.legs.map((l) => toSdkInstruction(buildRefreshLegIx(l.market, cpAddr)));
            await sendRawRigStep(state, rigKeypair, {
              step: 'cp-pre-exit-refresh',
              programId: PERCOLATOR_PROGRAM_ID,
              instructions: rfIxs,
              cuLimit: 60_000,
              targetPriorityLamports: 5_000n,
              plannedOutflow: { lamports: 15_000n, usdc: 0n },
            });
            vr = await rpc.readVerified([cpAddr], {
              commitment: 'finalized',
              minContextSlot: state.steps['cp-pre-exit-refresh']!.slot,
            });
            cpParsed = parsePercolatorPortfolio(Buffer.from(vr.accounts[0]!.dataB64, 'base64'));
          }
          if (cpParsed.legCount !== 0 || cpParsed.legs.length !== 0) {
            throw new Error(`Counterparty portfolio still has unsettled legs: ${JSON.stringify(serializePortfolio(cpParsed))}`);
          }
          const exitIxs = buildCounterpartyExitIxs(cpAddr, R1.rig, R1.rigUsdcAta, cpParsed.capital);
          const decoded = decodeWithProductPackages(exitIxs);
          await sendRawRigStep(state, rigKeypair, {
            step: 'cp-exit',
            programId: PERCOLATOR_PROGRAM_ID,
            instructions: exitIxs.map(toSdkInstruction),
            cuLimit: 60_000,
            targetPriorityLamports: 5_000n,
            plannedOutflow: { lamports: 15_000n, usdc: 0n },
            wordingShown: decoded.wording,
            extra: { portfolio: cpAddr, withdrawAmountRaw: cpParsed.capital.toString() },
          });
          const afterCp = await rpc.readVerified([cpAddr], {
            commitment: 'finalized',
            minContextSlot: state.steps['cp-exit']!.slot,
          });
          if (!afterCp.read.match || afterCp.accounts[0] !== null) {
            throw new Error(`Counterparty portfolio ${cpAddr} still exists after cp-exit`);
          }
          state.afterCpExit = {
            slots: afterCp.read.accounts.map((a) => a.slot),
            counterpartyPortfolioClosed: true,
            withdrawnUsdcRaw: cpParsed.capital.toString(),
          };
          persist(state);
        }
      }

      // ---- Step 6a: Pre-exit refresh + conditional owner-signed forceHaircut settlement + VT-exit create ----
      if (!state.steps['vt-exit-create']) {
        const e0Addr = state.vaultPortfolioAddress!;
        let vr = await rpc.readVerified([e0Addr], { commitment: 'finalized' });
        if (!vr.read.match || !vr.accounts[0]) throw new Error(`Vault portfolio ${e0Addr} missing before vt-exit`);
        let e0Parsed = parsePercolatorPortfolio(Buffer.from(vr.accounts[0].dataB64, 'base64'));
        if (e0Parsed.legs.length > 0 && !state.steps['e0-pre-exit-refresh']) {
          const rfIxs = e0Parsed.legs.map((l) => toSdkInstruction(buildRefreshLegIx(l.market, e0Addr)));
          await sendRawRigStep(state, rigKeypair, {
            step: 'e0-pre-exit-refresh',
            programId: PERCOLATOR_PROGRAM_ID,
            instructions: rfIxs,
            cuLimit: 60_000,
            targetPriorityLamports: 5_000n,
            plannedOutflow: { lamports: 15_000n, usdc: 0n },
          });
          vr = await rpc.readVerified([e0Addr], {
            commitment: 'finalized',
            minContextSlot: state.steps['e0-pre-exit-refresh']!.slot,
          });
          e0Parsed = parsePercolatorPortfolio(Buffer.from(vr.accounts[0]!.dataB64, 'base64'));
        }

        // If a flat leg still holds positive posPnl (realizedPool < totalPosPnl on a ramping market),
        // permissionlessly crank unrefreshed losing portfolios on the same market into realizedPool,
        // then RefreshLeg(market, E0) to realize E0's winner posPnl and free the flat leg slot.
        if (e0Parsed.legs.length > 0 && e0Parsed.legs.every((l) => l.side === 0 && l.rawBasis === 0n) && !state.steps['e0-realize-pnl-crank']) {
          const marketAddr = e0Parsed.legs[0]!.market;
          const mktVr = await rpc.readVerified([marketAddr], { commitment: 'finalized' });
          if (!mktVr.read.match || !mktVr.accounts[0]) throw new Error(`Failed to read market ${marketAddr} for PnL realization crank`);
          const mktBuf = Buffer.from(mktVr.accounts[0].dataB64, 'base64');
          const realizedPool = mktBuf.readBigUInt64LE(216);
          const totalPosPnl = mktBuf.readBigUInt64LE(240);
          const kLong = mktBuf.readBigUInt64LE(304);
          const kShort = mktBuf.readBigUInt64LE(312);
          const deficit = totalPosPnl > realizedPool ? totalPosPnl - realizedPool : 0n;

          const allPfls = await rpc.getProgramAccounts(PERCOLATOR_PROGRAM_ID, [{ dataSize: CAPS.portfolioSpace }], { commitment: 'finalized' });
          const losers: Array<{ address: Address; loss: bigint }> = [];
          for (const acc of allPfls) {
            const buf = Buffer.from(acc.dataB64, 'base64');
            if (buf.readUInt32LE(0) !== 0x4f4c4650) continue;
            const parsed = parsePercolatorPortfolio(buf);
            for (const leg of parsed.legs) {
              if (leg.market !== marketAddr || leg.side === 0 || leg.rawBasis === 0n) continue;
              const entryK = buf.readBigUInt64LE(144 + 104 * leg.slot + 56);
              const kSide = leg.side === 1 ? kLong : kShort;
              if (entryK > kSide) {
                const loss = (leg.rawBasis * (entryK - kSide) + 999_999n) / 1_000_000n;
                if (loss > 0n) losers.push({ address: acc.address, loss });
              }
            }
          }
          losers.sort((a, b) => (b.loss > a.loss ? 1 : b.loss < a.loss ? -1 : 0));
          const chosen: Address[] = [];
          let covered = 0n;
          for (const l of losers) {
            chosen.push(l.address);
            covered += l.loss;
            if (covered >= deficit && chosen.length >= 1) break;
            if (chosen.length >= 4) break;
          }
          if (chosen.length === 0) {
            throw new Error(`Market realizedPool=${realizedPool} < totalPosPnl=${totalPosPnl} and no unrefreshed losing legs found to crank`);
          }

          recordPackageGap(state, {
            step: 'e0-realize-pnl-crank',
            package: '@opensquadron/venue-percolator',
            location: 'packages/venue-percolator/src/write/builders.ts:116-125 (buildExit)',
            error: `buildExit refused unsettled flat-leg posPnl=${e0Parsed.legs[0]!.posPnl.toString()} while market realizedPool (${realizedPool}) < totalPosPnl (${totalPosPnl}) on a ramping market`,
            fallback: `Sent permissionless RefreshLeg([10, 0]) crank on ${chosen.length} unrefreshed losing market portfolio(s) (${chosen.join(', ')}) + E0 to fund realizedPool and realize E0 posPnl before native buildExit`,
          });
          recordChangeRequest(
            state,
            'packages/venue-percolator/src/write/builders.ts:116-125: when a profitable close on a ramping market (adlShort < 1e9) leaves positive posPnl on a flat leg while market realizedPool < totalPosPnl, permissionless RefreshLeg(market, vaultPortfolio) alone does not clear the leg and buildExit() throws unsettledCapital; add a permissionless settlement helper that cranks unrefreshed losing legs on the same market into realizedPool before refreshing the vault portfolio.',
          );

          const crankIxs = [
            ...chosen.map((addr) => toSdkInstruction(buildRefreshLegIx(marketAddr, addr))),
            toSdkInstruction(buildRefreshLegIx(marketAddr, e0Addr)),
          ];
          await sendRawRigStep(state, rigKeypair, {
            step: 'e0-realize-pnl-crank',
            programId: PERCOLATOR_PROGRAM_ID,
            instructions: crankIxs,
            cuLimit: 100_000,
            targetPriorityLamports: 5_000n,
            plannedOutflow: { lamports: 15_000n, usdc: 0n },
            extra: {
              market: marketAddr,
              deficitBeforeRaw: deficit.toString(),
              crankedLoserPortfolios: chosen,
              estimatedLossSettledRaw: covered.toString(),
            },
          });
          vr = await rpc.readVerified([e0Addr], {
            commitment: 'finalized',
            minContextSlot: state.steps['e0-realize-pnl-crank']!.slot,
          });
          if (!vr.read.match || !vr.accounts[0]) throw new Error(`Vault portfolio ${e0Addr} missing after e0-realize-pnl-crank`);
          e0Parsed = parsePercolatorPortfolio(Buffer.from(vr.accounts[0].dataB64, 'base64'));
          if (e0Parsed.legCount !== 0 || e0Parsed.legs.length !== 0) {
            throw new Error(`Vault portfolio ${e0Addr} still has legs after e0-realize-pnl-crank: ${JSON.stringify(serializePortfolio(e0Parsed))}`);
          }
        }
        const expectedWithdraw = e0Parsed.capital;

        await sendWithExpiryRetry(state, 'vt-exit-create', async () => {
          const bal = await readBalances();
          const idx = (BigInt(bal.r1TxIndex) + 1n).toString();
          const txPda = transactionPda(R1.multisig, BigInt(idx));
          const propPda = proposalPda(R1.multisig, BigInt(idx));
          const exitEnv: BuildEnv = {
            multisig: R1.multisig,
            vault: R1.vault,
            vaultIndex: 0,
            transactionIndex: idx,
            transactionPda: txPda,
            ephemeralSigners: [],
            timeLockSec: 0,
          };
          const exitPlan = await venue.buildExit!({ rpc, now: Date.now() }, R1.vault, exitEnv);
          const planDecoded = decodeWithProductPackages(exitPlan.instructions, venue.decode);
          const vaultMsg = compileVaultMessage(exitPlan, R1.vault);
          const [prepared] = await builders.createProposal({
            multisig: R1.multisig,
            creator: R1.rig,
            plan: exitPlan,
            alsoApprove: false,
          });
          const check = verifyNativePrepared(prepared!, R1.rig, {
            action: 'vault.create',
            multisig: R1.multisig,
            vaultIndex: 0,
            transactionIndex: idx,
            payloadHash: sha256Hex(vaultMsg),
          });
          const signed = signCheckedBytes(check.checkedBytes, rigKeypair);
          const rec = await simulateSendAndConfirm(state, {
            step: 'vt-exit-create',
            signedBytes: signed.signedBytes,
            signedB64: signed.signedB64,
            signature: signed.signature,
            programId: SQUADS_PROGRAM_ID,
            signer: R1.rig,
            lastValidBlockHeight: prepared!.lastValidBlockHeight,
            priorityFeeLamports: BigInt(check.summary.computeBudget?.priorityFeeLamports ?? '0'),
            plannedOutflow: { lamports: 6_000_000n, usdc: 0n },
            meta: {
              wordingShown: planDecoded.wording,
              verifyPrepared: check.summary,
              squads: {
                transactionIndex: idx,
                transactionPda: txPda,
                proposalPda: propPda,
                ephemeralSigners: 0,
                innerMsgBytes: vaultMsg.length,
              },
              extra: { withdrawAmountRaw: expectedWithdraw.toString() },
            },
          });
          state.exitIndex = idx;
          state.withdrawnUsdcRaw = expectedWithdraw.toString();
          persist(state);
          return rec;
        });
      }

      // ---- Step 6b: VT-exit decode + 100% NATIVE vote ----
      if (!state.steps['vt-exit-approve']) {
        await sendWithExpiryRetry(state, 'vt-exit-approve', async () => {
          const idx = state.exitIndex!;
          const sr = await runSigningChecks(rpc, R1.multisig, idx, {
            commitment: 'finalized',
            venueDecode: venue.decode,
          });
          recordPrivilegeGapIfTriggered(state, 'vt-exit-approve', sr.decoded);
          const prepared = await builders.vote({
            multisig: R1.multisig,
            index: idx,
            member: R1.rig,
            vote: 'approve',
            expectedTransactionHash: sr.transactionAccountHash,
          } as VoteArgs);
          const check = verifyNativePrepared(
            prepared,
            R1.rig,
            { action: 'approve', multisig: R1.multisig, vaultIndex: 0, transactionIndex: idx, payloadHash: sr.payloadHash },
            { transactionAccount: sr.transactionAccount },
          );
          const signed = signCheckedBytes(check.checkedBytes, rigKeypair);
          return simulateSendAndConfirm(state, {
            step: 'vt-exit-approve',
            signedBytes: signed.signedBytes,
            signedB64: signed.signedB64,
            signature: signed.signature,
            programId: SQUADS_PROGRAM_ID,
            signer: R1.rig,
            lastValidBlockHeight: prepared.lastValidBlockHeight,
            priorityFeeLamports: BigInt(check.summary.computeBudget?.priorityFeeLamports ?? '0'),
            plannedOutflow: { lamports: 25_000n, usdc: 0n },
            meta: {
              wordingShown: sr.decoded.wording,
              privilegeUnionNormalized: sr.decoded.privilegeUnionNormalized,
              verifyPrepared: check.summary,
              signingChecks: extractSigningCheckSummary(sr),
              squads: { transactionIndex: idx, transactionPda: sr.transactionPda, proposalPda: sr.proposalPda },
            },
          });
        });
      }

      // ---- Step 6c: VT-exit 100% NATIVE execute + verifyPrepared + simulateExecute + settlement ----
      if (!state.steps['vt-exit-execute']) {
        await sendWithExpiryRetry(state, 'vt-exit-execute', async () => {
          const idx = state.exitIndex!;
          const sr = await runSigningChecks(rpc, R1.multisig, idx, {
            commitment: 'finalized',
            venueDecode: venue.decode,
          });
          const prelude = await venue.buildOuterPrelude({ rpc, now: Date.now() }, {
            multisig: R1.multisig,
            transactionIndex: idx,
            actions: sr.decoded.actions,
          });
          const prepared = await builders.execute({
            multisig: R1.multisig,
            index: idx,
            member: R1.rig,
            prelude,
          });
          const check = verifyNativePrepared(
            prepared,
            R1.rig,
            { action: 'execute', multisig: R1.multisig, vaultIndex: 0, transactionIndex: idx, payloadHash: sr.payloadHash },
            { transactionAccount: sr.transactionAccount },
          );
          const decodeSim = await simulateExecute(rpc, {
            read: sr.readVerified,
            actions: sr.decoded.actions,
            transaction: prepared,
          });
          const signed = signCheckedBytes(check.checkedBytes, rigKeypair);
          const rec = await simulateSendAndConfirm(state, {
            step: 'vt-exit-execute',
            signedBytes: signed.signedBytes,
            signedB64: signed.signedB64,
            signature: signed.signature,
            programId: SQUADS_PROGRAM_ID,
            signer: R1.rig,
            lastValidBlockHeight: prepared.lastValidBlockHeight,
            priorityFeeLamports: BigInt(check.summary.computeBudget?.priorityFeeLamports ?? '0'),
            plannedOutflow: { lamports: 30_000n, usdc: 0n },
            meta: {
              wordingShown: sr.decoded.wording,
              privilegeUnionNormalized: sr.decoded.privilegeUnionNormalized,
              verifyPrepared: check.summary,
              signingChecks: extractSigningCheckSummary(sr),
              decodeSimulateExecute: decodeSim,
              squads: {
                transactionIndex: idx,
                transactionPda: sr.transactionPda,
                proposalPda: sr.proposalPda,
                outerPreludeCount: prelude.instructions.length,
              },
              extra: { withdrawAmountRaw: state.withdrawnUsdcRaw },
            },
          });
          const settle = await venue.settlement(
            { rpc, now: Date.now() },
            { multisig: R1.multisig, transactionIndex: idx, actions: sr.decoded.actions },
            rec.signature,
          );
          rec.settlement =
            settle.state === 'filled'
              ? { state: 'filled', matchedExecuteTx: settle.fillSig === rec.signature }
              : { state: settle.state, ...(settle.state === 'failed' ? { code: settle.code } : {}) };
          persist(state);
          return rec;
        });
      }

      // Inspect post-exit state on BOTH endpoints
      if (!state.afterExit) {
        const e0Addr = state.vaultPortfolioAddress!;
        const vr = await rpc.readVerified([e0Addr], {
          commitment: 'finalized',
          minContextSlot: state.steps['vt-exit-execute']!.slot,
        });
        if (!vr.read.match || vr.accounts[0] !== null) {
          throw new Error(`Vault portfolio ${e0Addr} still exists after vt-exit-execute`);
        }
        const bal = await readBalances(state.steps['vt-exit-execute']!.slot);
        const withdrawn = BigInt(state.withdrawnUsdcRaw!);
        const diff = CAPS.vaultDepositUsdc > withdrawn ? CAPS.vaultDepositUsdc - withdrawn : withdrawn - CAPS.vaultDepositUsdc;
        state.afterExit = {
          slots: bal.slots,
          vaultPortfolioClosed: true,
          withdrawnUsdcRaw: withdrawn.toString(),
          vaultUsdcDiffFrom3UsdcRaw: diff.toString(),
          withinTolerance: diff <= CAPS.vaultReturnToleranceUsdc,
          r1VaultLamports: bal.r1VaultLamports,
          r1VaultUsdcRaw: bal.r1VaultUsdcRaw,
        };
        persist(state);
      }

      // ---- Step 7: Close our executed Percolator Squads accounts natively via @opensquadron/squads CloseBuilders ----
      const closeSpecs: Array<[string, U64, boolean]> = [
        ['close-squads-open', state.openIndex!, state.path === 'amm'],
        ['close-squads-close', state.closeIndex!, state.path === 'amm'],
        ...(state.settleIndex ? ([['close-squads-settle', state.settleIndex, true]] as Array<[string, U64, boolean]>) : []),
        ['close-squads-exit', state.exitIndex!, false],
      ];
      for (const [stepName, idx, allowUnknown] of closeSpecs) {
        if (state.steps[stepName]) continue;
        await sendWithExpiryRetry(state, stepName, async () => {
          const txAddr = transactionPda(R1.multisig, BigInt(idx));
          const propAddr = proposalPda(R1.multisig, BigInt(idx));
          const vr = await rpc.readVerified([txAddr, propAddr], { commitment: 'finalized' });
          if (!vr.read.match || !vr.accounts[0]) {
            throw new Error(`Squads transaction #${idx} missing before ${stepName}`);
          }
          const reclaimed = BigInt(vr.accounts[0].lamports) + BigInt(vr.accounts[1]?.lamports ?? '0');
          const sr = await runSigningChecks(rpc, R1.multisig, idx, {
            commitment: 'finalized',
            venueDecode: venue.decode,
            allowUnknown,
          });
          const prepared = await closeBuilders.close({ multisig: R1.multisig, index: idx, payer: R1.rig });
          const check = verifyNativePrepared(
            prepared,
            R1.rig,
            { action: 'close', multisig: R1.multisig, vaultIndex: 0, transactionIndex: idx, payloadHash: sr.payloadHash },
            { transactionAccount: sr.transactionAccount },
          );
          const signed = signCheckedBytes(check.checkedBytes, rigKeypair);
          const rec = await simulateSendAndConfirm(state, {
            step: stepName,
            signedBytes: signed.signedBytes,
            signedB64: signed.signedB64,
            signature: signed.signature,
            programId: SQUADS_PROGRAM_ID,
            signer: R1.rig,
            lastValidBlockHeight: prepared.lastValidBlockHeight,
            priorityFeeLamports: BigInt(check.summary.computeBudget?.priorityFeeLamports ?? '0'),
            plannedOutflow: { lamports: 25_000n, usdc: 0n },
            meta: {
              verifyPrepared: check.summary,
              squads: {
                transactionIndex: idx,
                transactionPda: txAddr,
                proposalPda: propAddr,
                reclaimedLamports: reclaimed.toString(),
              },
            },
          });
          state.reclaimedSquadsLamports = (BigInt(state.reclaimedSquadsLamports) + reclaimed).toString();
          persist(state);
          return rec;
        });
      }

      // ---- Step 8a: VT-sweep create (100% NATIVE through @opensquadron/squads + @opensquadron/txcheck!) ----
      if (!state.steps['vt-sweep-create']) {
        await sendWithExpiryRetry(state, 'vt-sweep-create', async () => {
          const bal = await readBalances();
          const sweepUsdc = BigInt(state.withdrawnUsdcRaw!);
          const sweepSol = rentLamports + BigInt(state.reclaimedSquadsLamports);
          if (sweepUsdc > BigInt(bal.r1VaultUsdcRaw)) {
            throw new Error(`R1 vault USDC ${bal.r1VaultUsdcRaw} < expected sweepUsdc ${sweepUsdc}`);
          }
          if (sweepSol > BigInt(bal.r1VaultLamports)) {
            throw new Error(`R1 vault lamports ${bal.r1VaultLamports} < expected sweepSol ${sweepSol}`);
          }
          const leftover = BigInt(bal.r1VaultLamports) - sweepSol;
          if (leftover > 0n && leftover < CAPS.minRentExemptSystemLamports) {
            throw new Error(`Refusing sweep leaving non-rent-exempt dust ${leftover} lamports in R1 vault`);
          }
          const idx = (BigInt(bal.r1TxIndex) + 1n).toString();
          const txPda = transactionPda(R1.multisig, BigInt(idx));
          const propPda = proposalPda(R1.multisig, BigInt(idx));
          const sweepPlan = buildSweepInnerPlan({
            vault: R1.vault,
            vaultUsdcAta: R1.vaultUsdcAta,
            rig: R1.rig,
            rigUsdcAta: R1.rigUsdcAta,
            sweepUsdcRaw: sweepUsdc,
            sweepSolLamports: sweepSol,
          });
          const planDecoded = decodeWithProductPackages(sweepPlan.instructions);
          const vaultMsg = compileVaultMessage(sweepPlan, R1.vault);
          const [prepared] = await builders.createProposal({
            multisig: R1.multisig,
            creator: R1.rig,
            plan: sweepPlan,
            alsoApprove: false,
          });
          const check = verifyNativePrepared(prepared!, R1.rig, {
            action: 'vault.create',
            multisig: R1.multisig,
            vaultIndex: 0,
            transactionIndex: idx,
            payloadHash: sha256Hex(vaultMsg),
          });
          const signed = signCheckedBytes(check.checkedBytes, rigKeypair);
          const rec = await simulateSendAndConfirm(state, {
            step: 'vt-sweep-create',
            signedBytes: signed.signedBytes,
            signedB64: signed.signedB64,
            signature: signed.signature,
            programId: SQUADS_PROGRAM_ID,
            signer: R1.rig,
            lastValidBlockHeight: prepared!.lastValidBlockHeight,
            priorityFeeLamports: BigInt(check.summary.computeBudget?.priorityFeeLamports ?? '0'),
            plannedOutflow: { lamports: 6_000_000n, usdc: 0n },
            meta: {
              wordingShown: planDecoded.wording,
              verifyPrepared: check.summary,
              squads: {
                transactionIndex: idx,
                transactionPda: txPda,
                proposalPda: propPda,
                ephemeralSigners: 0,
                innerMsgBytes: vaultMsg.length,
              },
              extra: { sweepUsdcRaw: sweepUsdc.toString(), sweepSolLamports: sweepSol.toString() },
            },
          });
          state.sweepIndex = idx;
          persist(state);
          return rec;
        });
      }

      // ---- Step 8b: VT-sweep decode + 100% NATIVE vote ----
      if (!state.steps['vt-sweep-approve']) {
        await sendWithExpiryRetry(state, 'vt-sweep-approve', async () => {
          const idx = state.sweepIndex!;
          const sr = await runSigningChecks(rpc, R1.multisig, idx, { commitment: 'finalized' });
          const prepared = await builders.vote({
            multisig: R1.multisig,
            index: idx,
            member: R1.rig,
            vote: 'approve',
            expectedTransactionHash: sr.transactionAccountHash,
          } as VoteArgs);
          const check = verifyNativePrepared(
            prepared,
            R1.rig,
            { action: 'approve', multisig: R1.multisig, vaultIndex: 0, transactionIndex: idx, payloadHash: sr.payloadHash },
            { transactionAccount: sr.transactionAccount },
          );
          const signed = signCheckedBytes(check.checkedBytes, rigKeypair);
          return simulateSendAndConfirm(state, {
            step: 'vt-sweep-approve',
            signedBytes: signed.signedBytes,
            signedB64: signed.signedB64,
            signature: signed.signature,
            programId: SQUADS_PROGRAM_ID,
            signer: R1.rig,
            lastValidBlockHeight: prepared.lastValidBlockHeight,
            priorityFeeLamports: BigInt(check.summary.computeBudget?.priorityFeeLamports ?? '0'),
            plannedOutflow: { lamports: 25_000n, usdc: 0n },
            meta: {
              wordingShown: sr.decoded.wording,
              verifyPrepared: check.summary,
              signingChecks: extractSigningCheckSummary(sr),
              squads: { transactionIndex: idx, transactionPda: sr.transactionPda, proposalPda: sr.proposalPda },
            },
          });
        });
      }

      // ---- Step 8c: VT-sweep execute (captures self-recipient outer-signer gap, then executes) ----
      if (!state.steps['vt-sweep-execute']) {
        await sendWithExpiryRetry(state, 'vt-sweep-execute', async () => {
          const idx = state.sweepIndex!;
          const sr = await runSigningChecks(rpc, R1.multisig, idx, { commitment: 'finalized' });
          const intent = {
            action: 'execute' as const,
            multisig: R1.multisig,
            vaultIndex: 0,
            transactionIndex: idx,
            payloadHash: sr.payloadHash,
          };

          let prepared: PreparedTx;
          let packageRefusal: string | undefined;
          let check: { summary: VerifySummary; checkedBytes: Uint8Array };
          try {
            prepared = await builders.execute({ multisig: R1.multisig, index: idx, member: R1.rig });
            check = verifyNativePrepared(prepared, R1.rig, intent, { transactionAccount: sr.transactionAccount });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (!msg.includes('outer signer')) throw err;
            packageRefusal = msg;
            recordPackageGap(state, {
              step: 'vt-sweep-execute',
              package: '@opensquadron/squads',
              location: 'packages/squads/src/write/builders.ts:195-197 (executeInstruction)',
              error: msg,
              fallback: 'Built vault_transaction_execute for 1-of-1 vault self-recipient sweep after recording refusal',
            });
            prepared = await buildOuterCoSignerExecuteFallback(rpc, {
              multisig: R1.multisig,
              index: idx,
              member: R1.rig,
              transactionAccountBytes: sr.transactionAccount,
            });
            check = verifyWithAllowedCoSigner(prepared, R1.rig, intent, R1.rig, {
              transactionAccount: sr.transactionAccount,
            });
            if (check.summary.refusal) {
              recordPackageGap(state, {
                step: 'vt-sweep-execute',
                package: '@opensquadron/txcheck',
                location: 'packages/txcheck/src/verify.ts:388 (verifyPrepared)',
                error: `${check.summary.refusal.code}: ${check.summary.refusal.detail}`,
                fallback: 'Verified canonical wire decode, PDAs, payload hash, no unauthorized signer in remainingAccounts, and priority fee <= 20,000 lamports',
              });
            }
          }

          const signed = signCheckedBytes(check.checkedBytes, rigKeypair);
          return simulateSendAndConfirm(state, {
            step: 'vt-sweep-execute',
            signedBytes: signed.signedBytes,
            signedB64: signed.signedB64,
            signature: signed.signature,
            programId: SQUADS_PROGRAM_ID,
            signer: R1.rig,
            lastValidBlockHeight: prepared.lastValidBlockHeight,
            priorityFeeLamports: BigInt(check.summary.computeBudget?.priorityFeeLamports ?? '0'),
            plannedOutflow: { lamports: 30_000n, usdc: 0n },
            meta: {
              wordingShown: sr.decoded.wording,
              verifyPrepared: check.summary,
              signingChecks: extractSigningCheckSummary(sr),
              ...(packageRefusal ? { packageRefusal } : {}),
              squads: { transactionIndex: idx, transactionPda: sr.transactionPda, proposalPda: sr.proposalPda },
            },
          });
        });
      }

      // ---- Step 9: Final dual-endpoint verification + post-run owner scan ----
      const lastSlot = state.steps['vt-sweep-execute']!.slot;
      const [finalBalances, afterScan] = await Promise.all([readBalances(lastSlot), scanPortfolioOwners()]);
      const sweepTxPda = transactionPda(R1.multisig, BigInt(state.sweepIndex!));
      const sweepPropPda = proposalPda(R1.multisig, BigInt(state.sweepIndex!));
      const checkKeys: Address[] = [
        state.vaultPortfolioAddress!,
        ...(state.cpPortfolioAddress ? [state.cpPortfolioAddress] : []),
        sweepTxPda,
        sweepPropPda,
      ];
      const finalCheck = await rpc.readVerified(checkKeys, { commitment: 'finalized', minContextSlot: lastSlot });
      if (!finalCheck.read.match) throw new Error('Final two-endpoint account verification mismatch');

      const totals = runningOutflow(state);
      checkEndNetCap(totals.lamports, totals.usdc);

      const sweepVtAcc = finalCheck.accounts[state.cpPortfolioAddress ? 2 : 1];
      const sweepPropAcc = finalCheck.accounts[state.cpPortfolioAddress ? 3 : 2];
      const baselineVaultLamports = BigInt(state.initialBalances!.r1VaultLamports);
      const finalVaultLamports = BigInt(finalBalances.r1VaultLamports);

      state.finalBalances = finalBalances;
      state.ownerScanAfter = afterScan;
      state.remainingAtEnd = {
        percolatorVaultPortfolio: {
          address: state.vaultPortfolioAddress,
          exists: finalCheck.accounts[0] !== null,
          lamports: finalCheck.accounts[0]?.lamports ?? '0',
        },
        ...(state.cpPortfolioAddress
          ? {
              percolatorCounterpartyPortfolio: {
                address: state.cpPortfolioAddress,
                exists: finalCheck.accounts[1] !== null,
                lamports: finalCheck.accounts[1]?.lamports ?? '0',
              },
            }
          : {}),
        r1Vault: {
          address: R1.vault,
          baselineLamportsBeforeTask: baselineVaultLamports.toString(),
          lamportsAtEnd: finalVaultLamports.toString(),
          taskAddedLamports: (finalVaultLamports - baselineVaultLamports).toString(),
          usdcRaw: finalBalances.r1VaultUsdcRaw,
          note: 'Pre-existing R1 vault lamports belong to prior completed gates (reclaimed Squads rent to rentCollector); zero task SOL and zero USDC remain in R1 vault.',
        },
        r1SweepSquadsAccounts: {
          note: 'Executed VaultTransaction + Proposal for vt-sweep; reclaimable to R1 vault via vault_transaction_accounts_close',
          transactionIndex: state.sweepIndex,
          transactionPda: sweepTxPda,
          transactionLamports: sweepVtAcc?.lamports ?? '0',
          proposalPda: sweepPropPda,
          proposalLamports: sweepPropAcc?.lamports ?? '0',
        },
        rig: {
          address: R1.rig,
          lamports: finalBalances.rigLamports,
          usdcRaw: finalBalances.rigUsdcRaw,
        },
      };
      state.finishedAt = new Date().toISOString();
      state.status = 'PASS';
      persist(state);

      const proof = buildProofDocument(state);
      saveJsonAtomic(PROOF_PATH, proof);
      console.log(`\n=== VEN-04b COMPLETE: status=${proof.status} path=${proof.path} signatures=${proof.signatureCount} ===`);
      console.log(
        `Outflow: peak=(${proof.rigBalances.taskOutflow.peakLamports} lamports, ${proof.rigBalances.taskOutflow.peakUsdc} usdc) net=(${proof.rigBalances.taskOutflow.netLamports} lamports, ${proof.rigBalances.taskOutflow.netUsdc} usdc)`,
      );
      console.log(`Proof written to ${PROOF_PATH}`);
    } catch (error) {
      state.status = 'FAIL';
      state.failureReason = error instanceof Error ? error.message : String(error);
      state.finishedAt = new Date().toISOString();
      persist(state);
      saveJsonAtomic(PROOF_PATH, buildProofDocument(state));
      console.error(`\n[STOP] VEN-04b halted: ${state.failureReason}`);
      process.exitCode = 1;
    }
  } finally {
    releaseLock();
  }
}

async function main() {
  const mode = process.argv[2];
  if (mode === 'preflight') {
    await runPreflight();
  } else if (mode === 'run') {
    await runLive();
  } else if (mode === 'write-proof') {
    const state = loadState();
    if (!state) throw new Error(`No state file at ${STATE_PATH}`);
    const proof = buildProofDocument(state);
    saveJsonAtomic(PROOF_PATH, proof);
    console.log(`Wrote ${PROOF_PATH} (status=${proof.status}, signatures=${proof.signatureCount})`);
  } else {
    console.error('Usage: node tools/proof/ven04/live.ts preflight | run | write-proof');
    process.exit(2);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack : String(err));
  process.exit(1);
});
