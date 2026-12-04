/**
 * Resumable mainnet proof runner for VEN-07b.
 *
 * Proves the complete Phoenix Perps lifecycle on the R1 Squads v4 multisig:
 *   fund 5 USDC -> deposit 5 USDC -> open (market sell 0.01 SOL) ->
 *   close (reduce-only buy 0.01 SOL) -> withdraw all collateral ->
 *   sweep USDC, close Phoenix token account, and reclaim Squads rent to the rig key.
 *
 * Exercises OpenSquadron's own product packages:
 *   @opensquadron/venue-phoenix, @opensquadron/squads, @opensquadron/solana,
 *   @opensquadron/txcheck, @opensquadron/decode, @opensquadron/risk, @opensquadron/contracts.
 *
 * Uses ONLY public keyless Solana RPC endpoints (api.mainnet-beta.solana.com and
 * solana-rpc.publicnode.com). No keyed/metered RPC or API key is used.
 *
 * Usage:
 *   node tools/proof/ven07/live.ts preflight
 *   node tools/proof/ven07/live.ts run
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import {
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';
import type { TransactionInstruction } from '@solana/web3.js';
import {
  NATIVE_MINT,
  createAssociatedTokenAccountIdempotentInstruction,
  createCloseAccountInstruction,
  createSyncNativeInstruction,
  createTransferCheckedInstruction,
} from '@solana/spl-token';
import type {
  Address,
  BuildEnv,
  Ctx,
  InnerPlan,
  PerpPosition,
  PerpQuote,
  Settlement,
  VenueStatus,
  VoteArgs,
} from '@opensquadron/contracts';
import { SolanaRpc } from '@opensquadron/solana';
import {
  createSquadsCloseBuilders,
  createSquadsWriteBuilders,
  decodeSquadsAccount,
  squadronSnapshot,
} from '@opensquadron/squads';
import { proposalPda, transactionPda } from '@opensquadron/txcheck';
import {
  buildDeposit,
  buildOuterPrelude,
  createPhoenixVenue,
  decodeTrader,
} from '@opensquadron/venue-phoenix';
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  CAPS,
  PHOENIX_CANONICAL_MINT,
  PHOENIX_USDC_MINT,
  PUBLIC_ENDPOINTS,
  R1,
  SQUADS_PROGRAM_ID,
  TOKEN_PROGRAM,
  annotateTx,
  assertR1Squadron,
  buildSweepPlan,
  checkFinalCap,
  checkPeakCap,
  compileVaultMessage,
  computeOneLotNotionalUsd,
  decodePlanActions,
  runSigningChecks,
  sha256Buffer,
  signCheckedBytes,
  splTokenAmount,
  splTokenDelegate,
  verifyMemberAction,
  verifyVaultCreate,
  withExchangeVerifyRetry,
} from './core.ts';
import type {
  AnnotatedSignature,
  BalanceSnapshot,
  SigningCheckResult,
  SigningRpc,
  VerifySummary,
  WordingLineSet,
} from './core.ts';

const ROOT = 'tools/proof/ven07';
const STATE_PATH = `${ROOT}/state.json`;
const CONFIRMED_LOG = `${ROOT}/confirmed.jsonl`;
const RECEIPTS_DIR = `${ROOT}/receipts`;
const LOCK_DIR = `${ROOT}/.run-lock`;
const PROOF_PATH = 'proof/ven07.json';

const RIG_KEY_FILE = '/home/claude/.secrets/opensquadron/project-wallet.json';
const PRIORITY_FEE_FLOOR = 10_000n; // micro-lamports/CU
const PRIORITY_FEE_CEILING = 25_000n; // 400k CU * 25,000 / 1e6 = 10,000 lamports <= 20,000 cap
const HELPER_CU_LIMIT = 60_000; // 60k CU * 10,000 / 1e6 = 600 lamports priority fee

interface EvidenceRef {
  path: string;
  sha256: string;
}

interface TraderStateView {
  address: Address;
  authority: Address;
  positionAuthority: Address;
  collateralQuoteLots: string;
  lockedDepositQuoteLots: string;
  capabilityFlags: number;
  solBaseLots: string;
  solVirtualQuoteLots: string;
  positionsCount: number;
  slot: number;
}

interface AnnotatedSettlement {
  state: Settlement['state'];
  fillSig?: string;
  code?: string;
  retryable?: boolean;
  programId?: Address;
  signer?: Address;
  expectedError?: null;
}

interface StepRecord extends AnnotatedSignature {
  step: string;
  slot: number;
  blockTime: number | null;
  feeLamports: string;
  unitsConsumed: number | null;
  cpiDepth: number;
  accountCount: number;
  transactionBytes: number;
  balancesBefore: BalanceSnapshot;
  balancesAfter: BalanceSnapshot;
  rigDebit: {
    lamports: string;
    usdcRaw: string;
  };
  wordingShown?: WordingLineSet[];
  decoderUsed?: 'phoenix-sequence' | 'core-registry';
  compiledFlagNormalizationApplied?: boolean;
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
  simulation: EvidenceRef;
  transaction: EvidenceRef;
}

interface ProposalState {
  name: 'deposit' | 'open' | 'close' | 'withdraw' | 'sweep';
  index: string;
  proposalPda: Address;
  transactionPda: Address;
  innerMessageBytes: number;
  plan: InnerPlan;
  planWording: WordingLineSet[];
  exchangeVerifyRetries: number;
  quote?: PerpQuote;
  sourcePosition?: PerpPosition;
  settlement?: AnnotatedSettlement;
  executeLogs?: { invokes: string[]; consumed: string[] };
}

interface PendingTx {
  label: string;
  signature: string;
  programId: Address;
  signer: Address;
  lastValidBlockHeight: number;
  bytesLength: number;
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
    | 'unitsConsumed'
    | 'cpiDepth'
    | 'accountCount'
    | 'transactionBytes'
    | 'balancesBefore'
    | 'balancesAfter'
    | 'rigDebit'
    | 'simulation'
    | 'transaction'
  >;
}

interface ApiProbeResult {
  checkedAt: string;
  endpoints: Array<{
    url: string;
    status: number | null;
    ok: boolean;
    bytes: number;
    error?: string;
  }>;
  allOk: boolean;
}

interface RunState {
  format: 'opensquadron-ven07-v1';
  task: 'VEN-07b';
  network: 'mainnet-beta';
  status: 'INCOMPLETE' | 'IN_PROGRESS' | 'PASS' | 'FAIL';
  endpoints: [string, string];
  multisig: Address;
  vault: Address;
  traderAccount: Address;
  rig: Address;
  caps: {
    peakRigSolLamports: string;
    peakRigUsdcRaw: string;
    finalRigSolLamports: string;
    finalRigUsdcRaw: string;
    maxPriorityFeeLamports: string;
  };
  spent: {
    lamports: string;
    usdcRaw: string;
  };
  peak: {
    lamports: string;
    usdcRaw: string;
  };
  apiProbe?: ApiProbeResult;
  preflight?: Record<string, unknown>;
  initialBalances?: BalanceSnapshot;
  finalBalances?: BalanceSnapshot;
  pending?: PendingTx;
  steps: Record<string, StepRecord>;
  proposals: Partial<Record<'deposit' | 'open' | 'close' | 'withdraw' | 'sweep', ProposalState>>;
  observations: {
    traderStart?: TraderStateView;
    traderAfterDeposit?: TraderStateView;
    traderAfterOpen?: TraderStateView;
    openPositions?: PerpPosition[];
    traderAfterClose?: TraderStateView;
    positionsAfterClose?: PerpPosition[];
    traderAfterWithdraw?: TraderStateView;
    traderEnd?: TraderStateView;
    finalPositions?: PerpPosition[];
    openSquadsProposalAccounts?: number;
    exchangeVerifyRetryCount: number;
    changeRequests: string[];
  };
  failure?: { message: string; at: string };
  startedAt: string;
  finishedAt?: string;
}

const rpc = new SolanaRpc([...PUBLIC_ENDPOINTS], {
  commitment: 'finalized',
  timeoutMs: 25_000,
  retries: 6,
  retryDelayMs: 1_000,
  batchSize: 1,
  priorityFee: {
    floorMicroLamports: PRIORITY_FEE_FLOOR,
    ceilingMicroLamports: PRIORITY_FEE_CEILING,
  },
});

const venue = createPhoenixVenue();

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function saveJson(path: string, value: unknown): string {
  mkdirSync(dirname(path), { recursive: true });
  const text = JSON.stringify(value, null, 2) + '\n';
  writeFileSync(`${path}.new`, text, 'utf8');
  renameSync(`${path}.new`, path);
  return sha256Buffer(text);
}

function saveReceipt(name: string, value: unknown): EvidenceRef {
  const path = `${RECEIPTS_DIR}/${name}.json`;
  return { path, sha256: saveJson(path, value) };
}

function loadRigKeypair(): Keypair {
  const secret = JSON.parse(readFileSync(RIG_KEY_FILE, 'utf8')) as number[];
  const kp = Keypair.fromSecretKey(Uint8Array.from(secret));
  if (kp.publicKey.toBase58() !== R1.rig) {
    throw new Error('Rig key file public address mismatch');
  }
  return kp;
}

function recordChangeRequest(cr: string): void {
  if (!state.observations.changeRequests.includes(cr)) {
    state.observations.changeRequests.push(cr);
  }
}

let rpcReqId = 0;

/** Read-only JSON-RPC helper for methods outside @opensquadron/contracts Rpc (getTransaction, getBlockHeight, per-endpoint getSignatureStatuses). */
async function readOnlyRpc(endpoint: string, method: string, params: unknown[]): Promise<unknown> {
  if (!['getSignatureStatuses', 'getTransaction', 'getBlockHeight'].includes(method)) {
    throw new Error(`readOnlyRpc refuses method ${method}`);
  }
  let lastError: unknown;
  for (let attempt = 0; attempt < 7; attempt++) {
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
      if (attempt < 6) await pause(Math.min(30_000, 1_000 * 2 ** attempt));
    }
  }
  throw new Error(
    `readOnlyRpc failed on ${method} (${endpoint}): ${lastError instanceof Error ? lastError.message : String(lastError)}`,
  );
}

interface RawTxResponse {
  slot: number;
  blockTime: number | null;
  meta: {
    err: unknown;
    fee: number;
    preBalances: number[];
    postBalances: number[];
    preTokenBalances?: Array<{
      accountIndex: number;
      mint: string;
      owner?: string;
      uiTokenAmount: { amount: string };
    }>;
    postTokenBalances?: Array<{
      accountIndex: number;
      mint: string;
      owner?: string;
      uiTokenAmount: { amount: string };
    }>;
    computeUnitsConsumed?: number;
    logMessages?: string[] | null;
    loadedAddresses?: { writable?: string[]; readonly?: string[] };
    innerInstructions?: Array<{
      index: number;
      instructions: Array<{
        programIdIndex: number;
        accounts: number[];
        data: string;
        stackHeight?: number;
      }>;
    }>;
  };
  transaction: {
    signatures: string[];
    message: {
      header: { numRequiredSignatures: number };
      accountKeys: string[];
      instructions: Array<{ programIdIndex: number; accounts: number[]; data: string }>;
    };
  };
}

function allTxKeys(tx: RawTxResponse): string[] {
  return [
    ...tx.transaction.message.accountKeys,
    ...(tx.meta.loadedAddresses?.writable ?? []),
    ...(tx.meta.loadedAddresses?.readonly ?? []),
  ];
}

function maxCpiDepth(tx: RawTxResponse): number {
  let depth = 1;
  for (const g of tx.meta.innerInstructions ?? []) {
    for (const ix of g.instructions) {
      depth = Math.max(depth, ix.stackHeight ?? 1);
    }
  }
  return depth;
}

function computeRigDebit(tx: RawTxResponse): { lamports: bigint; usdcRaw: bigint } {
  const keys = allTxKeys(tx);
  const rigIdx = keys.indexOf(R1.rig);
  const lamports =
    rigIdx >= 0
      ? BigInt(tx.meta.preBalances[rigIdx]!) - BigInt(tx.meta.postBalances[rigIdx]!)
      : 0n;
  const sumUsdc = (rows: RawTxResponse['meta']['preTokenBalances']) =>
    (rows ?? [])
      .filter((r) => r.owner === R1.rig && r.mint === PHOENIX_USDC_MINT)
      .reduce((acc, r) => acc + BigInt(r.uiTokenAmount.amount), 0n);
  const usdcRaw = sumUsdc(tx.meta.preTokenBalances) - sumUsdc(tx.meta.postTokenBalances);
  return { lamports, usdcRaw };
}

function extractExecuteLogs(tx: RawTxResponse): { invokes: string[]; consumed: string[] } {
  const logs = tx.meta.logMessages ?? [];
  return {
    invokes: logs
      .filter((l) => / invoke \[\d+\]$/.test(l))
      .map((l) => l.replace(/^Program /, '')),
    consumed: logs
      .filter((l) => / consumed \d+ of \d+ compute units$/.test(l))
      .map((l) => l.replace(/^Program /, '')),
  };
}

/** Fetches a finalized transaction from BOTH public endpoints and verifies equality. */
async function fetchFinalizedTxBoth(signature: string): Promise<RawTxResponse | null> {
  const [a, b] = (await Promise.all(
    PUBLIC_ENDPOINTS.map((ep) =>
      readOnlyRpc(ep, 'getTransaction', [
        signature,
        { commitment: 'finalized', encoding: 'json', maxSupportedTransactionVersion: 0 },
      ]),
    ),
  )) as [RawTxResponse | null, RawTxResponse | null];
  if (!a || !b) return null;
  if (
    a.slot !== b.slot ||
    JSON.stringify(a.meta.err) !== JSON.stringify(b.meta.err) ||
    a.meta.fee !== b.meta.fee ||
    JSON.stringify(a.meta.preBalances) !== JSON.stringify(b.meta.preBalances) ||
    JSON.stringify(a.meta.postBalances) !== JSON.stringify(b.meta.postBalances)
  ) {
    throw new Error(`Two-endpoint getTransaction disagreement for ${signature}`);
  }
  return a;
}

/** Confirms a signature to finalized on BOTH public endpoints so subsequent verified reads agree immediately. */
async function confirmFinalizedBoth(
  signature: string,
  lastValidBlockHeight: number,
): Promise<RawTxResponse> {
  const deadline = Date.now() + 240_000;
  let everSeen = false;
  while (Date.now() < deadline) {
    const [s1, s2] = (await Promise.all(
      PUBLIC_ENDPOINTS.map((ep) =>
        readOnlyRpc(ep, 'getSignatureStatuses', [[signature], { searchTransactionHistory: true }]),
      ),
    )) as [
      { value: Array<{ confirmationStatus: string | null; err: unknown; slot: number } | null> },
      { value: Array<{ confirmationStatus: string | null; err: unknown; slot: number } | null> },
    ];
    const st1 = s1.value[0];
    const st2 = s2.value[0];
    if (st1 || st2) everSeen = true;
    if (st1?.err || st2?.err) {
      throw new Error(
        `Transaction ${signature} failed on chain: ${JSON.stringify(st1?.err ?? st2?.err)}`,
      );
    }
    if (st1?.confirmationStatus === 'finalized' && st2?.confirmationStatus === 'finalized') {
      const tx = await fetchFinalizedTxBoth(signature);
      if (tx) return tx;
    }
    if (!everSeen) {
      const bh = (await readOnlyRpc(PUBLIC_ENDPOINTS[0], 'getBlockHeight', [
        { commitment: 'finalized' },
      ])) as number;
      if (bh > lastValidBlockHeight + 5) {
        const recheck = (await readOnlyRpc(PUBLIC_ENDPOINTS[0], 'getSignatureStatuses', [
          [signature],
          { searchTransactionHistory: true },
        ])) as { value: Array<{ confirmationStatus: string | null; err: unknown } | null> };
        if (!recheck.value[0]) {
          throw new Error(`TX_EXPIRED:${signature}`);
        }
      }
    }
    await pause(3_500);
  }
  throw new Error(`Confirmation timeout waiting for finalized on both endpoints: ${signature}`);
}

/** Verifies Phoenix public API reachability before touching funds. Stops if refused from this region. */
async function probePhoenixApi(): Promise<ApiProbeResult> {
  const urls = [
    'https://perp-api.phoenix.trade/v1/view/exchange/markets',
    'https://perp-api.phoenix.trade/v1/markets/stats/latest',
    'https://perp-api.phoenix.trade/v1/view/exchange/keys',
  ];
  const endpoints: ApiProbeResult['endpoints'] = [];
  for (const url of urls) {
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(15_000),
        redirect: 'error',
        headers: { accept: 'application/json' },
      });
      const text = await res.text();
      endpoints.push({ url, status: res.status, ok: res.ok, bytes: text.length });
    } catch (err) {
      endpoints.push({
        url,
        status: null,
        ok: false,
        bytes: 0,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  const result: ApiProbeResult = {
    checkedAt: new Date().toISOString(),
    endpoints,
    allOk: endpoints.every((e) => e.ok),
  };
  return result;
}

async function readBalances(): Promise<BalanceSnapshot> {
  const keys: Address[] = [
    R1.rig,
    R1.rigUsdcAta,
    R1.rigWsolAta,
    R1.vault,
    R1.vaultUsdcAta,
    R1.vaultPhoenixAta,
  ];
  for (let attempt = 1; attempt <= 6; attempt++) {
    const vr = await rpc.readVerified(keys, { commitment: 'finalized' });
    if (vr.read.match) {
      const [rigAcc, rigUsdcAcc, rigWsolAcc, vaultAcc, vaultUsdcAcc, vaultPhxAcc] = vr.accounts;
      return {
        rigLamports: rigAcc?.lamports ?? '0',
        rigUsdcRaw: splTokenAmount(rigUsdcAcc ?? null),
        rigWsolLamports: rigWsolAcc ? rigWsolAcc.lamports : null,
        vaultLamports: vaultAcc?.lamports ?? '0',
        vaultUsdcRaw: splTokenAmount(vaultUsdcAcc ?? null),
        vaultPhoenixRaw: vaultPhxAcc ? splTokenAmount(vaultPhxAcc) : null,
        vaultPhoenixLamports: vaultPhxAcc ? vaultPhxAcc.lamports : null,
        vaultPhoenixDelegate: splTokenDelegate(vaultPhxAcc ?? null),
        slots: vr.read.accounts.map((a) => a.slot),
      };
    }
    if (attempt < 6) await pause(2_000);
  }
  throw new Error('Two-endpoint balance readVerified mismatch after retries');
}

async function readTraderState(): Promise<TraderStateView> {
  for (let attempt = 1; attempt <= 6; attempt++) {
    const vr = await rpc.readVerified([R1.traderPda], { commitment: 'finalized' });
    if (vr.read.match && vr.accounts[0]) {
      const t = decodeTrader(vr.accounts[0]);
      const solPos = t.positions.find((p) => p.assetId === 0);
      return {
        address: t.key,
        authority: t.authority,
        positionAuthority: t.positionAuthority,
        collateralQuoteLots: t.quoteLotCollateral.toString(),
        lockedDepositQuoteLots: t.lockedDepositQuoteLots.toString(),
        capabilityFlags: t.capabilityFlags,
        solBaseLots: solPos ? solPos.baseLotPosition.toString() : '0',
        solVirtualQuoteLots: solPos ? solPos.virtualQuoteLotPosition.toString() : '0',
        positionsCount: t.positions.filter((p) => p.baseLotPosition !== 0n).length,
        slot: t.slot,
      };
    }
    if (attempt < 6) await pause(2_000);
  }
  throw new Error('Two-endpoint readVerified failed on Phoenix trader PDA');
}

function extractSigningCheckSummary(sr: SigningCheckResult): StepRecord['signingChecks'] {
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

function loadState(): RunState {
  if (existsSync(STATE_PATH)) {
    return JSON.parse(readFileSync(STATE_PATH, 'utf8')) as RunState;
  }
  return {
    format: 'opensquadron-ven07-v1',
    task: 'VEN-07b',
    network: 'mainnet-beta',
    status: 'INCOMPLETE',
    endpoints: [PUBLIC_ENDPOINTS[0], PUBLIC_ENDPOINTS[1]],
    multisig: R1.multisig,
    vault: R1.vault,
    traderAccount: R1.traderPda,
    rig: R1.rig,
    caps: {
      peakRigSolLamports: CAPS.peakRigSolLamports.toString(),
      peakRigUsdcRaw: CAPS.peakRigUsdcRaw.toString(),
      finalRigSolLamports: CAPS.finalRigSolLamports.toString(),
      finalRigUsdcRaw: CAPS.finalRigUsdcRaw.toString(),
      maxPriorityFeeLamports: CAPS.maxPriorityFeeLamports.toString(),
    },
    spent: { lamports: '0', usdcRaw: '0' },
    peak: { lamports: '0', usdcRaw: '0' },
    steps: {},
    proposals: {},
    observations: {
      exchangeVerifyRetryCount: 0,
      changeRequests: [],
    },
    startedAt: new Date().toISOString(),
  };
}

const state = loadState();
const persist = () => saveJson(STATE_PATH, state);

async function finalizePending(tx: RawTxResponse): Promise<StepRecord> {
  const pending = state.pending;
  if (!pending) throw new Error('No pending transaction to finalize');
  if (tx.meta.err) {
    throw new Error(
      `Pending transaction ${pending.label} failed on chain: ${JSON.stringify(tx.meta.err)}`,
    );
  }
  const debit = computeRigDebit(tx);
  const nextLamports = BigInt(state.spent.lamports) + debit.lamports;
  const nextUsdc = BigInt(state.spent.usdcRaw) + debit.usdcRaw;
  state.spent = { lamports: nextLamports.toString(), usdcRaw: nextUsdc.toString() };
  if (nextLamports > BigInt(state.peak.lamports)) state.peak.lamports = nextLamports.toString();
  if (nextUsdc > BigInt(state.peak.usdcRaw)) state.peak.usdcRaw = nextUsdc.toString();

  const balancesAfter = await readBalances();
  const txReceipt = saveReceipt(`tx-${pending.label}`, tx);
  const record: StepRecord = {
    ...annotateTx(pending.signature, pending.programId, pending.signer, null),
    step: pending.label,
    slot: tx.slot,
    blockTime: tx.blockTime,
    feeLamports: String(tx.meta.fee),
    unitsConsumed: tx.meta.computeUnitsConsumed ?? null,
    cpiDepth: maxCpiDepth(tx),
    accountCount: allTxKeys(tx).length,
    transactionBytes: pending.bytesLength,
    balancesBefore: pending.balancesBefore,
    balancesAfter,
    rigDebit: {
      lamports: debit.lamports.toString(),
      usdcRaw: debit.usdcRaw.toString(),
    },
    ...pending.meta,
    simulation: pending.simulation,
    transaction: txReceipt,
  };
  state.steps[pending.label] = record;
  delete state.pending;
  persist();
  appendFileSync(
    CONFIRMED_LOG,
    JSON.stringify({
      step: record.step,
      ...annotateTx(record.signature, record.programId, record.signer, null),
      slot: record.slot,
      rigDebit: record.rigDebit,
      at: new Date().toISOString(),
    }) + '\n',
  );
  console.log(
    `[confirmed] ${record.step}: sig=${record.signature} slot=${record.slot} fee=${record.feeLamports} cu=${record.unitsConsumed} rigDebit=(${record.rigDebit.lamports} lamports, ${record.rigDebit.usdcRaw} usdc)`,
  );
  return record;
}

async function resolveAnyPending(): Promise<void> {
  if (!state.pending) return;
  const p = state.pending;
  console.log(`[resume] resolving pending step ${p.label} sig=${p.signature}`);
  try {
    const tx = await confirmFinalizedBoth(p.signature, p.lastValidBlockHeight);
    await finalizePending(tx);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.startsWith('TX_EXPIRED:')) {
      console.log(`[resume] pending step ${p.label} expired without landing; clearing pending`);
      delete state.pending;
      for (const name of ['deposit', 'open', 'close', 'withdraw', 'sweep'] as const) {
        if (p.label === `${name}-create` && !state.steps[`${name}-create`]) {
          delete state.proposals[name];
        }
      }
      persist();
      return;
    }
    throw err;
  }
}

async function simulateSendConfirm(input: {
  label: string;
  signedBytes: Uint8Array;
  signedB64: string;
  signature: string;
  programId: Address;
  signer: Address;
  lastValidBlockHeight: number;
  maxRigLamports: bigint;
  maxRigUsdcRaw?: bigint;
  meta: PendingTx['meta'];
}): Promise<StepRecord> {
  if (state.steps[input.label]) return state.steps[input.label]!;
  if (state.pending) {
    throw new Error(`Cannot send ${input.label}: pending step ${state.pending.label} unresolved`);
  }
  const maxUsdc = input.maxRigUsdcRaw ?? 0n;
  checkPeakCap(
    BigInt(state.spent.lamports),
    BigInt(state.spent.usdcRaw),
    input.maxRigLamports,
    maxUsdc,
  );
  const balancesBefore = await readBalances();

  // Mandatory simulateTransaction immediately before sendTransaction
  const sim = await rpc.simulate(input.signedB64, {
    sigVerify: true,
    replaceRecentBlockhash: false,
    commitment: 'finalized',
    accounts: [R1.rig],
  });
  const simReceipt = saveReceipt(`sim-${input.label}`, sim);
  if (sim.err !== null) {
    throw new Error(
      `SIMULATION_REFUSED ${input.label}: err=${sim.err} logs=${JSON.stringify(sim.logs.slice(-8))}`,
    );
  }
  const postRig = sim.accounts?.[0];
  if (postRig) {
    const simDebit = BigInt(balancesBefore.rigLamports) - BigInt(postRig.lamports);
    if (simDebit > input.maxRigLamports) {
      throw new Error(
        `SIMULATED_DEBIT_EXCEEDS_BOUND ${input.label}: simulated ${simDebit} lamports > declared max ${input.maxRigLamports}`,
      );
    }
    if (simDebit > 0n) {
      checkPeakCap(BigInt(state.spent.lamports), BigInt(state.spent.usdcRaw), simDebit, maxUsdc);
    }
  }

  state.pending = {
    label: input.label,
    signature: input.signature,
    programId: input.programId,
    signer: input.signer,
    lastValidBlockHeight: input.lastValidBlockHeight,
    bytesLength: input.signedBytes.length,
    balancesBefore,
    simulation: simReceipt,
    meta: input.meta,
  };
  persist();

  const sentSig = await rpc.send(input.signedB64, { skipPreflight: false, maxRetries: 5 });
  if (sentSig !== input.signature) {
    throw new Error(
      `Sent signature mismatch for ${input.label}: expected ${input.signature}, got ${sentSig}`,
    );
  }
  console.log(`[sent] ${input.label}: sig=${sentSig}`);
  const tx = await confirmFinalizedBoth(sentSig, input.lastValidBlockHeight);
  return finalizePending(tx);
}

/** Sends a non-Squads top-level helper transaction signed by the rig key (fund / create WSOL / unwrap WSOL). */
async function sendRigHelperTx(input: {
  label: string;
  instructions: TransactionInstruction[];
  programId: Address;
  maxRigLamports: bigint;
  maxRigUsdcRaw?: bigint;
  rigKp: Keypair;
}): Promise<StepRecord> {
  if (state.steps[input.label]) return state.steps[input.label]!;
  const prioLamports = (BigInt(HELPER_CU_LIMIT) * PRIORITY_FEE_FLOOR + 999_999n) / 1_000_000n;
  if (prioLamports > CAPS.maxPriorityFeeLamports) {
    throw new Error(`Helper priority fee ${prioLamports} exceeds cap ${CAPS.maxPriorityFeeLamports}`);
  }
  const bh = await rpc.getLatestBlockhash({ commitment: 'finalized' });
  const message = new TransactionMessage({
    payerKey: input.rigKp.publicKey,
    recentBlockhash: bh.blockhash,
    instructions: [
      ComputeBudgetProgram.setComputeUnitLimit({ units: HELPER_CU_LIMIT }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: PRIORITY_FEE_FLOOR }),
      ...input.instructions,
    ],
  }).compileToV0Message();
  const unsignedTx = new VersionedTransaction(message);
  const signed = signCheckedBytes(unsignedTx.serialize(), input.rigKp);
  return simulateSendConfirm({
    label: input.label,
    ...signed,
    programId: input.programId,
    signer: R1.rig,
    lastValidBlockHeight: bh.lastValidBlockHeight,
    maxRigLamports: input.maxRigLamports,
    ...(input.maxRigUsdcRaw !== undefined ? { maxRigUsdcRaw: input.maxRigUsdcRaw } : {}),
    meta: {},
  });
}

/** Reads the current R1 multisig index from both public endpoints and constructs a fresh BuildEnv. */
async function nextBuildEnv(): Promise<{ index: string; env: BuildEnv }> {
  const msRead = await rpc.readVerified([R1.multisig], { commitment: 'finalized' });
  if (!msRead.read.match || !msRead.accounts[0]) {
    throw new Error('Failed verified two-endpoint R1 multisig read');
  }
  const ms = decodeSquadsAccount(msRead.accounts[0], 'Multisig');
  const nextIdx = (BigInt(ms.transactionIndex.toString()) + 1n).toString();
  const env: BuildEnv = {
    multisig: R1.multisig,
    vault: R1.vault,
    vaultIndex: R1.vaultIndex,
    transactionIndex: nextIdx,
    transactionPda: transactionPda(R1.multisig, BigInt(nextIdx)),
    ephemeralSigners: [],
    timeLockSec: ms.timeLock,
  };
  return { index: nextIdx, env };
}

/** Executes one complete Squads proposal lifecycle: create -> decode -> approve -> execute -> close. */
async function runProposalLifecycle(input: {
  name: 'deposit' | 'open' | 'close' | 'withdraw' | 'sweep';
  isPhoenix: boolean;
  build: (env: BuildEnv) => Promise<{
    plan: InnerPlan;
    quote?: PerpQuote;
    sourcePosition?: PerpPosition;
  }>;
  createMaxLamports: bigint;
  rigKp: Keypair;
}): Promise<ProposalState> {
  const { name, isPhoenix, rigKp } = input;
  const writeBuilders = createSquadsWriteBuilders(rpc, undefined, {
    priorityFee: {
      floorMicroLamports: PRIORITY_FEE_FLOOR,
      ceilingMicroLamports: PRIORITY_FEE_CEILING,
    },
    maxPriorityFeeLamports: CAPS.maxPriorityFeeLamports,
  });
  const closeBuilders = createSquadsCloseBuilders(rpc);

  // 1. Build plan using fresh on-chain R1 transaction index (if not already persisted)
  if (!state.proposals[name]) {
    const { index, env } = await nextBuildEnv();
    const { result, retries } = await withExchangeVerifyRetry(
      `${name}-build`,
      () => input.build(env),
      {
        maxAttempts: 12,
        delayMs: 1_500,
        onRetry: (attempt, msg) => {
          state.observations.exchangeVerifyRetryCount += 1;
          console.log(`[retry ${attempt}] ${msg}`);
          recordChangeRequest(
            'packages/venue-phoenix/src/write/builders.ts:126-135,191-203,599-602,663-666,776-779: verifiedAccounts/readVerifiedExchange demands byte-for-byte two-endpoint equality on rapidly-mutating global Phoenix accounts (GlobalConfiguration, GTI, ATB, PerpAssetMap), raising transient PhoenixWriteError(endpointMismatch) when two public RPC endpoints are 1+ slots apart. Compare immutable identity/parameter fields across both endpoints (or retry until slot alignment) while keeping strict byte equality on the vault Trader and token accounts.',
          );
        },
      },
    );
    const decoded = decodePlanActions(result.plan.instructions);
    if (decoded.flags.some((f) => f.code === 'UNKNOWN_PROGRAM')) {
      throw new Error(`Built ${name} plan failed product decode (UNKNOWN_PROGRAM)`);
    }
    if (isPhoenix && decoded.flags.some((f) => f.code === 'TOKEN_DELEGATE_OR_CLOSE')) {
      throw new Error(`Built Phoenix ${name} plan unexpectedly raised TOKEN_DELEGATE_OR_CLOSE`);
    }
    const compact = compileVaultMessage(result.plan, R1.vault);
    state.proposals[name] = {
      name,
      index,
      proposalPda: proposalPda(R1.multisig, BigInt(index)),
      transactionPda: transactionPda(R1.multisig, BigInt(index)),
      innerMessageBytes: compact.length,
      plan: result.plan,
      planWording: decoded.wording,
      exchangeVerifyRetries: retries,
      ...(result.quote ? { quote: result.quote } : {}),
      ...(result.sourcePosition ? { sourcePosition: result.sourcePosition } : {}),
    };
    persist();
  }

  const prop = state.proposals[name]!;

  // 2. Create proposal (alsoApprove: false so stored proposal is decoded before voting)
  if (!state.steps[`${name}-create`]) {
    const txs = await writeBuilders.createProposal({
      multisig: R1.multisig,
      creator: R1.rig,
      plan: prop.plan,
      alsoApprove: false,
    });
    if (txs.length !== 1 || !txs[0]) {
      throw new Error(`Expected 1 inline create tx for ${name}, got ${txs.length}`);
    }
    const prepared = txs[0];
    if (prepared.transactionIndex !== prop.index) {
      throw new Error(
        `Create index mismatch for ${name}: expected ${prop.index}, got ${String(prepared.transactionIndex)}`,
      );
    }
    const vaultMsg = compileVaultMessage(prop.plan, R1.vault);
    const checked = verifyVaultCreate(
      prepared,
      R1.rig,
      R1.multisig,
      R1.vaultIndex,
      prop.index,
      vaultMsg,
    );
    if (checked.decodedFromChecked.compiledFlagNormalizationApplied) {
      recordChangeRequest(
        'packages/venue-phoenix/src/write/decode.ts:38-47,90,106,156,190,236-237,308: keyMatches() requires exact isWritable=false on trader/owner (vault) and isSigner=false,isWritable=false on CreateATA owner/mint, causing UNKNOWN_PROGRAM on every decompiled Squads VaultTransaction because Squads compiles with payerKey=vault (promoting vault to writable signer and PHOENIX_CANONICAL_MINT to writable when paired with EmberDeposit). Check minimum required privileges instead of rejecting message-level privilege promotions.',
      );
    }
    const signed = signCheckedBytes(checked.checkedBytes, rigKp);
    await simulateSendConfirm({
      label: `${name}-create`,
      ...signed,
      programId: SQUADS_PROGRAM_ID,
      signer: R1.rig,
      lastValidBlockHeight: prepared.lastValidBlockHeight,
      maxRigLamports: input.createMaxLamports,
      meta: {
        wordingShown: checked.decodedFromChecked.wording,
        decoderUsed: checked.decodedFromChecked.decoderUsed,
        compiledFlagNormalizationApplied:
          checked.decodedFromChecked.compiledFlagNormalizationApplied,
        verifyPrepared: checked.verifyPreparedResult,
      },
    });
  }

  // 3. Decode stored proposal from BOTH endpoints and approve
  if (!state.steps[`${name}-approve`]) {
    const signingRead = await runSigningChecks(rpc as SigningRpc, R1.multisig, prop.index, {
      commitment: 'finalized',
      forbidTokenDelegateFlag: isPhoenix,
    });
    if (signingRead.status !== 'active') {
      throw new Error(`Expected ${name} proposal #${prop.index} active, got ${signingRead.status}`);
    }
    if (isPhoenix) {
      recordChangeRequest(
        'packages/decode/src/core/builtins.ts:173-186 & packages/decode/src/core/index.ts:15-18: createDecoderRegistry() does not register PHOENIX_ETERNAL_PROGRAM_ID or PHOENIX_EMBER_PROGRAM_ID and decodeInstructions() lacks sequence-level decoding, so Phoenix [EmberDeposit, DepositFunds] and [SPL Approve(PHOENIX_EMBER_STATE), WithdrawFunds, EmberWithdraw] are not decoded by @opensquadron/decode (SPL Approve raises TOKEN_DELEGATE_OR_CLOSE). Wire decodePhoenixInstructions into @opensquadron/decode.',
      );
    }
    const prepared = await writeBuilders.vote({
      multisig: R1.multisig,
      index: prop.index,
      member: R1.rig,
      vote: 'approve',
      andExecute: false,
      expectedTransactionHash: signingRead.transactionAccountHash,
    } as VoteArgs);
    const checked = verifyMemberAction(prepared, R1.rig, 'approve', signingRead);
    const signed = signCheckedBytes(checked.checkedBytes, rigKp);
    await simulateSendConfirm({
      label: `${name}-approve`,
      ...signed,
      programId: SQUADS_PROGRAM_ID,
      signer: R1.rig,
      lastValidBlockHeight: prepared.lastValidBlockHeight,
      maxRigLamports: 30_000n,
      meta: {
        wordingShown: signingRead.wording,
        decoderUsed: signingRead.decoderUsed,
        compiledFlagNormalizationApplied: signingRead.compiledFlagNormalizationApplied,
        verifyPrepared: checked.verifyPreparedResult,
        signingChecks: extractSigningCheckSummary(signingRead),
      },
    });
  }

  // 4. Execute approved proposal
  if (!state.steps[`${name}-execute`]) {
    const execRead = await runSigningChecks(rpc as SigningRpc, R1.multisig, prop.index, {
      commitment: 'finalized',
      forbidTokenDelegateFlag: isPhoenix,
    });
    if (execRead.status !== 'approved') {
      throw new Error(`Expected ${name} proposal #${prop.index} approved, got ${execRead.status}`);
    }
    const prelude = isPhoenix
      ? await buildOuterPrelude(
          { rpc, now: Date.now() },
          { multisig: R1.multisig, transactionIndex: prop.index, actions: execRead.actions },
        )
      : undefined;
    const prepared = await writeBuilders.execute({
      multisig: R1.multisig,
      index: prop.index,
      member: R1.rig,
      ...(prelude ? { prelude } : {}),
    });
    const checked = verifyMemberAction(prepared, R1.rig, 'execute', execRead);
    const signed = signCheckedBytes(checked.checkedBytes, rigKp);
    const execStep = await simulateSendConfirm({
      label: `${name}-execute`,
      ...signed,
      programId: SQUADS_PROGRAM_ID,
      signer: R1.rig,
      lastValidBlockHeight: prepared.lastValidBlockHeight,
      maxRigLamports: 30_000n,
      meta: {
        wordingShown: execRead.wording,
        decoderUsed: execRead.decoderUsed,
        compiledFlagNormalizationApplied: execRead.compiledFlagNormalizationApplied,
        verifyPrepared: checked.verifyPreparedResult,
        signingChecks: extractSigningCheckSummary(execRead),
      },
    });
    const rawTx = JSON.parse(readFileSync(execStep.transaction.path, 'utf8')) as RawTxResponse;
    prop.executeLogs = extractExecuteLogs(rawTx);
    if (isPhoenix) {
      const settle = await venue.settlement(
        { rpc, now: Date.now() },
        { multisig: R1.multisig, transactionIndex: prop.index, actions: prop.plan.actions },
        execStep.signature,
      );
      if (settle.state !== 'filled' || settle.fillSig !== execStep.signature) {
        throw new Error(`Phoenix settlement did not report filled for ${name}: ${JSON.stringify(settle)}`);
      }
      prop.settlement = {
        state: settle.state,
        fillSig: settle.fillSig,
        programId: SQUADS_PROGRAM_ID,
        signer: R1.rig,
        expectedError: null,
      };
    }
    persist();
  }

  // 5. Close proposal + transaction accounts (reclaims Squads rent to R1's rentCollector = vault)
  if (!state.steps[`${name}-close`]) {
    const closeRead = await runSigningChecks(rpc as SigningRpc, R1.multisig, prop.index, {
      commitment: 'finalized',
      forbidTokenDelegateFlag: isPhoenix,
    });
    if (closeRead.status !== 'executed') {
      throw new Error(`Expected ${name} proposal #${prop.index} executed, got ${closeRead.status}`);
    }
    const prepared = await closeBuilders.close({
      multisig: R1.multisig,
      index: prop.index,
      payer: R1.rig,
    });
    const checked = verifyMemberAction(prepared, R1.rig, 'close', closeRead);
    const signed = signCheckedBytes(checked.checkedBytes, rigKp);
    await simulateSendConfirm({
      label: `${name}-close`,
      ...signed,
      programId: SQUADS_PROGRAM_ID,
      signer: R1.rig,
      lastValidBlockHeight: prepared.lastValidBlockHeight,
      maxRigLamports: 30_000n,
      meta: {
        verifyPrepared: checked.verifyPreparedResult,
        signingChecks: extractSigningCheckSummary(closeRead),
      },
    });
  }

  return prop;
}

async function preflight(): Promise<{
  api: ApiProbeResult;
  status: VenueStatus;
  balances: BalanceSnapshot;
  trader: TraderStateView;
  solMarkPrice: string;
  targetNotionalUsd: string;
  quotePreview: PerpQuote;
}> {
  const api = await probePhoenixApi();
  state.apiProbe = api;
  persist();
  if (!api.allOk) {
    const codes = api.endpoints.map((e) => `${e.url} -> ${String(e.status ?? e.error)}`).join('; ');
    throw new Error(`PHOENIX_API_REFUSED: stopping before deposit (${codes})`);
  }

  const msRead = await rpc.readVerified([R1.multisig], { commitment: 'finalized' });
  if (!msRead.read.match || !msRead.accounts[0]) {
    throw new Error('R1 multisig not verified across both public endpoints');
  }
  const snapshot = squadronSnapshot(msRead.accounts[0], [], [0], []);
  assertR1Squadron(snapshot);

  const balances = await readBalances();
  const trader = await readTraderState();
  const clk = await rpc.readClock({ commitment: 'finalized' });
  if (!clk.read.match || !clk.clock) throw new Error('Initial readClock failed');

  const ctx: Ctx = { rpc, now: Date.now() };
  const venueStatus = await venue.status(ctx, R1.vault);
  if (!venueStatus.ok || !venueStatus.tradable || !venueStatus.closePath || !venueStatus.onboarded) {
    throw new Error(`Phoenix venue not tradable/onboarded: ${JSON.stringify(venueStatus)}`);
  }

  const markets = await venue.markets(ctx);
  const sol = markets.find((m) => m.symbol === 'SOL');
  if (!sol || !sol.active || sol.mark.stale) {
    throw new Error(`Phoenix SOL market not active: ${JSON.stringify(sol)}`);
  }
  const targetNotionalUsd = computeOneLotNotionalUsd(sol.mark.value);
  const quotePreview = await venue.quote(ctx, {
    symbol: 'SOL',
    side: 'short',
    notionalUsd: targetNotionalUsd,
    collateralUsd: CAPS.depositUsdcExact,
    maxSlippageBps: CAPS.slippageBps,
  });
  if (quotePreview.sizeBase !== CAPS.targetSizeBase) {
    throw new Error(
      `Expected quote sizeBase ${CAPS.targetSizeBase}, got ${quotePreview.sizeBase} (notional=${targetNotionalUsd}, mark=${sol.mark.value})`,
    );
  }
  const existingPositions = await venue.positions(ctx, R1.vault);
  const prio = await rpc.getPriorityFee([R1.multisig, R1.vault]);

  state.preflight = {
    checkedAt: new Date().toISOString(),
    endpoints: [...PUBLIC_ENDPOINTS],
    r1Slot: snapshot.slot,
    r1TransactionIndex: snapshot.transactionIndex,
    r1Threshold: snapshot.threshold,
    r1TimeLockSec: snapshot.timeLockSec,
    clock: clk.clock,
    phoenixStatus: venueStatus,
    solMarkPrice: sol.mark.value,
    targetNotionalUsd,
    quotePreview,
    existingPositionsCount: existingPositions.length,
    priorityFeeMicroLamports: prio.value,
    balances,
    trader,
  };
  persist();
  return {
    api,
    status: venueStatus,
    balances,
    trader,
    solMarkPrice: sol.mark.value,
    targetNotionalUsd,
    quotePreview,
  };
}

function buildProofDocument() {
  const { pending, ...rest } = state;
  const depositExec = state.steps['deposit-execute'];
  const openExec = state.steps['open-execute'];
  const closeExec = state.steps['close-execute'];
  const withdrawExec = state.steps['withdraw-execute'];
  const sweepExec = state.steps['sweep-execute'];

  const fourExecuteSignatures = [depositExec, openExec, closeExec, withdrawExec]
    .filter((s): s is StepRecord => Boolean(s))
    .map((s) => ({
      step: s.step,
      ...annotateTx(s.signature, s.programId, s.signer, null),
      slot: s.slot,
      feeLamports: s.feeLamports,
      unitsConsumed: s.unitsConsumed,
      cpiDepth: s.cpiDepth,
      accountCount: s.accountCount,
      transactionBytes: s.transactionBytes,
    }));

  const netLamports = BigInt(state.spent.lamports);
  const netUsdc = BigInt(state.spent.usdcRaw);
  const peakLamports = BigInt(state.peak.lamports);
  const peakUsdc = BigInt(state.peak.usdcRaw);

  const summary = {
    rigBefore: state.initialBalances
      ? {
          lamports: state.initialBalances.rigLamports,
          usdcRaw: state.initialBalances.rigUsdcRaw,
          slots: state.initialBalances.slots,
        }
      : null,
    rigAfter: state.finalBalances
      ? {
          lamports: state.finalBalances.rigLamports,
          usdcRaw: state.finalBalances.rigUsdcRaw,
          slots: state.finalBalances.slots,
        }
      : null,
    attributedRigNetOutflow: {
      lamports: state.spent.lamports,
      usdcRaw: state.spent.usdcRaw,
      note: 'Sum of attributed pre/post rig debits across this task own transactions (another task may share the rig key concurrently).',
    },
    attributedRigPeakOutflow: {
      lamports: state.peak.lamports,
      usdcRaw: state.peak.usdcRaw,
    },
    leftWhereAtEnd: state.finalBalances
      ? {
          rig: {
            address: R1.rig,
            lamports: state.finalBalances.rigLamports,
            usdcRaw: state.finalBalances.rigUsdcRaw,
            wsolAtaExists: state.finalBalances.rigWsolLamports !== null,
          },
          r1Vault: {
            address: R1.vault,
            lamports: state.finalBalances.vaultLamports,
            usdcRaw: state.finalBalances.vaultUsdcRaw,
            phoenixTokenAtaExists: state.finalBalances.vaultPhoenixRaw !== null,
            note: 'R1 vault holds its pre-existing SOL plus the reclaimed Squads rent from the final sweep proposal (R1 rentCollector is the vault).',
          },
          phoenixTraderAccount: {
            address: R1.traderPda,
            collateralQuoteLots: state.observations.traderEnd?.collateralQuoteLots ?? null,
            openPositions: state.observations.traderEnd?.positionsCount ?? null,
          },
          openSquadsProposalAccounts: state.observations.openSquadsProposalAccounts ?? null,
        }
      : null,
    fourExecuteSignatures,
    collateralPathQuoteLots: [
      state.observations.traderStart?.collateralQuoteLots ?? null,
      state.observations.traderAfterDeposit?.collateralQuoteLots ?? null,
      state.observations.traderAfterOpen?.collateralQuoteLots ?? null,
      state.observations.traderAfterClose?.collateralQuoteLots ?? null,
      state.observations.traderAfterWithdraw?.collateralQuoteLots ?? null,
    ],
    acceptance: {
      phoenixApiReachable: Boolean(state.apiProbe?.allOk),
      depositExecuted: Boolean(depositExec),
      collateralDeposited: BigInt(state.observations.traderAfterDeposit?.collateralQuoteLots ?? '0') === CAPS.depositUsdcRaw,
      openExecuted: Boolean(openExec),
      shortOneLotOpened: state.observations.traderAfterOpen?.solBaseLots === '-1',
      openPositionReadByVenue:
        state.observations.openPositions?.length === 1 &&
        state.observations.openPositions[0]?.symbol === 'SOL' &&
        state.observations.openPositions[0]?.side === 'short' &&
        state.observations.openPositions[0]?.sizeBase === CAPS.targetSizeBase,
      closeExecuted: Boolean(closeExec),
      positionClosed:
        state.observations.traderAfterClose?.solBaseLots === '0' &&
        state.observations.positionsAfterClose?.length === 0,
      withdrawExecuted: Boolean(withdrawExec),
      collateralWithdrawnZero: state.observations.traderAfterWithdraw?.collateralQuoteLots === '0',
      sweepExecuted: Boolean(sweepExec),
      usdcBackOnRig: state.finalBalances?.vaultUsdcRaw === '0',
      phoenixAtaClosed: state.finalBalances?.vaultPhoenixRaw === null,
      rigWsolClosed: state.finalBalances?.rigWsolLamports === null,
      allProposalsClosed: state.observations.openSquadsProposalAccounts === 0,
      withinPeakCap: peakLamports <= CAPS.peakRigSolLamports && peakUsdc <= CAPS.peakRigUsdcRaw,
      withinFinalCap: netLamports <= CAPS.finalRigSolLamports && netUsdc <= CAPS.finalRigUsdcRaw,
    },
    openItems: {
      pendingTransaction: pending
        ? annotateTx(pending.signature, pending.programId, pending.signer, null)
        : null,
      openPositionCount: state.observations.finalPositions?.length ?? null,
    },
  };

  return {
    ...rest,
    summary,
    stateReceipt: {
      path: STATE_PATH,
      sha256: sha256Buffer(readFileSync(STATE_PATH)),
    },
  };
}

async function runFlow(): Promise<void> {
  const rigKp = loadRigKeypair();
  await resolveAnyPending();

  const pre = await preflight();
  if (!state.initialBalances) {
    if (pre.trader.positionsCount !== 0 || BigInt(pre.trader.collateralQuoteLots) !== 0n) {
      throw new Error(
        `Unexpected starting Phoenix trader state on R1: ${JSON.stringify(pre.trader)}`,
      );
    }
    if (BigInt(pre.balances.rigUsdcRaw) < CAPS.depositUsdcRaw) {
      throw new Error(`Insufficient rig USDC (${pre.balances.rigUsdcRaw}) for 5 USDC deposit`);
    }
    if (BigInt(pre.balances.vaultLamports) < 2_500_000n) {
      throw new Error(
        `R1 vault SOL (${pre.balances.vaultLamports}) below rent needed to create vault Phoenix ATA`,
      );
    }
    state.initialBalances = pre.balances;
    state.observations.traderStart = pre.trader;
    persist();
  }

  // Record known gap for Packages/squads + txcheck outer-signer remainingAccounts rule on 1-of-1 native SOL sweep
  recordChangeRequest(
    'packages/squads/src/write/builders.ts:195-197 & packages/txcheck/src/verify.ts:388: executing a vault transaction on a 1-of-1 multisig (R1) refuses any inner instruction referencing the executing member (rig key) in remaining accounts, preventing a direct SystemProgram.transfer(vault -> rig) or CloseAccount(vaultPhx -> rig) rent reclaim. tools/proof/ven07 sweeps reclaimed Squads SOL rent via a temporary rig WSOL ATA (distinct address from rig) so every proposal passes packages/squads and packages/txcheck without bypass.',
  );
  recordChangeRequest(
    'packages/squads/src/close/builders.ts:12,48-49: CloseBuilders (createSquadsCloseBuilders) does not accept WriteBuilderOptions (priorityFee, maxPriorityFeeLamports) unlike createSquadsWriteBuilders; priority fee cap is enforced via SolanaRpc priorityFee bounds and txcheck verifyPrepared.',
  );
  recordChangeRequest(
    'packages/solana/src/client.ts:312-346: SolanaRpc.confirm checks getSignatureStatuses on only one endpoint and SolanaRpc lacks getTransaction; tools/proof/ven07 confirms finalized on both public endpoints and verifies getTransaction agreement across both.',
  );
  recordChangeRequest(
    'packages/venues/src/gates.ts:36,44: gateReasons() requires lowercase status "pass", while proof/gates/x1b.json records uppercase "PASS", causing createVenueRegistry to report Phoenix tradable=false.',
  );

  // Step 1: Fund R1 vault with 5 USDC from rig key (top-level TransferChecked)
  if (!state.steps['fund']) {
    await sendRigHelperTx({
      label: 'fund',
      instructions: [
        createTransferCheckedInstruction(
          new PublicKey(R1.rigUsdcAta),
          new PublicKey(PHOENIX_USDC_MINT),
          new PublicKey(R1.vaultUsdcAta),
          rigKp.publicKey,
          CAPS.depositUsdcRaw,
          6,
        ),
      ],
      programId: TOKEN_PROGRAM,
      maxRigLamports: 30_000n,
      maxRigUsdcRaw: CAPS.depositUsdcRaw,
      rigKp,
    });
  }

  // Step 2: Proposal 1 — Deposit 5 USDC into Phoenix via @opensquadron/venue-phoenix buildDeposit
  await runProposalLifecycle({
    name: 'deposit',
    isPhoenix: true,
    build: async (env) => ({
      plan: await buildDeposit({ rpc, now: Date.now() }, CAPS.depositUsdcExact, env),
    }),
    createMaxLamports: 9_000_000n,
    rigKp,
  });
  if (!state.observations.traderAfterDeposit) {
    const t = await readTraderState();
    if (BigInt(t.collateralQuoteLots) !== CAPS.depositUsdcRaw) {
      throw new Error(`Expected 5,000,000 collateral after deposit, got ${t.collateralQuoteLots}`);
    }
    state.observations.traderAfterDeposit = t;
    persist();
  }

  // Step 3: Proposal 2 — Open 0.01 SOL short via @opensquadron/venue-phoenix quote + buildOpen
  await runProposalLifecycle({
    name: 'open',
    isPhoenix: true,
    build: async (env) => {
      const ctx: Ctx = { rpc, now: Date.now() };
      const mkts = await venue.markets(ctx);
      const sol = mkts.find((m) => m.symbol === 'SOL');
      if (!sol || !sol.active || sol.mark.stale) {
        throw new Error(`SOL market inactive before open: ${JSON.stringify(sol)}`);
      }
      const notionalUsd = computeOneLotNotionalUsd(sol.mark.value);
      const q = await venue.quote(ctx, {
        symbol: 'SOL',
        side: 'short',
        notionalUsd,
        collateralUsd: CAPS.depositUsdcExact,
        maxSlippageBps: CAPS.slippageBps,
      });
      if (q.sizeBase !== CAPS.targetSizeBase) {
        throw new Error(`Quote sizeBase mismatch before open: got ${q.sizeBase}, want ${CAPS.targetSizeBase}`);
      }
      const plan = await venue.buildOpen(ctx, q, env);
      if (plan.instructions.length !== 1) {
        throw new Error(`Expected 1 instruction [PlaceMarketOrder] for open after deposit, got ${plan.instructions.length}`);
      }
      return { plan, quote: q };
    },
    createMaxLamports: 8_000_000n,
    rigKp,
  });
  if (!state.observations.traderAfterOpen || !state.observations.openPositions) {
    const t = await readTraderState();
    if (t.solBaseLots !== '-1') {
      throw new Error(`Expected solBaseLots -1 after open, got ${t.solBaseLots}`);
    }
    const pos = await venue.positions({ rpc, now: Date.now() }, R1.vault);
    if (pos.length !== 1 || pos[0]!.symbol !== 'SOL' || pos[0]!.side !== 'short' || pos[0]!.sizeBase !== CAPS.targetSizeBase) {
      throw new Error(`Unexpected open position from venue.positions(): ${JSON.stringify(pos)}`);
    }
    state.observations.traderAfterOpen = t;
    state.observations.openPositions = pos;
    persist();
  }

  // Step 4: Proposal 3 — Close short 0.01 SOL via @opensquadron/venue-phoenix buildClose (reduce-only)
  await runProposalLifecycle({
    name: 'close',
    isPhoenix: true,
    build: async (env) => {
      const ctx: Ctx = { rpc, now: Date.now() };
      const livePositions = await venue.positions(ctx, R1.vault);
      const pos = livePositions[0] ?? state.observations.openPositions?.[0];
      if (!pos) throw new Error('No open Phoenix position found to close');
      const plan = await venue.buildClose(ctx, pos, '1', CAPS.slippageBps, env);
      return { plan, sourcePosition: pos };
    },
    createMaxLamports: 8_000_000n,
    rigKp,
  });
  if (!state.observations.traderAfterClose || !state.observations.positionsAfterClose) {
    const t = await readTraderState();
    const pos = await venue.positions({ rpc, now: Date.now() }, R1.vault);
    if (t.solBaseLots !== '0' || pos.length !== 0) {
      throw new Error(`Position remained open after close: trader=${JSON.stringify(t)} pos=${JSON.stringify(pos)}`);
    }
    state.observations.traderAfterClose = t;
    state.observations.positionsAfterClose = pos;
    persist();
  }

  // Step 5: Proposal 4 — Withdraw all collateral via @opensquadron/venue-phoenix buildExit
  await runProposalLifecycle({
    name: 'withdraw',
    isPhoenix: true,
    build: async (env) => {
      const ctx: Ctx = { rpc, now: Date.now() };
      const plan = await venue.buildExit!(ctx, R1.vault, env);
      return { plan };
    },
    createMaxLamports: 9_000_000n,
    rigKp,
  });
  if (!state.observations.traderAfterWithdraw) {
    const t = await readTraderState();
    const b = await readBalances();
    if (t.collateralQuoteLots !== '0') {
      throw new Error(`Expected 0 collateral after withdraw, got ${t.collateralQuoteLots}`);
    }
    if (BigInt(b.vaultUsdcRaw) <= 0n) {
      throw new Error(`Expected withdrawn USDC in vault ATA, got ${b.vaultUsdcRaw}`);
    }
    if (b.vaultPhoenixDelegate !== null) {
      throw new Error(`Unexpected dangling delegate on vault Phoenix ATA: ${b.vaultPhoenixDelegate}`);
    }
    state.observations.traderAfterWithdraw = t;
    persist();
  }

  // Step 6: Create temporary rig WSOL ATA so Proposal 5 can reclaim Squads SOL rent without naming rig in remaining accounts
  if (!state.steps['create-rig-wsol']) {
    await sendRigHelperTx({
      label: 'create-rig-wsol',
      instructions: [
        createAssociatedTokenAccountIdempotentInstruction(
          rigKp.publicKey,
          new PublicKey(R1.rigWsolAta),
          rigKp.publicKey,
          NATIVE_MINT,
        ),
      ],
      programId: ASSOCIATED_TOKEN_PROGRAM_ID,
      maxRigLamports: 2_500_000n,
      rigKp,
    });
  }

  // Step 7: Proposal 5 — Sweep vault USDC -> rig USDC ATA, close vault Phoenix ATA -> vault, transfer reclaimed Squads rent -> rig WSOL ATA
  await runProposalLifecycle({
    name: 'sweep',
    isPhoenix: false,
    build: async () => {
      const b = await readBalances();
      const usdcAmount = BigInt(b.vaultUsdcRaw);
      const vaultSolAfterPhxClose =
        BigInt(b.vaultLamports) + BigInt(b.vaultPhoenixLamports ?? '0');
      const initialVaultSol = BigInt(state.initialBalances!.vaultLamports);
      const reclaimable =
        vaultSolAfterPhxClose > initialVaultSol ? vaultSolAfterPhxClose - initialVaultSol : 0n;
      const plan = buildSweepPlan({
        vault: R1.vault,
        vaultIndex: R1.vaultIndex,
        vaultUsdcAta: R1.vaultUsdcAta,
        rigUsdcAta: R1.rigUsdcAta,
        usdcAmountRaw: usdcAmount,
        vaultPhoenixAta: b.vaultPhoenixRaw === '0' ? R1.vaultPhoenixAta : null,
        rigWsolAta: reclaimable > 0n ? R1.rigWsolAta : null,
        reclaimSolLamports: reclaimable,
      });
      return { plan };
    },
    createMaxLamports: 7_000_000n,
    rigKp,
  });

  // Step 8: Unwrap rig WSOL ATA back to rig native SOL (closes rigWsolAta completely)
  if (!state.steps['unwrap-rig-wsol']) {
    const b = await readBalances();
    if (b.rigWsolLamports !== null) {
      await sendRigHelperTx({
        label: 'unwrap-rig-wsol',
        instructions: [
          createSyncNativeInstruction(new PublicKey(R1.rigWsolAta)),
          createCloseAccountInstruction(
            new PublicKey(R1.rigWsolAta),
            rigKp.publicKey,
            rigKp.publicKey,
          ),
        ],
        programId: TOKEN_PROGRAM,
        maxRigLamports: 30_000n,
        rigKp,
      });
    }
  }

  // Step 9: Final verified state reads, cap checks, and proof generation
  const finalBalances = await readBalances();
  const traderEnd = await readTraderState();
  const finalPositions = await venue.positions({ rpc, now: Date.now() }, R1.vault);

  const proposalKeys: Address[] = [];
  for (const name of ['deposit', 'open', 'close', 'withdraw', 'sweep'] as const) {
    const p = state.proposals[name];
    if (p) proposalKeys.push(p.proposalPda, p.transactionPda);
  }
  const closedCheck = await rpc.readVerified(proposalKeys, { commitment: 'finalized' });
  if (!closedCheck.read.match) {
    throw new Error('Two-endpoint readVerified mismatch checking closed Squads proposal accounts');
  }
  const openSquadsProposalAccounts = closedCheck.accounts.filter((a) => a !== null).length;

  state.finalBalances = finalBalances;
  state.observations.traderEnd = traderEnd;
  state.observations.finalPositions = finalPositions;
  state.observations.openSquadsProposalAccounts = openSquadsProposalAccounts;

  if (finalPositions.length !== 0 || traderEnd.positionsCount !== 0 || traderEnd.collateralQuoteLots !== '0') {
    throw new Error(`Trader not flat at end: ${JSON.stringify({ traderEnd, finalPositions })}`);
  }
  if (finalBalances.vaultUsdcRaw !== '0' || finalBalances.vaultPhoenixRaw !== null || finalBalances.rigWsolLamports !== null) {
    throw new Error(`Vault/WSOL not swept clean at end: ${JSON.stringify(finalBalances)}`);
  }
  if (openSquadsProposalAccounts !== 0) {
    throw new Error(`${openSquadsProposalAccounts} Squads proposal/transaction accounts remain open`);
  }

  checkPeakCap(BigInt(state.peak.lamports), BigInt(state.peak.usdcRaw), 0n, 0n);
  checkFinalCap(BigInt(state.spent.lamports), BigInt(state.spent.usdcRaw));

  state.status = 'PASS';
  delete state.failure;
  state.finishedAt = new Date().toISOString();
  persist();
  saveJson(PROOF_PATH, buildProofDocument());
  console.log(
    `[PASS] VEN-07b complete. Net rig outflow: ${state.spent.lamports} lamports, ${state.spent.usdcRaw} USDC raw. Proof written to ${PROOF_PATH}`,
  );
}

const mode = process.argv[2] ?? 'preflight';
if (!['preflight', 'run'].includes(mode)) {
  throw new Error(`Unknown mode "${mode}" (expected "preflight" or "run")`);
}

let locked = false;
try {
  mkdirSync(ROOT, { recursive: true });
  mkdirSync(LOCK_DIR);
  locked = true;
  if (mode === 'preflight') {
    const out = await preflight();
    console.log(
      JSON.stringify(
        {
          mode: 'preflight',
          status: 'OK',
          apiAllOk: out.api.allOk,
          phoenixStatus: out.status,
          solMarkPrice: out.solMarkPrice,
          targetNotionalUsd: out.targetNotionalUsd,
          quoteSizeBase: out.quotePreview.sizeBase,
          quoteLimitPrice: out.quotePreview.limitPrice,
          balances: out.balances,
          trader: out.trader,
        },
        null,
        2,
      ),
    );
  } else {
    state.status = 'IN_PROGRESS';
    persist();
    await runFlow();
  }
} catch (err) {
  state.status = 'FAIL';
  state.failure = {
    message: err instanceof Error ? err.message : String(err),
    at: new Date().toISOString(),
  };
  try {
    state.finalBalances = await readBalances();
    state.observations.traderEnd = await readTraderState();
    state.observations.finalPositions = await venue.positions({ rpc, now: Date.now() }, R1.vault);
  } catch {
    // Ignore secondary read failure while recording primary error
  }
  persist();
  if (mode === 'run') {
    saveJson(PROOF_PATH, buildProofDocument());
  }
  console.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
  process.exitCode = 1;
} finally {
  if (locked && existsSync(LOCK_DIR)) rmdirSync(LOCK_DIR);
}
