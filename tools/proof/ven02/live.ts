/**
 * Resumable mainnet proof runner for VEN-02b.
 *
 * Exercises ONLY OpenSquadron's own product packages:
 *   @opensquadron/venue-jupiter, @opensquadron/squads, @opensquadron/solana,
 *   @opensquadron/txcheck, @opensquadron/decode, @opensquadron/contracts.
 *
 * Usage:
 *   set -a; . /home/claude/.secrets/opensquadron/helius.env; set +a
 *   node tools/proof/ven02/live.ts preflight
 *   node tools/proof/ven02/live.ts run
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';
import type {
  AccountInfo,
  Address,
  BuildEnv,
  Ctx,
  InnerPlan,
  PerpPosition,
  PerpQuote,
  PreparedTx,
  ReadOptions,
  Rpc,
  Settlement,
  SimulateOptions,
  SimulationResult,
  VoteArgs,
} from '@opensquadron/contracts';
import { SolanaRpc, checkEndpointPair } from '@opensquadron/solana';
import {
  createSquadsWriteBuilders,
  decodeSquadsAccount,
  squadronSnapshot,
  TimeLockNotReleased,
} from '@opensquadron/squads';
import {
  checkProposalOnly,
  sha256Hex,
  transactionPda,
} from '@opensquadron/txcheck';
import {
  buildClose,
  buildOpen,
  buildOuterPrelude,
  createJupiterReader,
  settlement,
} from '@opensquadron/venue-jupiter';
import {
  annotateTx,
  assertRehearsalSquadron,
  bytesEqual,
  CAPS,
  checkRigCap,
  checkVaultLossCap,
  compileVaultMessage,
  decodeBase58,
  decodePlanActions,
  encodeBase58,
  fromBase64,
  JUPITER_KEEPER_DISCRIMINATORS,
  JUPITER_PROGRAM_ID,
  KEYED_ENDPOINT_LABEL,
  PUBLIC_ENDPOINTS,
  redactEndpoint,
  REHEARSAL,
  runSigningChecks,
  sanitizeDeep,
  sha256Buffer,
  signCheckedBytes,
  solShortPositionPda,
  SQUADS_PROGRAM_ID,
  summarizeVerifyResult,
  SYSTEM_PROGRAM_ID,
  toBase64,
  tokenAccountAmount,
  verifyAgentCreate,
  verifyMemberAction,
} from './core.ts';
import type {
  AnnotatedSignature,
  BalanceSnapshot,
  SigningCheckResult,
  SigningRpc,
  VerifySummary,
  WordingLineSet,
} from './core.ts';

const ROOT = 'tools/proof/ven02';
const STATE_PATH = `${ROOT}/state.json`;
const CONFIRMED_LOG = `${ROOT}/confirmed.jsonl`;
const RECEIPTS_DIR = `${ROOT}/receipts`;
const LOCK_DIR = `${ROOT}/.run-lock`;
const PROOF_PATH = 'proof/ven02.json';

const SECRET_DIR = '/home/claude/.secrets/opensquadron';
const KEY_FILES = Object.freeze({
  rig: `${SECRET_DIR}/project-wallet.json`,
  agent: `${SECRET_DIR}/demo-agent.json`,
  voter1: `${SECRET_DIR}/rehearsal-voter-1.json`,
  voter2: `${SECRET_DIR}/rehearsal-voter-2.json`,
});

const AGENT_FLOAT_LAMPORTS = 20_000_000n; // 0.02 SOL (within 0.03 SOL rig cap)
const SLIPPAGE_BPS = 500; // 5% to survive the 60s time lock safely
const MIN_PRIORITY_FEE_MICRO_LAMPORTS = 10_000n; // 1,000-3,000 lamports/tx (<= 20,000 cap); works around getRecentPrioritizationFees returning 0
const MAX_PRIORITY_FEE_MICRO_LAMPORTS = 50_000n; // <= 15,000 lamports at 300k CU (<= 20,000 cap)
const KEEPER_POLL_MS = 5_000;
const KEEPER_TIMEOUT_MS = 600_000;

interface EvidenceRef {
  path: string;
  sha256: string;
}

interface StepRecord extends AnnotatedSignature {
  step: string;
  slot: number;
  blockTime: number | null;
  feeLamports: string;
  unitsConsumed: number | null;
  accountCount: number;
  transactionBytes: number;
  balancesBefore: BalanceSnapshot;
  balancesAfter: BalanceSnapshot;
  attributedRigDebitLamports: string;
  wordingShown?: WordingLineSet[];
  verifyPrepared?: VerifySummary;
  proposalOnly?: VerifySummary;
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

interface KeeperRecord extends AnnotatedSignature {
  slot: number;
  blockTime: number | null;
  unitsConsumed: number | null;
  instructions: string[];
  fillDelaySeconds: number | null;
  transaction: EvidenceRef;
}

interface CycleState {
  index: string;
  requestPda: Address;
  positionPda: Address;
  plan: InnerPlan;
  planWording: WordingLineSet[];
  quote?: PerpQuote;
  sourcePosition?: PerpPosition;
  settlementChecks: Array<{ at: string; result: Settlement }>;
  keeperStatus: 'PREPARED' | 'PENDING' | 'FILLED' | 'REFUNDED';
  keeperTransactions: KeeperRecord[];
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
    | 'accountCount'
    | 'transactionBytes'
    | 'balancesBefore'
    | 'balancesAfter'
    | 'attributedRigDebitLamports'
    | 'simulation'
    | 'transaction'
  >;
}

interface RunState {
  format: 'opensquadron-ven02-v1';
  task: 'VEN-02b';
  network: 'mainnet-beta';
  status: 'INCOMPLETE' | 'IN_PROGRESS' | 'PASS' | 'FAIL';
  endpoints: [string, string];
  multisig: Address;
  vault: Address;
  position: Address;
  members: { voter1: Address; voter2: Address; agent: Address };
  rig: Address;
  caps: {
    rigMaxSolLamports: string;
    rigMaxUsdcRaw: string;
    vaultMaxSolLossLamports: string;
    vaultMaxUsdcLossRaw: string;
    maxPriorityFeeLamports: string;
  };
  attributedRigOutflowLamports: string;
  initialBalances?: BalanceSnapshot;
  finalBalances?: BalanceSnapshot;
  preflight?: Record<string, unknown>;
  pending?: PendingTx;
  steps: Record<string, StepRecord>;
  cycles: { open?: CycleState; close?: CycleState };
  observations: {
    openTimeLockRefusal?: {
      checkedAt: string;
      chainTimestamp: number;
      releaseTimestamp: string;
      errorName: string;
      message: string;
    };
    agentExecuteRefused?: {
      checkedAt: string;
      proposalIndex: string;
      agentKey: Address;
      sent: false;
      builderError: string;
      simulation: {
        err: string | null;
        slot: number;
        unitsConsumed: number | null;
        logs: string[];
        unauthorizedInLogs: boolean;
      };
      proposalOnlyGuard: VerifySummary;
    };
    openPosition?: PerpPosition;
    finalPositions?: PerpPosition[];
    finalRawPosition?: {
      address: Address;
      exists: boolean;
      owner: Address | null;
      sizeUsdRaw: string;
      collateralUsdRaw: string;
      slot: number | null;
    };
    changeRequests: string[];
  };
  failure?: { message: string; at: string };
  startedAt: string;
  finishedAt?: string;
}

const keyedUrl = process.env.HELIUS_RPC_URL?.trim() ?? '';
const publicUrl = (process.env.PUBLIC_RPC_URL?.trim() || PUBLIC_ENDPOINTS[0]!).replace(/\/+$/, '');

if (!keyedUrl) {
  throw new Error('Missing HELIUS_RPC_URL in environment (source /home/claude/.secrets/opensquadron/helius.env)');
}
if (!PUBLIC_ENDPOINTS.includes(publicUrl)) {
  throw new Error(`PUBLIC_RPC_URL must be one of the public keyless endpoints: ${PUBLIC_ENDPOINTS.join(', ')}`);
}
const pairCheck = checkEndpointPair(keyedUrl, publicUrl);
if (!pairCheck.ok) {
  throw new Error(`Invalid endpoint pair: ${pairCheck.problem}`);
}

const baseRpc = new SolanaRpc([keyedUrl, publicUrl], {
  commitment: 'confirmed',
  timeoutMs: 25_000,
  retries: 4,
  retryDelayMs: 750,
});

/**
 * Thin wrapper over SolanaRpc that applies a 10,000 micro-lamports/CU priority-fee floor
 * (1,000-3,000 lamports/tx, capped well below the 20,000 lamports limit) when
 * getRecentPrioritizationFees returns 0 on quiet Squads accounts, while delegating every
 * chain read, verified read, clock read, simulate, and send straight to @opensquadron/solana.
 */
const rpc: SigningRpc & Pick<SolanaRpc, 'getPriorityFee'> = {
  endpoint: baseRpc.endpoint,
  getAccount: (k, o) => baseRpc.getAccount(k, o),
  getAccounts: (k, o) => baseRpc.getAccounts(k, o),
  readVerified: (k, o) => baseRpc.readVerified(k, o),
  readClock: (o) => baseRpc.readClock(o),
  getProgramAccounts: (p, f, o) => baseRpc.getProgramAccounts(p, f, o),
  getLatestBlockhash: (o) => baseRpc.getLatestBlockhash(o),
  simulate: (txB64, o) => baseRpc.simulate(txB64, o),
  send: (txB64, o) => baseRpc.send(txB64, o),
  getSignatureStatuses: (s) => baseRpc.getSignatureStatuses(s),
  async getPriorityFee(writableAccounts = [], percentile = 75) {
    const reading = await baseRpc.getPriorityFee(writableAccounts, percentile);
    const raw = BigInt(reading.value);
    let clamped = raw < MIN_PRIORITY_FEE_MICRO_LAMPORTS ? MIN_PRIORITY_FEE_MICRO_LAMPORTS : raw;
    if (clamped > MAX_PRIORITY_FEE_MICRO_LAMPORTS) clamped = MAX_PRIORITY_FEE_MICRO_LAMPORTS;
    if (raw === 0n && !state.observations.changeRequests.some((cr) => cr.includes('getPriorityFee'))) {
      state.observations.changeRequests.push(
        'packages/solana/src/client.ts & packages/squads/src/write/wire.ts: SolanaRpc.getPriorityFee (getRecentPrioritizationFees p75) returned 0 micro-lamports/CU on quiet Squads accounts, and packages/squads applies no minimum floor or caller override; the first 945 B open-create tx (0 priority fee, simulated OK at slot 477536291) expired unlanded after 150 blocks. Workaround in tools/proof/ven02/live.ts: clamp getPriorityFee to [10000, 50000] micro-lamports/CU (1,000-3,000 lamports/tx, checked by verifyPrepared <= 20,000 lamports).',
      );
    }
    return { ...reading, value: clamped.toString() };
  },
};
const reader = createJupiterReader();

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function saveJson(path: string, value: unknown): string {
  mkdirSync(dirname(path), { recursive: true });
  const clean = sanitizeDeep(value, keyedUrl);
  const text = JSON.stringify(clean, null, 2) + '\n';
  writeFileSync(path, text, 'utf8');
  return sha256Buffer(text);
}

function saveReceipt(name: string, value: unknown): EvidenceRef {
  const path = `${RECEIPTS_DIR}/${name}.json`;
  return { path, sha256: saveJson(path, value) };
}

function loadKeypair(path: string, expectedAddress: Address): Keypair {
  const secret = JSON.parse(readFileSync(path, 'utf8')) as number[];
  const kp = Keypair.fromSecretKey(Uint8Array.from(secret));
  if (kp.publicKey.toBase58() !== expectedAddress) {
    throw new Error(`Key file mismatch for expected address ${expectedAddress}`);
  }
  return kp;
}

let rpcReqId = 0;

/** Read-only JSON-RPC helper for methods outside @opensquadron/contracts Rpc (getSignaturesForAddress, getTransaction, getSignatureStatuses). */
async function readOnlyRpc(endpoint: string, method: string, params: unknown[]): Promise<unknown> {
  if (!['getSignatureStatuses', 'getSignaturesForAddress', 'getTransaction', 'getBlockHeight'].includes(method)) {
    throw new Error(`readOnlyRpc refuses method ${method}`);
  }
  let lastError: unknown;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const id = ++rpcReqId;
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        signal: AbortSignal.timeout(20_000),
        redirect: 'error',
      });
      if (res.status === 429 || res.status === 408 || res.status >= 500) {
        throw new Error(`HTTP ${res.status} from ${redactEndpoint(endpoint, keyedUrl)}`);
      }
      if (!res.ok) {
        throw new Error(`Non-retryable HTTP ${res.status} from ${redactEndpoint(endpoint, keyedUrl)}`);
      }
      const body = (await res.json()) as { id?: number; error?: unknown; result?: unknown };
      if (body.error) {
        throw new Error(`RPC error on ${method} (${redactEndpoint(endpoint, keyedUrl)}): ${JSON.stringify(body.error)}`);
      }
      return body.result;
    } catch (err) {
      lastError = err;
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith('Non-retryable')) throw err;
      if (attempt < 4) await pause(1000 * 2 ** attempt);
    }
  }
  throw new Error(
    `readOnlyRpc failed on ${method} (${redactEndpoint(endpoint, keyedUrl)}): ${lastError instanceof Error ? lastError.message : String(lastError)}`,
  );
}

async function readBalances(): Promise<BalanceSnapshot> {
  const keys: Address[] = [
    REHEARSAL.rig,
    REHEARSAL.rigUsdcAta,
    REHEARSAL.vault,
    REHEARSAL.vaultUsdcAta,
    REHEARSAL.voter1,
    REHEARSAL.voter2,
    REHEARSAL.agent,
  ];
  const vr = await rpc.readVerified(keys, { commitment: 'finalized' });
  if (!vr.read.match) throw new Error('Two-endpoint balance read mismatch');
  const [rigAcc, rigUsdcAcc, vaultAcc, vaultUsdcAcc, v1Acc, v2Acc, agentAcc] = vr.accounts;
  return {
    rigLamports: rigAcc?.lamports ?? '0',
    rigUsdcRaw: tokenAccountAmount(rigUsdcAcc ?? null),
    vaultLamports: vaultAcc?.lamports ?? '0',
    vaultUsdcRaw: tokenAccountAmount(vaultUsdcAcc ?? null),
    voter1Lamports: v1Acc?.lamports ?? '0',
    voter2Lamports: v2Acc?.lamports ?? '0',
    agentLamports: agentAcc?.lamports ?? '0',
    slots: vr.read.accounts.map((a) => a.slot),
  };
}

interface RawTxResponse {
  slot: number;
  blockTime: number | null;
  meta: {
    err: unknown;
    fee: number;
    preBalances: number[];
    postBalances: number[];
    computeUnitsConsumed?: number;
    logMessages?: string[] | null;
    loadedAddresses?: { writable?: string[]; readonly?: string[] };
    innerInstructions?: Array<{
      index: number;
      instructions: Array<{ programIdIndex: number; accounts: number[]; data: string }>;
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

async function fetchFinalizedTx(signature: string): Promise<RawTxResponse | null> {
  const result = await readOnlyRpc(keyedUrl, 'getTransaction', [
    signature,
    { commitment: 'finalized', encoding: 'json', maxSupportedTransactionVersion: 0 },
  ]);
  return (result as RawTxResponse | null) ?? null;
}

/** Confirms a signature to finalized on BOTH endpoints so subsequent verified reads agree immediately. */
async function confirmFinalizedBoth(signature: string, lastValidBlockHeight: number): Promise<RawTxResponse> {
  const deadline = Date.now() + 180_000;
  let everSeen = false;
  while (Date.now() < deadline) {
    const [s1, s2] = await Promise.all([
      readOnlyRpc(keyedUrl, 'getSignatureStatuses', [[signature], { searchTransactionHistory: true }]) as Promise<{
        value: Array<{ confirmationStatus: string | null; err: unknown; slot: number } | null>;
      }>,
      readOnlyRpc(publicUrl, 'getSignatureStatuses', [[signature], { searchTransactionHistory: true }]) as Promise<{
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
      const bh = (await readOnlyRpc(keyedUrl, 'getBlockHeight', [{ commitment: 'confirmed' }])) as number;
      if (bh > lastValidBlockHeight + 5) {
        const recheck = (await readOnlyRpc(keyedUrl, 'getSignatureStatuses', [
          [signature],
          { searchTransactionHistory: true },
        ])) as { value: Array<{ confirmationStatus: string | null; err: unknown } | null> };
        if (!recheck.value[0]) {
          throw new Error(`TX_EXPIRED:${signature}`);
        }
      }
    }
    await pause(2_500);
  }
  throw new Error(`Confirmation timeout waiting for finalized on both endpoints: ${signature}`);
}

function allTxKeys(tx: RawTxResponse): string[] {
  return [
    ...tx.transaction.message.accountKeys,
    ...(tx.meta.loadedAddresses?.writable ?? []),
    ...(tx.meta.loadedAddresses?.readonly ?? []),
  ];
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
    format: 'opensquadron-ven02-v1',
    task: 'VEN-02b',
    network: 'mainnet-beta',
    status: 'INCOMPLETE',
    endpoints: [KEYED_ENDPOINT_LABEL, publicUrl],
    multisig: REHEARSAL.multisig,
    vault: REHEARSAL.vault,
    position: solShortPositionPda(REHEARSAL.vault),
    members: {
      voter1: REHEARSAL.voter1,
      voter2: REHEARSAL.voter2,
      agent: REHEARSAL.agent,
    },
    rig: REHEARSAL.rig,
    caps: {
      rigMaxSolLamports: CAPS.rigMaxSolLamports.toString(),
      rigMaxUsdcRaw: CAPS.rigMaxUsdcRaw.toString(),
      vaultMaxSolLossLamports: CAPS.vaultMaxSolLossLamports.toString(),
      vaultMaxUsdcLossRaw: CAPS.vaultMaxUsdcLossRaw.toString(),
      maxPriorityFeeLamports: CAPS.maxPriorityFeeLamports.toString(),
    },
    attributedRigOutflowLamports: '0',
    steps: {},
    cycles: {},
    observations: { changeRequests: [] },
    startedAt: new Date().toISOString(),
  };
}

const state = loadState();
const persist = () => saveJson(STATE_PATH, state);

async function finalizePending(tx: RawTxResponse): Promise<StepRecord> {
  const pending = state.pending;
  if (!pending) throw new Error('No pending transaction to finalize');
  if (tx.meta.err) {
    throw new Error(`Pending transaction ${pending.label} failed on chain: ${JSON.stringify(tx.meta.err)}`);
  }
  const keys = allTxKeys(tx);
  const rigIdx = keys.indexOf(REHEARSAL.rig);
  let rigDebit = 0n;
  if (pending.signer === REHEARSAL.rig && rigIdx >= 0) {
    rigDebit = BigInt(tx.meta.preBalances[rigIdx]!) - BigInt(tx.meta.postBalances[rigIdx]!);
    state.attributedRigOutflowLamports = (BigInt(state.attributedRigOutflowLamports) + rigDebit).toString();
  }
  const balancesAfter = await readBalances();
  const txReceipt = saveReceipt(`tx-${pending.label}`, tx);
  const record: StepRecord = {
    ...annotateTx(pending.signature, pending.programId, pending.signer, null),
    step: pending.label,
    slot: tx.slot,
    blockTime: tx.blockTime,
    feeLamports: String(tx.meta.fee),
    unitsConsumed: tx.meta.computeUnitsConsumed ?? null,
    accountCount: keys.length,
    transactionBytes: pending.bytesLength,
    balancesBefore: pending.balancesBefore,
    balancesAfter,
    attributedRigDebitLamports: rigDebit.toString(),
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
      at: new Date().toISOString(),
    }) + '\n',
  );
  console.log(`[confirmed] ${record.step}: sig=${record.signature} slot=${record.slot} fee=${record.feeLamports} cu=${record.unitsConsumed}`);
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
      if (p.label === 'open-create' && !state.steps['open-create']) delete state.cycles.open;
      if (p.label === 'close-create' && !state.steps['close-create']) delete state.cycles.close;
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
  rigMaxDebitLamports?: bigint;
  meta: PendingTx['meta'];
}): Promise<StepRecord> {
  if (state.steps[input.label]) return state.steps[input.label]!;
  if (state.pending) throw new Error(`Cannot send ${input.label}: pending step ${state.pending.label} unresolved`);
  if (input.rigMaxDebitLamports !== undefined && input.rigMaxDebitLamports > 0n) {
    checkRigCap(BigInt(state.attributedRigOutflowLamports), input.rigMaxDebitLamports);
  }
  const balancesBefore = await readBalances();
  if (state.initialBalances) {
    checkVaultLossCap(
      BigInt(state.initialBalances.vaultLamports),
      BigInt(state.initialBalances.vaultUsdcRaw),
      BigInt(balancesBefore.vaultLamports),
      BigInt(balancesBefore.vaultUsdcRaw),
      { positionClosed: false, nextMaxSolLamports: 0n },
    );
  }

  // Mandatory simulateTransaction immediately before sendTransaction
  const sim = await rpc.simulate(input.signedB64, {
    sigVerify: true,
    replaceRecentBlockhash: false,
    commitment: 'confirmed',
  });
  const simReceipt = saveReceipt(`sim-${input.label}`, sim);
  if (sim.err !== null) {
    throw new Error(`SIMULATION_REFUSED ${input.label}: err=${sim.err} logs=${JSON.stringify(sim.logs.slice(-6))}`);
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

  const sentSig = await rpc.send(input.signedB64, { skipPreflight: false, maxRetries: 3 });
  if (sentSig !== input.signature) {
    throw new Error(`Sent signature mismatch for ${input.label}: expected ${input.signature}, got ${sentSig}`);
  }
  console.log(`[sent] ${input.label}: sig=${sentSig}`);
  const tx = await confirmFinalizedBoth(sentSig, input.lastValidBlockHeight);
  return finalizePending(tx);
}

/** Creates a transparent observing wrapper around rpc to capture simulate() during refused agent execute. */
function makeObservingRpc(base: SigningRpc) {
  let lastSimulation: { txB64: string; result: SimulationResult } | null = null;
  const proxy: SigningRpc & { getPriorityFee?: SolanaRpc['getPriorityFee'] } = {
    endpoint: base.endpoint,
    getAccount: (k, o) => base.getAccount(k, o),
    getAccounts: (k, o) => base.getAccounts(k, o),
    readVerified: (k, o) => base.readVerified(k, o),
    readClock: (o?: ReadOptions) => base.readClock(o),
    getProgramAccounts: (p, f, o) => base.getProgramAccounts(p, f, o),
    getLatestBlockhash: (o) => base.getLatestBlockhash(o),
    getSignatureStatuses: (s) => base.getSignatureStatuses(s),
    send: () => {
      throw new Error('Observing simulation-only RPC never sends');
    },
    simulate: async (txB64: string, o: SimulateOptions) => {
      const result = await base.simulate(txB64, o);
      lastSimulation = { txB64, result };
      return result;
    },
    getPriorityFee: (accounts, pct) => (base as SolanaRpc).getPriorityFee(accounts, pct),
  };
  return { proxy, getLastSimulation: () => lastSimulation };
}

function matchJupiterKeeperInstructions(tx: RawTxResponse, requestPda: Address): string[] {
  const keys = allTxKeys(tx);
  const allIxs = [
    ...tx.transaction.message.instructions,
    ...(tx.meta.innerInstructions ?? []).flatMap((g) => g.instructions),
  ];
  const matched: string[] = [];
  for (const ix of allIxs) {
    const program = keys[ix.programIdIndex];
    if (program !== JUPITER_PROGRAM_ID) continue;
    const ixKeys = ix.accounts.map((idx) => keys[idx]);
    if (!ixKeys.includes(requestPda)) continue;
    const raw = decodeBase58(ix.data);
    const disc = raw.subarray(0, 8);
    if (bytesEqual(disc, JUPITER_KEEPER_DISCRIMINATORS.increasePosition4)) matched.push('increasePosition4');
    else if (bytesEqual(disc, JUPITER_KEEPER_DISCRIMINATORS.decreasePosition4)) matched.push('decreasePosition4');
    else if (bytesEqual(disc, JUPITER_KEEPER_DISCRIMINATORS.closePositionRequest3)) matched.push('closePositionRequest3');
  }
  return matched;
}

async function findKeeperTransactions(
  requestPda: Address,
  executeBlockTime: number | null,
): Promise<KeeperRecord[]> {
  const sigInfos = (await readOnlyRpc(keyedUrl, 'getSignaturesForAddress', [
    requestPda,
    { commitment: 'finalized', limit: 25 },
  ])) as Array<{ signature: string; err: unknown }>;
  const records: KeeperRecord[] = [];
  for (const info of sigInfos) {
    if (info.err !== null) continue;
    const tx = await fetchFinalizedTx(info.signature);
    if (!tx || tx.meta.err !== null) continue;
    const matched = matchJupiterKeeperInstructions(tx, requestPda);
    if (matched.length === 0) continue;
    const keys = allTxKeys(tx);
    const signer = keys[0]!;
    const delay =
      executeBlockTime !== null && tx.blockTime !== null ? tx.blockTime - executeBlockTime : null;
    records.push({
      ...annotateTx(info.signature, JUPITER_PROGRAM_ID, signer, null),
      slot: tx.slot,
      blockTime: tx.blockTime,
      unitsConsumed: tx.meta.computeUnitsConsumed ?? null,
      instructions: matched,
      fillDelaySeconds: delay,
      transaction: saveReceipt(`keeper-${requestPda}-${tx.slot}`, tx),
    });
  }
  return records;
}

async function waitForKeeper(
  kind: 'open' | 'close',
  cycle: CycleState,
  executeStep: StepRecord,
): Promise<CycleState> {
  if (cycle.keeperStatus === 'FILLED' || cycle.keeperStatus === 'REFUNDED') return cycle;
  cycle.keeperStatus = 'PENDING';
  persist();

  const expectedIx = kind === 'open' ? 'increasePosition4' : 'decreasePosition4';
  const deadline = Date.now() + KEEPER_TIMEOUT_MS;
  let first = true;

  while (first || Date.now() < deadline) {
    first = false;
    // Exercise our own @opensquadron/venue-jupiter settlement tracker and record its observation
    const settleCtx: Ctx = { rpc, now: Date.now() };
    const settleResult = await settlement(
      settleCtx,
      {
        multisig: REHEARSAL.multisig,
        transactionIndex: cycle.index,
        actions: cycle.plan.actions,
      },
      executeStep.signature,
    );
    cycle.settlementChecks.push({ at: new Date().toISOString(), result: settleResult });
    if (
      settleResult.state === 'failed' &&
      settleResult.code === 'SETTLEMENT_UNOBSERVED' &&
      !state.observations.changeRequests.some((cr) => cr.includes('SETTLEMENT_UNOBSERVED'))
    ) {
      state.observations.changeRequests.push(
        `packages/venue-jupiter/src/write/settlement.ts: settlement() returned SETTLEMENT_UNOBSERVED on ${kind} proposal #${cycle.index} (executeSig ${executeStep.signature}) because Jupiter's keeper filled and closed request PDA ${cycle.requestPda} before the execute transaction reached finalized / first poll; settlement() should support verifying fast fills via pre-execute baseline or signature history instead of returning terminal failure.`,
      );
    }

    const vr = await rpc.readVerified([cycle.requestPda, cycle.positionPda], { commitment: 'finalized' });
    if (!vr.read.match) throw new Error(`Two-endpoint read mismatch while polling ${kind} keeper`);
    const requestPresent = vr.accounts[0] !== null;
    if (!requestPresent) {
      const keeperTxs = await findKeeperTransactions(cycle.requestPda, executeStep.blockTime);
      const fillTx = keeperTxs.find((k) => k.instructions.includes(expectedIx));
      const closeTx = keeperTxs.find((k) => k.instructions.includes('closePositionRequest3'));
      if (fillTx || closeTx) {
        cycle.keeperTransactions = keeperTxs;
        cycle.keeperStatus = fillTx ? 'FILLED' : 'REFUNDED';
        persist();
        console.log(
          `[keeper] ${kind}: status=${cycle.keeperStatus} sig=${(fillTx ?? closeTx)!.signature} delay=${(fillTx ?? closeTx)!.fillDelaySeconds}s`,
        );
        return cycle;
      }
    }
    persist();
    console.log(`[keeper] ${kind}: waiting (requestPresent=${requestPresent}, settlement=${settleResult.state})...`);
    await pause(KEEPER_POLL_MS);
  }
  throw new Error(`KEEPER_TIMEOUT on ${kind}: request ${cycle.requestPda} may remain pending`);
}

async function waitOutTimeLock(index: string, releaseSec: number): Promise<void> {
  for (;;) {
    const clk = await rpc.readClock({ commitment: 'finalized' });
    if (!clk.read.match || !clk.clock) {
      throw new Error('Clock disagreement while waiting out time lock');
    }
    const remaining = releaseSec + 2 - clk.clock.unixTimestamp;
    if (remaining <= 0) {
      console.log(`[timelock] proposal #${index} unlocked on finalized clock (${clk.clock.unixTimestamp} >= ${releaseSec + 2})`);
      return;
    }
    console.log(`[timelock] proposal #${index}: ${remaining}s remaining on finalized clock...`);
    await pause(Math.min(5_000, remaining * 1000));
  }
}

async function readRawPosition(positionPda: Address) {
  const vr = await rpc.readVerified([positionPda], { commitment: 'finalized' });
  if (!vr.read.match) throw new Error('Two-endpoint read mismatch on position PDA');
  const acc = vr.accounts[0];
  if (!acc) {
    return { address: positionPda, exists: false, owner: null, sizeUsdRaw: '0', collateralUsdRaw: '0', slot: null };
  }
  const buf = Buffer.from(acc.dataB64, 'base64');
  const owner = new PublicKey(buf.subarray(8, 40)).toBase58();
  const sizeUsdRaw = buf.readBigUInt64LE(161).toString();
  const collateralUsdRaw = buf.readBigUInt64LE(169).toString();
  return {
    address: positionPda,
    exists: true,
    owner,
    sizeUsdRaw,
    collateralUsdRaw,
    slot: acc.slot,
  };
}

async function preflight(): Promise<{ snapshot: ReturnType<typeof squadronSnapshot>; balances: BalanceSnapshot }> {
  const msRead = await rpc.readVerified([REHEARSAL.multisig], { commitment: 'finalized' });
  if (!msRead.read.match || !msRead.accounts[0]) {
    throw new Error('Rehearsal multisig not verified across both endpoints');
  }
  const snapshot = squadronSnapshot(msRead.accounts[0], [], [0], [REHEARSAL.agent]);
  assertRehearsalSquadron(snapshot);
  const balances = await readBalances();
  const clk = await rpc.readClock({ commitment: 'finalized' });
  if (!clk.read.match || !clk.clock) throw new Error('Initial readClock failed');
  const ctx: Ctx = { rpc, now: Date.now() };
  const status = await reader.status(ctx);
  if (!status.ok || !status.tradable || !status.closePath) {
    throw new Error(`Jupiter venue not tradable: ${JSON.stringify(status)}`);
  }
  const positions = await reader.positions(ctx, REHEARSAL.vault);
  const sampleQuote = await reader.quote(ctx, {
    symbol: 'SOL',
    side: 'short',
    notionalUsd: '11',
    collateralUsd: '10',
    maxSlippageBps: SLIPPAGE_BPS,
  });
  const prio = await rpc.getPriorityFee([REHEARSAL.multisig, REHEARSAL.vault]);
  state.preflight = {
    checkedAt: new Date().toISOString(),
    endpoints: [KEYED_ENDPOINT_LABEL, publicUrl],
    slot: snapshot.slot,
    transactionIndex: snapshot.transactionIndex,
    threshold: snapshot.threshold,
    timeLockSec: snapshot.timeLockSec,
    clock: clk.clock,
    jupiterStatus: status,
    existingPositionsCount: positions.length,
    sampleQuote,
    priorityFeeMicroLamports: prio.value,
    balances,
  };
  persist();
  return { snapshot, balances };
}

function buildProofDocument() {
  const { pending, ...rest } = state;
  const openFill = state.cycles.open?.keeperTransactions.find((k) => k.instructions.includes('increasePosition4'));
  const closeFill = state.cycles.close?.keeperTransactions.find((k) => k.instructions.includes('decreasePosition4'));
  const initialVaultSol = BigInt(state.initialBalances?.vaultLamports ?? '0');
  const finalVaultSol = BigInt(state.finalBalances?.vaultLamports ?? '0');
  const initialVaultUsdc = BigInt(state.initialBalances?.vaultUsdcRaw ?? '0');
  const finalVaultUsdc = BigInt(state.finalBalances?.vaultUsdcRaw ?? '0');

  const vaultSolLossLamports = (initialVaultSol - finalVaultSol).toString();
  const vaultUsdcLossRaw = (initialVaultUsdc - finalVaultUsdc).toString();

  const summary = {
    rigBefore: state.initialBalances
      ? { lamports: state.initialBalances.rigLamports, usdcRaw: state.initialBalances.rigUsdcRaw }
      : null,
    rigAfter: state.finalBalances
      ? { lamports: state.finalBalances.rigLamports, usdcRaw: state.finalBalances.rigUsdcRaw }
      : null,
    attributedRigOutflowLamports: state.attributedRigOutflowLamports,
    vaultBefore: state.initialBalances
      ? { lamports: state.initialBalances.vaultLamports, usdcRaw: state.initialBalances.vaultUsdcRaw }
      : null,
    vaultAfter: state.finalBalances
      ? { lamports: state.finalBalances.vaultLamports, usdcRaw: state.finalBalances.vaultUsdcRaw }
      : null,
    vaultNetLoss: {
      lamports: vaultSolLossLamports,
      usdcRaw: vaultUsdcLossRaw,
    },
    leftWhereAtEnd: state.finalBalances
      ? {
          rig: { address: REHEARSAL.rig, lamports: state.finalBalances.rigLamports, usdcRaw: state.finalBalances.rigUsdcRaw },
          rehearsalVault: {
            address: REHEARSAL.vault,
            lamports: state.finalBalances.vaultLamports,
            usdcRaw: state.finalBalances.vaultUsdcRaw,
            note: 'Vault funds left in the rehearsal treasury (not swept)',
          },
          voter1: { address: REHEARSAL.voter1, lamports: state.finalBalances.voter1Lamports },
          voter2: { address: REHEARSAL.voter2, lamports: state.finalBalances.voter2Lamports },
          demoAgent: { address: REHEARSAL.agent, lamports: state.finalBalances.agentLamports },
          positionPda: state.observations.finalRawPosition ?? null,
        }
      : null,
    openFillDelaySeconds: openFill?.fillDelaySeconds ?? null,
    closeFillDelaySeconds: closeFill?.fillDelaySeconds ?? null,
    acceptance: {
      openCreate: Boolean(state.steps['open-create']),
      openApprove1: Boolean(state.steps['open-approve-1']),
      openApprove2: Boolean(state.steps['open-approve-2']),
      agentExecuteRefusedInSimulation: Boolean(state.observations.agentExecuteRefused?.simulation.unauthorizedInLogs),
      openExecute: Boolean(state.steps['open-execute']),
      openKeeperFill: Boolean(openFill),
      openPositionReadByReader: Boolean(state.observations.openPosition && BigInt(state.observations.openPosition.notionalUsd.split('.')[0]!) > 0n),
      closeCreate: Boolean(state.steps['close-create']),
      closeApprove1: Boolean(state.steps['close-approve-1']),
      closeApprove2: Boolean(state.steps['close-approve-2']),
      closeExecute: Boolean(state.steps['close-execute']),
      closeKeeperFill: Boolean(closeFill),
      finalNoOpenPosition: state.observations.finalPositions?.length === 0 && state.observations.finalRawPosition?.sizeUsdRaw === '0',
      collateralReturnedWithinCap:
        state.finalBalances !== undefined &&
        BigInt(vaultUsdcLossRaw) <= CAPS.vaultMaxUsdcLossRaw &&
        BigInt(vaultSolLossLamports) <= CAPS.vaultMaxSolLossLamports &&
        BigInt(state.attributedRigOutflowLamports) <= CAPS.rigMaxSolLamports,
    },
    openItems: {
      pendingTransaction: pending ? annotateTx(pending.signature, pending.programId, pending.signer, null) : null,
      openPositionCount: state.observations.finalPositions?.length ?? null,
      pendingRequests: Object.entries(state.cycles)
        .filter(([, c]) => c && !['FILLED', 'REFUNDED'].includes(c.keeperStatus))
        .map(([name, c]) => ({ name, requestPda: c!.requestPda, status: c!.keeperStatus })),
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
  const rigKp = loadKeypair(KEY_FILES.rig, REHEARSAL.rig);
  const agentKp = loadKeypair(KEY_FILES.agent, REHEARSAL.agent);
  const voter1Kp = loadKeypair(KEY_FILES.voter1, REHEARSAL.voter1);
  const voter2Kp = loadKeypair(KEY_FILES.voter2, REHEARSAL.voter2);

  await resolveAnyPending();
  const { balances } = await preflight();
  if (!state.initialBalances) {
    if (BigInt(balances.vaultLamports) < 490_000_000n || BigInt(balances.vaultUsdcRaw) < 24_500_000n) {
      throw new Error(`Rehearsal vault initial balances below expected (~0.5 SOL, ~25 USDC): ${JSON.stringify(balances)}`);
    }
    const existingPositions = await reader.positions({ rpc, now: Date.now() }, REHEARSAL.vault);
    if (existingPositions.length > 0) {
      throw new Error(`Rehearsal vault already has an open position before start: ${JSON.stringify(existingPositions)}`);
    }
    state.initialBalances = balances;
    persist();
  }

  // Step 0: Fund demo-agent rent float from rig key if demo-agent has insufficient SOL
  if (!state.steps['fund-agent'] && BigInt(balances.agentLamports) < 16_000_000n) {
    const bh = await rpc.getLatestBlockhash({ commitment: 'confirmed' });
    const message = new TransactionMessage({
      payerKey: rigKp.publicKey,
      recentBlockhash: bh.blockhash,
      instructions: [
        SystemProgram.transfer({
          fromPubkey: rigKp.publicKey,
          toPubkey: agentKp.publicKey,
          lamports: Number(AGENT_FLOAT_LAMPORTS),
        }),
      ],
    }).compileToV0Message();
    const unsignedTx = new VersionedTransaction(message);
    const { signedBytes, signedB64, signature } = signCheckedBytes(unsignedTx.serialize(), rigKp);
    await simulateSendConfirm({
      label: 'fund-agent',
      signedBytes,
      signedB64,
      signature,
      programId: SYSTEM_PROGRAM_ID,
      signer: REHEARSAL.rig,
      lastValidBlockHeight: bh.lastValidBlockHeight,
      rigMaxDebitLamports: AGENT_FLOAT_LAMPORTS + 10_000n,
      meta: {},
    });
  }

  // Step 1: Agent creates OPEN proposal (11 USD short SOL-PERP, 10 USDC collateral)
  if (!state.cycles.open) {
    const msRead = await rpc.readVerified([REHEARSAL.multisig], { commitment: 'finalized' });
    if (!msRead.read.match || !msRead.accounts[0]) throw new Error('Failed verified multisig read for open');
    const ms = decodeSquadsAccount(msRead.accounts[0], 'Multisig');
    const openIndex = (BigInt(ms.transactionIndex.toString()) + 1n).toString();
    const ctx: Ctx = { rpc, now: Date.now() };
    const quote = await reader.quote(ctx, {
      symbol: 'SOL',
      side: 'short',
      notionalUsd: '11',
      collateralUsd: '10',
      maxSlippageBps: SLIPPAGE_BPS,
    });
    const env: BuildEnv = {
      multisig: REHEARSAL.multisig,
      vault: REHEARSAL.vault,
      vaultIndex: REHEARSAL.vaultIndex,
      transactionIndex: openIndex,
      transactionPda: transactionPda(REHEARSAL.multisig, BigInt(openIndex)),
      ephemeralSigners: [],
      timeLockSec: ms.timeLock,
    };
    const plan = await buildOpen(ctx, quote, env);
    const decoded = decodePlanActions(plan.instructions);
    state.cycles.open = {
      index: openIndex,
      requestPda: plan.instructions[0]!.keys[5]!.pubkey,
      positionPda: plan.instructions[0]!.keys[4]!.pubkey,
      plan,
      planWording: decoded.wording,
      quote,
      settlementChecks: [],
      keeperStatus: 'PREPARED',
      keeperTransactions: [],
    };
    persist();
  }

  const openCycle = state.cycles.open;
  if (!state.steps['open-create']) {
    const ctx: Ctx = { rpc, now: Date.now() };
    const builders = createSquadsWriteBuilders(rpc, (e) => buildOpen(ctx, openCycle.quote!, e));
    const txs = await builders.createProposal({
      multisig: REHEARSAL.multisig,
      creator: REHEARSAL.agent,
      plan: openCycle.plan,
      alsoApprove: false,
    });
    if (txs.length !== 1 || !txs[0]) throw new Error(`Expected 1 inline create tx for open, got ${txs.length}`);
    const prepared = txs[0];
    const vaultMsg = compileVaultMessage(openCycle.plan, REHEARSAL.vault);
    const checked = verifyAgentCreate(
      prepared,
      REHEARSAL.agent,
      REHEARSAL.multisig,
      REHEARSAL.vaultIndex,
      openCycle.index,
      vaultMsg,
    );
    const signed = signCheckedBytes(checked.checkedBytes, agentKp);
    await simulateSendConfirm({
      label: 'open-create',
      ...signed,
      programId: SQUADS_PROGRAM_ID,
      signer: REHEARSAL.agent,
      lastValidBlockHeight: prepared.lastValidBlockHeight,
      meta: {
        wordingShown: checked.decodedFromChecked.wording,
        verifyPrepared: checked.verifyPreparedResult,
        proposalOnly: checked.proposalOnlyResult,
      },
    });
  }

  // Step 2: Voter 1 approves OPEN (with full web-app signing checks)
  if (!state.steps['open-approve-1']) {
    const signingRead = await runSigningChecks(rpc, REHEARSAL.multisig, openCycle.index, {
      commitment: 'finalized',
      keyedUrl,
    });
    const builders = createSquadsWriteBuilders(rpc);
    const prepared = await builders.vote({
      multisig: REHEARSAL.multisig,
      index: openCycle.index,
      member: REHEARSAL.voter1,
      vote: 'approve',
      expectedTransactionHash: signingRead.transactionAccountHash,
    } as VoteArgs);
    const checked = verifyMemberAction(prepared, REHEARSAL.voter1, 'approve', signingRead);
    const signed = signCheckedBytes(checked.checkedBytes, voter1Kp);
    await simulateSendConfirm({
      label: 'open-approve-1',
      ...signed,
      programId: SQUADS_PROGRAM_ID,
      signer: REHEARSAL.voter1,
      lastValidBlockHeight: prepared.lastValidBlockHeight,
      meta: {
        wordingShown: signingRead.wording,
        verifyPrepared: checked.verifyPreparedResult,
        signingChecks: extractSigningCheckSummary(signingRead),
      },
    });
  }

  // Step 3: Voter 2 approves OPEN (with full web-app signing checks)
  if (!state.steps['open-approve-2']) {
    const signingRead = await runSigningChecks(rpc, REHEARSAL.multisig, openCycle.index, {
      commitment: 'finalized',
      keyedUrl,
    });
    if (!signingRead.approved.includes(REHEARSAL.voter1)) {
      throw new Error('Expected voter1 approval before voter2 approves open');
    }
    const builders = createSquadsWriteBuilders(rpc);
    const prepared = await builders.vote({
      multisig: REHEARSAL.multisig,
      index: openCycle.index,
      member: REHEARSAL.voter2,
      vote: 'approve',
      expectedTransactionHash: signingRead.transactionAccountHash,
    } as VoteArgs);
    const checked = verifyMemberAction(prepared, REHEARSAL.voter2, 'approve', signingRead);
    const signed = signCheckedBytes(checked.checkedBytes, voter2Kp);
    await simulateSendConfirm({
      label: 'open-approve-2',
      ...signed,
      programId: SQUADS_PROGRAM_ID,
      signer: REHEARSAL.voter2,
      lastValidBlockHeight: prepared.lastValidBlockHeight,
      meta: {
        wordingShown: signingRead.wording,
        verifyPrepared: checked.verifyPreparedResult,
        signingChecks: extractSigningCheckSummary(signingRead),
      },
    });
  }

  // Step 4: Wait out 60s time lock, record refused agent execute (simulation only), then Voter 1 executes OPEN
  if (!state.steps['open-execute']) {
    const preExecRead = await runSigningChecks(rpc, REHEARSAL.multisig, openCycle.index, {
      commitment: 'finalized',
      keyedUrl,
    });
    if (preExecRead.status !== 'approved' || preExecRead.executableAt === undefined) {
      throw new Error(`Expected open proposal #${openCycle.index} approved, got ${preExecRead.status}`);
    }
    const releaseSec = Math.ceil(preExecRead.executableAt / 1000);

    // Record TimeLockNotReleased check before lock expires (if still locked)
    if (!state.observations.openTimeLockRefusal && preExecRead.clock.clock.unixTimestamp < releaseSec) {
      const builders = createSquadsWriteBuilders(rpc);
      try {
        await builders.execute({
          multisig: REHEARSAL.multisig,
          index: openCycle.index,
          member: REHEARSAL.voter1,
        });
        throw new Error('Expected TimeLockNotReleased before 60s lock elapsed');
      } catch (err) {
        if (err instanceof TimeLockNotReleased) {
          state.observations.openTimeLockRefusal = {
            checkedAt: new Date().toISOString(),
            chainTimestamp: preExecRead.clock.clock.unixTimestamp,
            releaseTimestamp: err.releaseTime,
            errorName: err.name,
            message: err.message,
          };
          persist();
          console.log(`[timelock] confirmed early execute refused: ${err.message}`);
        } else {
          throw err;
        }
      }
    }

    await waitOutTimeLock(openCycle.index, releaseSec);

    // Record refused agent execute attempt in simulation ONLY (never signed or sent)
    if (!state.observations.agentExecuteRefused) {
      const postLockRead = await runSigningChecks(rpc, REHEARSAL.multisig, openCycle.index, {
        commitment: 'finalized',
        keyedUrl,
      });
      const prelude = await buildOuterPrelude(
        { rpc, now: Date.now() },
        { multisig: REHEARSAL.multisig, transactionIndex: openCycle.index, actions: postLockRead.actions },
      );
      const observer = makeObservingRpc(rpc);
      const obsBuilders = createSquadsWriteBuilders(observer.proxy);
      let builderError = '';
      try {
        await obsBuilders.execute({
          multisig: REHEARSAL.multisig,
          index: openCycle.index,
          member: REHEARSAL.agent,
          prelude,
        });
        throw new Error('CRITICAL: agent execute simulation unexpectedly succeeded');
      } catch (err) {
        builderError = err instanceof Error ? err.message : String(err);
      }
      const captured = observer.getLastSimulation();
      if (!captured || captured.result.err === null) {
        throw new Error(`Expected failed simulation for agent execute, got: ${builderError}`);
      }
      const unauthorizedInLogs = captured.result.logs.some((l) => /Error Code:\s*Unauthorized\b/.test(l));
      const syntheticPrepared: PreparedTx = {
        purpose: 'proposal.execute',
        multisig: REHEARSAL.multisig,
        transactionIndex: openCycle.index,
        feePayer: REHEARSAL.agent,
        requiredSigners: [REHEARSAL.agent],
        squadsInstructions: ['vault_transaction_execute'],
        preludePrograms: [],
        computeUnitLimit: 1_400_000,
        heapBytes: 262_144,
        lastValidBlockHeight: 0,
        txB64: captured.txB64,
      };
      const guardResult = checkProposalOnly(
        syntheticPrepared,
        REHEARSAL.agent,
        {
          action: 'execute',
          multisig: REHEARSAL.multisig,
          vaultIndex: REHEARSAL.vaultIndex,
          transactionIndex: openCycle.index,
          payloadHash: postLockRead.payloadHash,
        },
        { transactionAccount: postLockRead.transactionAccount, maxPriorityFeeLamports: CAPS.maxPriorityFeeLamports },
      );
      if (guardResult.ok) throw new Error('CRITICAL: checkProposalOnly unexpectedly allowed agent execute');
      state.observations.agentExecuteRefused = {
        checkedAt: new Date().toISOString(),
        proposalIndex: openCycle.index,
        agentKey: REHEARSAL.agent,
        sent: false,
        builderError,
        simulation: {
          err: captured.result.err,
          slot: captured.result.slot,
          unitsConsumed: captured.result.unitsConsumed ?? null,
          logs: captured.result.logs,
          unauthorizedInLogs,
        },
        proposalOnlyGuard: summarizeVerifyResult(guardResult),
      };
      saveReceipt('sim-agent-execute-refused', captured.result);
      persist();
      console.log(
        `[agent-refusal] simulation refused agent execute (unauthorizedInLogs=${unauthorizedInLogs}, guard=${guardResult.refusal.code}); NOT sent`,
      );
    }

    // Voter 1 executes OPEN
    const execRead = await runSigningChecks(rpc, REHEARSAL.multisig, openCycle.index, {
      commitment: 'finalized',
      keyedUrl,
    });
    const prelude = await buildOuterPrelude(
      { rpc, now: Date.now() },
      { multisig: REHEARSAL.multisig, transactionIndex: openCycle.index, actions: execRead.actions },
    );
    const builders = createSquadsWriteBuilders(rpc);
    const prepared = await builders.execute({
      multisig: REHEARSAL.multisig,
      index: openCycle.index,
      member: REHEARSAL.voter1,
      prelude,
    });
    const checked = verifyMemberAction(prepared, REHEARSAL.voter1, 'execute', execRead);
    const signed = signCheckedBytes(checked.checkedBytes, voter1Kp);
    await simulateSendConfirm({
      label: 'open-execute',
      ...signed,
      programId: SQUADS_PROGRAM_ID,
      signer: REHEARSAL.voter1,
      lastValidBlockHeight: prepared.lastValidBlockHeight,
      meta: {
        wordingShown: execRead.wording,
        verifyPrepared: checked.verifyPreparedResult,
        signingChecks: extractSigningCheckSummary(execRead),
      },
    });
  }

  // Step 5: Wait for Jupiter keeper fill of OPEN
  await waitForKeeper('open', openCycle, state.steps['open-execute']!);
  if (openCycle.keeperStatus !== 'FILLED') {
    throw new Error(`Open request ${openCycle.requestPda} ended with status ${openCycle.keeperStatus}`);
  }

  // Step 6: Read position through our @opensquadron/venue-jupiter reader
  if (!state.observations.openPosition) {
    const openPositions = await reader.positions({ rpc, now: Date.now() }, REHEARSAL.vault);
    if (openPositions.length !== 1) {
      throw new Error(`Expected 1 open position from reader, got ${openPositions.length}: ${JSON.stringify(openPositions)}`);
    }
    const pos = openPositions[0]!;
    if (pos.venue !== 'jupiter' || pos.symbol !== 'SOL' || pos.side !== 'short' || pos.owner !== REHEARSAL.vault) {
      throw new Error(`Unexpected open position: ${JSON.stringify(pos)}`);
    }
    state.observations.openPosition = pos;
    persist();
    console.log(
      `[position] opened: notional=${pos.notionalUsd} USD collateral=${pos.collateralUsd} USD entry=${pos.entryPrice} mark=${pos.markPrice}`,
    );
  }

  // Step 7: Agent creates CLOSE proposal (entirePosition = true)
  if (!state.cycles.close) {
    const msRead = await rpc.readVerified([REHEARSAL.multisig], { commitment: 'finalized' });
    if (!msRead.read.match || !msRead.accounts[0]) throw new Error('Failed verified multisig read for close');
    const ms = decodeSquadsAccount(msRead.accounts[0], 'Multisig');
    const closeIndex = (BigInt(ms.transactionIndex.toString()) + 1n).toString();
    const ctx: Ctx = { rpc, now: Date.now() };
    const freshPositions = await reader.positions(ctx, REHEARSAL.vault);
    const livePos = freshPositions[0] ?? state.observations.openPosition;
    const env: BuildEnv = {
      multisig: REHEARSAL.multisig,
      vault: REHEARSAL.vault,
      vaultIndex: REHEARSAL.vaultIndex,
      transactionIndex: closeIndex,
      transactionPda: transactionPda(REHEARSAL.multisig, BigInt(closeIndex)),
      ephemeralSigners: [],
      timeLockSec: ms.timeLock,
    };
    const plan = await buildClose(ctx, livePos, '1', SLIPPAGE_BPS, env);
    const decoded = decodePlanActions(plan.instructions);
    state.cycles.close = {
      index: closeIndex,
      requestPda: plan.instructions[0]!.keys[5]!.pubkey,
      positionPda: plan.instructions[0]!.keys[4]!.pubkey,
      plan,
      planWording: decoded.wording,
      sourcePosition: livePos,
      settlementChecks: [],
      keeperStatus: 'PREPARED',
      keeperTransactions: [],
    };
    persist();
  }

  const closeCycle = state.cycles.close;
  if (!state.steps['close-create']) {
    const ctx: Ctx = { rpc, now: Date.now() };
    const builders = createSquadsWriteBuilders(rpc, (e) =>
      buildClose(ctx, closeCycle.sourcePosition!, '1', SLIPPAGE_BPS, e),
    );
    const txs = await builders.createProposal({
      multisig: REHEARSAL.multisig,
      creator: REHEARSAL.agent,
      plan: closeCycle.plan,
      alsoApprove: false,
    });
    if (txs.length !== 1 || !txs[0]) throw new Error(`Expected 1 inline create tx for close, got ${txs.length}`);
    const prepared = txs[0];
    const vaultMsg = compileVaultMessage(closeCycle.plan, REHEARSAL.vault);
    const checked = verifyAgentCreate(
      prepared,
      REHEARSAL.agent,
      REHEARSAL.multisig,
      REHEARSAL.vaultIndex,
      closeCycle.index,
      vaultMsg,
    );
    const signed = signCheckedBytes(checked.checkedBytes, agentKp);
    await simulateSendConfirm({
      label: 'close-create',
      ...signed,
      programId: SQUADS_PROGRAM_ID,
      signer: REHEARSAL.agent,
      lastValidBlockHeight: prepared.lastValidBlockHeight,
      meta: {
        wordingShown: checked.decodedFromChecked.wording,
        verifyPrepared: checked.verifyPreparedResult,
        proposalOnly: checked.proposalOnlyResult,
      },
    });
  }

  // Voter 1 approves CLOSE
  if (!state.steps['close-approve-1']) {
    const signingRead = await runSigningChecks(rpc, REHEARSAL.multisig, closeCycle.index, {
      commitment: 'finalized',
      keyedUrl,
    });
    const builders = createSquadsWriteBuilders(rpc);
    const prepared = await builders.vote({
      multisig: REHEARSAL.multisig,
      index: closeCycle.index,
      member: REHEARSAL.voter1,
      vote: 'approve',
      expectedTransactionHash: signingRead.transactionAccountHash,
    } as VoteArgs);
    const checked = verifyMemberAction(prepared, REHEARSAL.voter1, 'approve', signingRead);
    const signed = signCheckedBytes(checked.checkedBytes, voter1Kp);
    await simulateSendConfirm({
      label: 'close-approve-1',
      ...signed,
      programId: SQUADS_PROGRAM_ID,
      signer: REHEARSAL.voter1,
      lastValidBlockHeight: prepared.lastValidBlockHeight,
      meta: {
        wordingShown: signingRead.wording,
        verifyPrepared: checked.verifyPreparedResult,
        signingChecks: extractSigningCheckSummary(signingRead),
      },
    });
  }

  // Voter 2 approves CLOSE
  if (!state.steps['close-approve-2']) {
    const signingRead = await runSigningChecks(rpc, REHEARSAL.multisig, closeCycle.index, {
      commitment: 'finalized',
      keyedUrl,
    });
    if (!signingRead.approved.includes(REHEARSAL.voter1)) {
      throw new Error('Expected voter1 approval before voter2 approves close');
    }
    const builders = createSquadsWriteBuilders(rpc);
    const prepared = await builders.vote({
      multisig: REHEARSAL.multisig,
      index: closeCycle.index,
      member: REHEARSAL.voter2,
      vote: 'approve',
      expectedTransactionHash: signingRead.transactionAccountHash,
    } as VoteArgs);
    const checked = verifyMemberAction(prepared, REHEARSAL.voter2, 'approve', signingRead);
    const signed = signCheckedBytes(checked.checkedBytes, voter2Kp);
    await simulateSendConfirm({
      label: 'close-approve-2',
      ...signed,
      programId: SQUADS_PROGRAM_ID,
      signer: REHEARSAL.voter2,
      lastValidBlockHeight: prepared.lastValidBlockHeight,
      meta: {
        wordingShown: signingRead.wording,
        verifyPrepared: checked.verifyPreparedResult,
        signingChecks: extractSigningCheckSummary(signingRead),
      },
    });
  }

  // Wait out 60s time lock and Voter 1 executes CLOSE
  if (!state.steps['close-execute']) {
    const preExecRead = await runSigningChecks(rpc, REHEARSAL.multisig, closeCycle.index, {
      commitment: 'finalized',
      keyedUrl,
    });
    if (preExecRead.status !== 'approved' || preExecRead.executableAt === undefined) {
      throw new Error(`Expected close proposal #${closeCycle.index} approved, got ${preExecRead.status}`);
    }
    await waitOutTimeLock(closeCycle.index, Math.ceil(preExecRead.executableAt / 1000));

    const execRead = await runSigningChecks(rpc, REHEARSAL.multisig, closeCycle.index, {
      commitment: 'finalized',
      keyedUrl,
    });
    const prelude = await buildOuterPrelude(
      { rpc, now: Date.now() },
      { multisig: REHEARSAL.multisig, transactionIndex: closeCycle.index, actions: execRead.actions },
    );
    const builders = createSquadsWriteBuilders(rpc);
    const prepared = await builders.execute({
      multisig: REHEARSAL.multisig,
      index: closeCycle.index,
      member: REHEARSAL.voter1,
      prelude,
    });
    const checked = verifyMemberAction(prepared, REHEARSAL.voter1, 'execute', execRead);
    const signed = signCheckedBytes(checked.checkedBytes, voter1Kp);
    await simulateSendConfirm({
      label: 'close-execute',
      ...signed,
      programId: SQUADS_PROGRAM_ID,
      signer: REHEARSAL.voter1,
      lastValidBlockHeight: prepared.lastValidBlockHeight,
      meta: {
        wordingShown: execRead.wording,
        verifyPrepared: checked.verifyPreparedResult,
        signingChecks: extractSigningCheckSummary(execRead),
      },
    });
  }

  // Step 8: Wait for Jupiter keeper fill of CLOSE
  await waitForKeeper('close', closeCycle, state.steps['close-execute']!);
  if (closeCycle.keeperStatus !== 'FILLED') {
    throw new Error(`Close request ${closeCycle.requestPda} ended with status ${closeCycle.keeperStatus}`);
  }

  // Step 9: Read back via our reader + raw position PDA + final balances (leave vault funds in vault!)
  const finalPositions = await reader.positions({ rpc, now: Date.now() }, REHEARSAL.vault);
  const finalRawPosition = await readRawPosition(state.position);
  const finalBalances = await readBalances();

  state.observations.finalPositions = finalPositions;
  state.observations.finalRawPosition = finalRawPosition;
  state.finalBalances = finalBalances;

  if (finalPositions.length !== 0 || finalRawPosition.sizeUsdRaw !== '0') {
    throw new Error(`Position still open after close fill: ${JSON.stringify({ finalPositions, finalRawPosition })}`);
  }

  checkVaultLossCap(
    BigInt(state.initialBalances.vaultLamports),
    BigInt(state.initialBalances.vaultUsdcRaw),
    BigInt(finalBalances.vaultLamports),
    BigInt(finalBalances.vaultUsdcRaw),
    { positionClosed: true },
  );
  checkRigCap(BigInt(state.attributedRigOutflowLamports), 0n);

  state.status = 'PASS';
  delete state.failure;
  state.finishedAt = new Date().toISOString();
  persist();
  saveJson(PROOF_PATH, buildProofDocument());
  console.log(`[PASS] VEN-02b complete. Proof written to ${PROOF_PATH}`);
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
    console.log(JSON.stringify(sanitizeDeep({ mode: 'preflight', status: 'OK', snapshot: out.snapshot, balances: out.balances }, keyedUrl), null, 2));
  } else {
    state.status = 'IN_PROGRESS';
    persist();
    await runFlow();
  }
} catch (err) {
  state.status = 'FAIL';
  state.failure = {
    message: sanitizeDeep(err instanceof Error ? err.message : String(err), keyedUrl),
    at: new Date().toISOString(),
  };
  try {
    state.finalBalances = await readBalances();
    state.observations.finalPositions = await reader.positions({ rpc, now: Date.now() }, REHEARSAL.vault);
    state.observations.finalRawPosition = await readRawPosition(state.position);
  } catch {
    // Ignore secondary read failure while recording primary error
  }
  persist();
  if (mode === 'run') {
    saveJson(PROOF_PATH, buildProofDocument());
  }
  console.error(sanitizeDeep(err instanceof Error ? (err.stack ?? err.message) : String(err), keyedUrl));
  process.exitCode = 1;
} finally {
  if (locked && existsSync(LOCK_DIR)) rmdirSync(LOCK_DIR);
}
