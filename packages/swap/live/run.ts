/**
 * Resumable mainnet live swap proof runner for SWP-01 on the rehearsal Squads v4 squadron.
 *
 * Uses ONLY public keyless Solana RPC endpoints, the keyless Jupiter Swap V2 host
 * (`api.jup.ag/swap/v2/build`), and OpenSquadron's own packages (`@opensquadron/swap`,
 * `@opensquadron/squads`, `@opensquadron/solana`, `@opensquadron/decode`,
 * `@opensquadron/txcheck`, `@opensquadron/contracts`).
 *
 * NEVER runs from `npm test`.
 *
 * Usage:
 *   node packages/swap/live/run.ts preflight
 *   node packages/swap/live/run.ts run
 */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import type { AddressLookupTableAccount } from "@solana/web3.js";
import type {
  AccountInfo,
  Address,
  AssetRef,
  BuildEnv,
  DecodedAction,
  InnerPlan,
  PreparedTx,
  RiskFlag,
  SignIntent,
  SquadronSnapshot,
  U64,
  VerifiedRead,
} from "@opensquadron/contracts";
import {
  buildSimulationEnvelope,
  createDecoderRegistry,
  decodeStoredMessage,
  describe,
} from "@opensquadron/decode";
import type { Description } from "@opensquadron/decode";
import {
  associatedTokenAddress,
  checkEndpointPair,
  signingLookupTable,
  SolanaRpc,
  TOKEN_PROGRAM,
} from "@opensquadron/solana";
import type { Clock } from "@opensquadron/solana";
import {
  createSquadsWriteBuilders,
  decodeSquadsAccount,
  proposalStatus,
  squadronSnapshot,
  TimeLockNotReleased,
} from "@opensquadron/squads";
import {
  assertSimulatedOutput,
  buildSwapPlan,
  createJupiterClient,
  decodeSwapInstruction,
  JUPITER_AGGREGATOR_PROGRAM_ID,
  parseSwapGate,
  rawToExact,
  KEYLESS_JUPITER_HOST,
  recheckProposalQuoteDrift,
  USDC_MINT,
  WSOL_MINT,
} from "@opensquadron/swap";
import type { QuoteDriftCheck, SimulatedOutputCheck, SwapPlanResult } from "@opensquadron/swap";
import {
  checkProposalOnly,
  decodeTransactionAccount,
  encodeVaultMessage,
  proposalPda,
  sha256Hex,
  SQUADS_PROGRAM_ID,
  transactionPda,
  vaultPda,
  verifyPrepared,
} from "@opensquadron/txcheck";
import type { CheckedTx, TxCheckResult, TxRefusal } from "@opensquadron/txcheck";

const PUBLIC_ENDPOINTS: readonly [string, string] = [
  "https://solana-rpc.publicnode.com",
  "https://api.mainnet-beta.solana.com",
];

const REHEARSAL = Object.freeze({
  multisig: "87FSQbixxUHcahHJpS6sumK1g7FTbzsNKtQRQtmPFyqt" as Address,
  vault: "H8vtGf29iP8LyHcqThvDnyhkLFx1H4T5uNGVNpsQQThE" as Address,
  vaultIndex: 0,
  vaultUsdcAta: associatedTokenAddress(
    "H8vtGf29iP8LyHcqThvDnyhkLFx1H4T5uNGVNpsQQThE",
    USDC_MINT,
    TOKEN_PROGRAM,
  ),
  rig: "J7Cr5aBJ91sYx9HsBVP9omHdeWw5DmjaGixzrQj9fQcY" as Address,
  rigUsdcAta: associatedTokenAddress(
    "J7Cr5aBJ91sYx9HsBVP9omHdeWw5DmjaGixzrQj9fQcY",
    USDC_MINT,
    TOKEN_PROGRAM,
  ),
  voter1: "Bde9T1VuhUYqrXzqrtJem9fmmvAdDTehqpbGfTsqjSn1" as Address,
  voter2: "EX9jrzshwwsiYfK3pEt8Zs6yhvH2qRoUwS5uEhfVz4xH" as Address,
  // Rehearsal's on-chain Initiate-only member per proof/rig.json and proof/ven02.json.
  agent: "GiybMdc1ctf1tzJKR54HBb5MWcpwsPCmYcCfgFwDP7Wa" as Address,
  threshold: 2,
  timeLockSec: 60,
});

const CAPS = Object.freeze({
  rigMaxSolLamports: 30_000_000n, // 0.03 SOL net outflow cap
  rigMaxUsdcRaw: 0n,
  swapUsdcRaw: 1_000_000n, // exactly 1 USDC
  maxSlippageBps: 50, // 0.5%
  maxSimBelowQuoteBps: 100, // refuse if simulated output > 1% below quote
  maxValueLostUsdcRaw: 50_000n, // 0.05 USDC max price impact + fees loss
  maxPriorityFeeLamports: 20_000n, // 20,000 lamports per tx
  builderPriorityFeeCapLamports: 18_000n, // headroom under 20,000 cap
  maxJupiterRequests: 80,
  minJupiterIntervalMs: 1_000,
});

const AGENT_MIN_LAMPORTS = 15_000_000n;
const AGENT_TOPUP_LAMPORTS = 10_000_000n; // 0.01 SOL (1/3 of 0.03 SOL rig cap)
const SYSTEM_PROGRAM_ID: Address = "11111111111111111111111111111111";

const SECRET_DIR = "/home/claude/.secrets/opensquadron";
const KEY_FILES = Object.freeze({
  rig: `${SECRET_DIR}/project-wallet.json`,
  agent: `${SECRET_DIR}/demo-agent.json`,
  voter1: `${SECRET_DIR}/rehearsal-voter-1.json`,
  voter2: `${SECRET_DIR}/rehearsal-voter-2.json`,
});

const LIVE_DIR = "packages/swap/live";
const PROOF_DIR = "packages/swap/proof";
const STATE_PATH = `${LIVE_DIR}/state.json`;
const CONFIRMED_LOG = `${LIVE_DIR}/confirmed.jsonl`;
const RECEIPTS_DIR = `${LIVE_DIR}/receipts`;
const LOCK_DIR = `${LIVE_DIR}/.run-lock`;
const PROOF_PATH = `${PROOF_DIR}/live.json`;
const S1_GATE_PATH = "proof/gates/s1.json";

const USDC_ASSET: AssetRef = { mint: USDC_MINT, symbol: "USDC", decimals: 6 };
const SOL_ASSET: AssetRef = { mint: "SOL", symbol: "SOL", decimals: 9 };
const WSOL_ASSET: AssetRef = { mint: WSOL_MINT, symbol: "SOL", decimals: 9 };

interface EvidenceRef {
  path: string;
  sha256: string;
}

interface AnnotatedSignature {
  signature: string;
  programId: Address;
  signer: Address;
  expectedError: null | string | Record<string, unknown>;
}

interface BalanceSnapshot {
  rigLamports: string;
  rigUsdcRaw: string;
  vaultLamports: string;
  vaultUsdcRaw: string;
  voter1Lamports: string;
  voter2Lamports: string;
  agentLamports: string;
  slots: number[];
}

interface WordingLineSet {
  key: string;
  title: string;
  lines: string[];
}

interface VerifySummary {
  ok: boolean;
  action?: string;
  purpose?: string;
  size?: number;
  version?: "legacy" | 0;
  feePayer?: Address;
  signers?: Address[];
  squadsInstructions?: string[];
  preludePrograms?: Address[];
  computeBudget?: CheckedTx["computeBudget"];
  refusal?: TxRefusal;
}

interface SigningCheckSummary {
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
  clock: { match: boolean; endpoints: [string, string]; slots: [number, number]; clock: Clock };
  actions: DecodedAction[];
  flags: RiskFlag[];
  wording: WordingLineSet[];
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
  verifyPrepared?: VerifySummary;
  proposalOnly?: VerifySummary;
  signingChecks?: SigningCheckSummary;
  simulation: EvidenceRef;
  transaction: EvidenceRef;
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
  meta: Pick<StepRecord, "verifyPrepared" | "proposalOnly" | "signingChecks">;
}

interface SwapRecord {
  transactionIndex: U64;
  attempt: SwapPlanResult["attempt"];
  attempts: SwapPlanResult["attempts"];
  sellMint: Address;
  buyMint: Address | "SOL";
  sellAmountRaw: U64;
  slippageBps: number;
  quotedOutRaw: U64;
  quotedOutSol: string;
  frozenMinOutRaw: U64;
  frozenMinOutSol: string;
  priceImpactPct: string;
  dexLabels: readonly string[];
  dexProgramIds: readonly Address[];
  lookupTables: readonly Address[];
  strippedInstructions: SwapPlanResult["stripped"];
  decodedAction: DecodedAction;
  wording: WordingLineSet[];
  routePlan: unknown;
  plan: InnerPlan;
  quoteReceipt: EvidenceRef;
  swapIxReceipt: EvidenceRef;
  preCreateSimulation?: {
    slot: number;
    unitsConsumed: number | null;
    vaultLamportsBefore: string;
    vaultLamportsAfter: string;
    simulatedOutRaw: string;
    simulatedOutSol: string;
    usdcDeltaRaw: string;
    check: SimulatedOutputCheck;
    receipt: EvidenceRef;
  };
  preExecuteDriftCheck?: {
    checkedAt: string;
    routeLabels: readonly string[];
    drift: QuoteDriftCheck;
    freshQuoteReceipt: EvidenceRef;
  };
  preExecuteSimulation?: {
    slot: number;
    unitsConsumed: number | null;
    vaultLamportsBefore: string;
    vaultLamportsAfter: string;
    simulatedOutRaw: string;
    simulatedOutSol: string;
    usdcDeltaRaw: string;
    check: SimulatedOutputCheck;
    receipt: EvidenceRef;
  };
}

interface RunState {
  format: "opensquadron-swp01-v1";
  task: "SWP-01";
  network: "mainnet-beta";
  status: "INCOMPLETE" | "IN_PROGRESS" | "PASS" | "FAIL";
  endpoints: [string, string];
  jupiterHost: string;
  jupiterRequestsUsed: number;
  gateSource: EvidenceRef;
  multisig: Address;
  vault: Address;
  vaultUsdcAta: Address;
  members: { voter1: Address; voter2: Address; agent: Address };
  rig: Address;
  proposerKeyNote: string;
  caps: {
    rigMaxSolLamports: string;
    rigMaxUsdcRaw: string;
    swapUsdcRaw: string;
    maxSlippageBps: number;
    maxSimBelowQuoteBps: number;
    maxValueLostUsdcRaw: string;
    maxPriorityFeeLamports: string;
  };
  attributedRigOutflowLamports: string;
  initialBalances?: BalanceSnapshot;
  finalBalances?: BalanceSnapshot;
  preflight?: Record<string, unknown>;
  swap?: SwapRecord;
  pending?: PendingTx;
  steps: Record<string, StepRecord>;
  failure?: { message: string; at: string };
  startedAt: string;
  finishedAt?: string;
}

const pairCheck = checkEndpointPair(PUBLIC_ENDPOINTS[0], PUBLIC_ENDPOINTS[1]);
if (!pairCheck.ok) throw new Error(`Invalid public endpoint pair: ${pairCheck.problem}`);

const rpc = new SolanaRpc([PUBLIC_ENDPOINTS[0], PUBLIC_ENDPOINTS[1]], {
  commitment: "confirmed",
  timeoutMs: 25_000,
  retries: 5,
  retryDelayMs: 1_200,
  batchSize: 1,
  priorityFee: {
    floorMicroLamports: 10_000n,
    ceilingMicroLamports: 30_000n,
  },
});

const rawGateBytes = readFileSync(S1_GATE_PATH);
const gateSource: EvidenceRef = {
  path: S1_GATE_PATH,
  sha256: createHash("sha256").update(rawGateBytes).digest("hex"),
};
const swapPolicy = parseSwapGate(JSON.parse(rawGateBytes.toString("utf8")));

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const sha256Text = (data: Uint8Array | string): string => createHash("sha256").update(data).digest("hex");
const fromBase64 = (b64: string): Uint8Array => Uint8Array.from(Buffer.from(b64, "base64"));
const toBase64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");

function saveJson(path: string, value: unknown): string {
  mkdirSync(dirname(path), { recursive: true });
  const text = `${JSON.stringify(value, null, 2)}\n`;
  writeFileSync(path, text, "utf8");
  return sha256Text(text);
}

function saveReceipt(name: string, value: unknown): EvidenceRef {
  const path = `${RECEIPTS_DIR}/${name}.json`;
  return { path, sha256: saveJson(path, value) };
}

function loadKeypair(path: string, expectedAddress: Address): Keypair {
  const secret = JSON.parse(readFileSync(path, "utf8")) as number[];
  const kp = Keypair.fromSecretKey(Uint8Array.from(secret));
  if (kp.publicKey.toBase58() !== expectedAddress) {
    throw new Error(`Key file mismatch for expected public address ${expectedAddress}`);
  }
  return kp;
}

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function encodeBase58(bytes: Uint8Array): string {
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) + BigInt(byte);
  let out = "";
  while (value > 0n) {
    out = BASE58_ALPHABET[Number(value % 58n)]! + out;
    value /= 58n;
  }
  for (const byte of bytes) {
    if (byte !== 0) break;
    out = "1" + out;
  }
  return out || "1";
}

function tokenAccountAmount(account: AccountInfo | null): string {
  if (!account) return "0";
  const buf = Buffer.from(account.dataB64, "base64");
  if (buf.length < 72) throw new Error(`Invalid token account length ${buf.length}`);
  return buf.readBigUInt64LE(64).toString();
}

let rpcReqId = 0;
async function readOnlyRpc(endpoint: string, method: string, params: unknown[]): Promise<unknown> {
  if (!["getSignatureStatuses", "getTransaction", "getBlockHeight"].includes(method)) {
    throw new Error(`Refusing unexpected readOnlyRpc method ${method}`);
  }
  let lastError: unknown;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcReqId, method, params }),
        signal: AbortSignal.timeout(25_000),
        redirect: "error",
      });
      if (res.status === 429 || res.status === 408 || res.status >= 500) {
        throw new Error(`HTTP ${res.status} from ${endpoint}`);
      }
      if (!res.ok) throw new Error(`Non-retryable HTTP ${res.status} from ${endpoint}`);
      const body = (await res.json()) as { error?: unknown; result?: unknown };
      if (body.error) throw new Error(`RPC error on ${method}: ${JSON.stringify(body.error)}`);
      return body.result;
    } catch (error) {
      lastError = error;
      if (error instanceof Error && error.message.startsWith("Non-retryable")) throw error;
      if (attempt < 5) await pause(1_200 * 2 ** attempt);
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
    computeUnitsConsumed?: number;
    logMessages?: string[] | null;
    loadedAddresses?: { writable?: string[]; readonly?: string[] };
  };
  transaction: {
    signatures: string[];
    message: {
      accountKeys: string[];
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

async function fetchFinalizedTx(signature: string): Promise<RawTxResponse | null> {
  for (const endpoint of PUBLIC_ENDPOINTS) {
    try {
      const tx = (await readOnlyRpc(endpoint, "getTransaction", [
        signature,
        { commitment: "finalized", encoding: "json", maxSupportedTransactionVersion: 0 },
      ])) as RawTxResponse | null;
      if (tx) return tx;
    } catch {
      // Fall through to second public endpoint.
    }
  }
  return null;
}

async function confirmFinalizedBoth(signature: string, lastValidBlockHeight: number): Promise<RawTxResponse> {
  const started = Date.now();
  const deadline = started + 180_000;
  let everSeen = false;
  while (Date.now() < deadline) {
    const [s1, s2] = await Promise.all([
      readOnlyRpc(PUBLIC_ENDPOINTS[0], "getSignatureStatuses", [[signature], { searchTransactionHistory: true }]) as Promise<{
        value: Array<{ confirmationStatus: string | null; err: unknown; slot: number } | null>;
      }>,
      readOnlyRpc(PUBLIC_ENDPOINTS[1], "getSignatureStatuses", [[signature], { searchTransactionHistory: true }]) as Promise<{
        value: Array<{ confirmationStatus: string | null; err: unknown; slot: number } | null>;
      }>,
    ]);
    const st1 = s1.value[0];
    const st2 = s2.value[0];
    if (st1 || st2) everSeen = true;
    if (st1?.err || st2?.err) {
      throw new Error(`Transaction ${signature} failed on chain: ${JSON.stringify(st1?.err ?? st2?.err)}`);
    }
    if (st1?.confirmationStatus === "finalized" && st2?.confirmationStatus === "finalized") {
      const tx = await fetchFinalizedTx(signature);
      if (tx) return tx;
    }
    if (!everSeen && Date.now() - started > 15_000) {
      const [bh1, bh2] = await Promise.all([
        readOnlyRpc(PUBLIC_ENDPOINTS[0], "getBlockHeight", [{ commitment: "confirmed" }]) as Promise<number>,
        readOnlyRpc(PUBLIC_ENDPOINTS[1], "getBlockHeight", [{ commitment: "confirmed" }]) as Promise<number>,
      ]);
      // Use the lower of the two endpoints so a node reporting slot as blockHeight cannot trigger false expiry.
      if (Math.min(bh1, bh2) > lastValidBlockHeight + 5) {
        const [r1, r2] = await Promise.all([
          readOnlyRpc(PUBLIC_ENDPOINTS[0], "getSignatureStatuses", [
            [signature],
            { searchTransactionHistory: true },
          ]) as Promise<{ value: Array<{ confirmationStatus: string | null; err: unknown } | null> }>,
          readOnlyRpc(PUBLIC_ENDPOINTS[1], "getSignatureStatuses", [
            [signature],
            { searchTransactionHistory: true },
          ]) as Promise<{ value: Array<{ confirmationStatus: string | null; err: unknown } | null> }>,
        ]);
        if (!r1.value[0] && !r2.value[0]) throw new Error(`TX_EXPIRED:${signature}`);
      }
    }
    await pause(3_000);
  }
  throw new Error(`Confirmation timeout waiting for finalized on both public endpoints: ${signature}`);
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
  const vr = await rpc.readVerified(keys, { commitment: "finalized" });
  if (!vr.read.match) throw new Error("Two-endpoint finalized balance read mismatch");
  const [rigAcc, rigUsdcAcc, vaultAcc, vaultUsdcAcc, v1Acc, v2Acc, agentAcc] = vr.accounts;
  return {
    rigLamports: rigAcc?.lamports ?? "0",
    rigUsdcRaw: tokenAccountAmount(rigUsdcAcc ?? null),
    vaultLamports: vaultAcc?.lamports ?? "0",
    vaultUsdcRaw: tokenAccountAmount(vaultUsdcAcc ?? null),
    voter1Lamports: v1Acc?.lamports ?? "0",
    voter2Lamports: v2Acc?.lamports ?? "0",
    agentLamports: agentAcc?.lamports ?? "0",
    slots: vr.read.accounts.map((a) => a.slot),
  };
}

function assertRehearsalSquadron(snapshot: SquadronSnapshot): void {
  if (snapshot.multisig !== REHEARSAL.multisig) throw new Error(`Unexpected multisig ${snapshot.multisig}`);
  if (snapshot.threshold !== REHEARSAL.threshold) throw new Error(`Expected threshold 2, got ${snapshot.threshold}`);
  if (snapshot.timeLockSec !== REHEARSAL.timeLockSec) throw new Error(`Expected timeLock 60, got ${snapshot.timeLockSec}`);
  if (snapshot.configAuthority !== null) throw new Error("Expected autonomous multisig");
  const vault0 = snapshot.vaults.find((v) => v.index === 0)?.address;
  if (vault0 !== REHEARSAL.vault) throw new Error(`Expected vault 0 ${REHEARSAL.vault}, got ${String(vault0)}`);
  const byKey = new Map(snapshot.members.map((m) => [m.key, m]));
  for (const voter of [REHEARSAL.voter1, REHEARSAL.voter2]) {
    const m = byKey.get(voter);
    if (!m || !m.initiate || !m.vote || !m.execute) throw new Error(`Voter ${voter} missing full permissions`);
  }
  const agent = byKey.get(REHEARSAL.agent);
  if (!agent || !agent.initiate || agent.vote || agent.execute) {
    throw new Error(`Rehearsal agent ${REHEARSAL.agent} is not Initiate-only`);
  }
}

function swapDecoderRegistry() {
  return createDecoderRegistry().register(JUPITER_AGGREGATOR_PROGRAM_ID, decodeSwapInstruction);
}

function swapDecodeContext() {
  const vaultWsolAta = associatedTokenAddress(REHEARSAL.vault, WSOL_MINT, TOKEN_PROGRAM);
  return {
    assets: new Map<Address, AssetRef>([
      [USDC_MINT, USDC_ASSET],
      [WSOL_MINT, WSOL_ASSET],
    ]),
    tokenAccounts: new Map<Address, AssetRef>([
      [REHEARSAL.vaultUsdcAta, USDC_ASSET],
      [vaultWsolAta, WSOL_ASSET],
    ]),
  };
}

function toWording(actions: readonly DecodedAction[]): WordingLineSet[] {
  return actions.map((action) => {
    const d: Description = describe(action);
    return { key: d.key, title: d.title, lines: [...d.lines] };
  });
}

function compileVaultMessageBytes(
  plan: InnerPlan,
  vault: Address,
  tables: readonly AddressLookupTableAccount[],
): Uint8Array {
  // Match Squads v4's transactionMessageToMultisigTransactionMessageBytes:
  // unlike top-level Solana v0 messages, invoked program IDs may load from lookup tables.
  const meta = new Map<Address, { signer: boolean; writable: boolean }>();
  const entry = (key: Address) => {
    let m = meta.get(key);
    if (!m) {
      m = { signer: false, writable: false };
      meta.set(key, m);
    }
    return m;
  };
  const payer = entry(vault);
  payer.signer = true;
  payer.writable = true;
  for (const ix of plan.instructions) {
    entry(ix.programId);
    for (const k of ix.keys) {
      const m = entry(k.pubkey);
      m.signer ||= k.isSigner;
      m.writable ||= k.isWritable;
    }
  }
  const lookups: Array<{ accountKey: Address; writableIndexes: number[]; readonlyIndexes: number[] }> = [];
  const loadedWritable: Address[] = [];
  const loadedReadonly: Address[] = [];
  for (const table of tables) {
    const addresses = table.state.addresses.map((a) => a.toBase58());
    const drain = (writable: boolean): [number[], Address[]] => {
      const indexes: number[] = [];
      const keys: Address[] = [];
      for (const [key, m] of [...meta.entries()]) {
        if (m.signer || m.writable !== writable) continue;
        const at = addresses.indexOf(key);
        if (at < 0 || at > 255) continue;
        indexes.push(at);
        keys.push(key);
        meta.delete(key);
      }
      return [indexes, keys];
    };
    const [writableIndexes, w] = drain(true);
    const [readonlyIndexes, r] = drain(false);
    if (writableIndexes.length === 0 && readonlyIndexes.length === 0) continue;
    lookups.push({ accountKey: table.key.toBase58(), writableIndexes, readonlyIndexes });
    loadedWritable.push(...w);
    loadedReadonly.push(...r);
  }
  const all = [...meta.entries()];
  const pick = (signer: boolean, writable: boolean) =>
    all.filter(([, m]) => m.signer === signer && m.writable === writable).map(([k]) => k);
  const writableSigners = pick(true, true);
  const readonlySigners = pick(true, false);
  const writableNonSigners = pick(false, true);
  const readonlyNonSigners = pick(false, false);
  const accountKeys = [...writableSigners, ...readonlySigners, ...writableNonSigners, ...readonlyNonSigners];
  const resolvedKeys = [...accountKeys, ...loadedWritable, ...loadedReadonly];
  const indexOf = (key: Address) => {
    const at = resolvedKeys.indexOf(key);
    if (at < 0) throw new Error(`Key ${key} missing from compiled vault message`);
    return at;
  };
  return encodeVaultMessage({
    numSigners: writableSigners.length + readonlySigners.length,
    numWritableSigners: writableSigners.length,
    numWritableNonSigners: writableNonSigners.length,
    accountKeys,
    instructions: plan.instructions.map((ix) => ({
      programIdIndex: indexOf(ix.programId),
      accountIndexes: ix.keys.map((k) => indexOf(k.pubkey)),
      data: fromBase64(ix.dataB64),
    })),
    addressTableLookups: lookups,
  });
}

function summarizeVerify(result: TxCheckResult): VerifySummary {
  if (!result.ok) return { ok: false, refusal: result.refusal };
  return {
    ok: true,
    action: result.tx.action,
    purpose: result.tx.purpose,
    size: result.tx.size,
    version: result.tx.version,
    feePayer: result.tx.feePayer,
    signers: result.tx.signers,
    squadsInstructions: result.tx.squads.map((s) => s.name),
    preludePrograms: result.tx.prelude.map((p) => p.programId),
    computeBudget: result.tx.computeBudget,
  };
}

function messageSliceOfWire(wire: Uint8Array): Uint8Array {
  let count = 0;
  let shift = 0;
  let i = 0;
  for (;;) {
    const b = wire[i++];
    if (b === undefined) throw new Error("Empty serialized transaction");
    count |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) break;
    shift += 7;
  }
  return wire.subarray(i + 64 * count);
}

function signCheckedBytes(checkedBytes: Uint8Array, signer: Keypair): { signedBytes: Uint8Array; signedB64: string; signature: string } {
  const tx = VersionedTransaction.deserialize(checkedBytes);
  tx.sign([signer]);
  const signedBytes = tx.serialize();
  const a = messageSliceOfWire(checkedBytes);
  const b = messageSliceOfWire(signedBytes);
  if (a.length !== b.length || a.some((x, idx) => x !== b[idx])) {
    throw new Error("Signed transaction message differs from verified bytes");
  }
  const sig0 = tx.signatures[0];
  if (!sig0 || sig0.length !== 64 || !sig0.some((x) => x !== 0)) {
    throw new Error("Fee payer signature missing");
  }
  return { signedBytes, signedB64: toBase64(signedBytes), signature: encodeBase58(sig0) };
}

async function readVerifiedLookupTables(addresses: readonly Address[], commitment: "confirmed" | "finalized" = "finalized"): Promise<AddressLookupTableAccount[]> {
  if (addresses.length === 0) return [];
  const vr = await rpc.readVerified([...addresses], { commitment });
  if (!vr.read.match) throw new Error("Two-endpoint lookup-table readVerified mismatch");
  return addresses.map((addr, idx) => signingLookupTable(vr.accounts[idx], addr));
}

interface SigningCheckFull {
  summary: SigningCheckSummary;
  transactionAccount: Uint8Array;
  payloadHash: string;
  executableAt?: number;
  clock: Clock;
  readVerified: VerifiedRead;
}

async function runSigningChecks(index: U64): Promise<SigningCheckFull> {
  const i = BigInt(index);
  const propPda = proposalPda(REHEARSAL.multisig, i);
  const txPda = transactionPda(REHEARSAL.multisig, i);
  const res = await rpc.readVerified([REHEARSAL.multisig, propPda, txPda], { commitment: "finalized" });
  if (!res.read.match) throw new Error("Signing check STOP: two-endpoint readVerified mismatch");
  const [mInfo, pInfo, tInfo] = res.accounts;
  if (!mInfo || !pInfo || !tInfo) throw new Error("Signing check STOP: missing multisig, proposal, or transaction account");

  const minContextSlot = Math.min(...res.read.accounts.map((a) => a.slot));
  const tBytes = fromBase64(tInfo.dataB64);
  const tx = decodeTransactionAccount(tBytes);
  if (tx.kind !== "vault" || tx.multisig !== REHEARSAL.multisig || tx.index !== i) {
    throw new Error("Signing check STOP: transaction account identity mismatch");
  }
  const snapshot = squadronSnapshot(mInfo, [], [0], [REHEARSAL.agent]);
  const p = decodeSquadsAccount(pInfo, "Proposal");
  if (p.multisig.toBase58() !== REHEARSAL.multisig || p.transactionIndex.toString() !== index) {
    throw new Error("Signing check STOP: proposal account identity mismatch");
  }
  const st = proposalStatus(p, snapshot, tx.kind);

  const lookups = tx.message.addressTableLookups.map((l) => l.accountKey);
  const tables = lookups.length > 0 ? await readVerifiedLookupTables(lookups, "finalized") : [];

  const decoded = decodeStoredMessage(tx.payload, {
    encoding: "compact",
    lookupTables: tables,
    context: swapDecodeContext(),
    registry: swapDecoderRegistry(),
  });
  if (decoded.actions.length === 0) throw new Error("Signing check STOP: decoded action list empty");
  if (decoded.flags.some((f) => f.code === "UNKNOWN_PROGRAM")) {
    throw new Error("Signing check STOP: stored swap decoded to UNKNOWN_PROGRAM");
  }
  if (!decoded.actions.some((a) => a.kind === "swap")) {
    throw new Error("Signing check STOP: stored message decoded without a swap action");
  }

  const clockRead = await rpc.readClock({ commitment: "finalized", minContextSlot });
  if (!clockRead.read.match || !clockRead.clock) {
    throw new Error("Signing check STOP: Clock disagreement between public endpoints");
  }

  const payloadHash = sha256Hex(tx.payload);
  return {
    summary: {
      endpoints: [res.read.endpoints[0]!, res.read.endpoints[1]!],
      slot: Math.max(...res.read.accounts.map((a) => a.slot)),
      minContextSlot,
      proposalPda: propPda,
      transactionPda: txPda,
      status: st.status,
      approved: p.approved.map((k) => k.toBase58()),
      payloadHash,
      transactionAccountHash: sha256Hex(tBytes),
      lookupTables: { declared: lookups, validated: true, count: tables.length },
      clock: {
        match: clockRead.read.match,
        endpoints: [clockRead.read.endpoints[0]!, clockRead.read.endpoints[1]!],
        slots: clockRead.read.slots,
        clock: clockRead.clock,
      },
      actions: decoded.actions,
      flags: decoded.flags,
      wording: toWording(decoded.actions),
    },
    transactionAccount: tBytes,
    payloadHash,
    ...(st.executableAt !== undefined ? { executableAt: st.executableAt } : {}),
    clock: clockRead.clock,
    readVerified: res.read,
  };
}

function loadState(): RunState {
  if (existsSync(STATE_PATH)) {
    return JSON.parse(readFileSync(STATE_PATH, "utf8")) as RunState;
  }
  return {
    format: "opensquadron-swp01-v1",
    task: "SWP-01",
    network: "mainnet-beta",
    status: "INCOMPLETE",
    endpoints: [PUBLIC_ENDPOINTS[0], PUBLIC_ENDPOINTS[1]],
    jupiterHost: KEYLESS_JUPITER_HOST,
    jupiterRequestsUsed: 0,
    gateSource,
    multisig: REHEARSAL.multisig,
    vault: REHEARSAL.vault,
    vaultUsdcAta: REHEARSAL.vaultUsdcAta,
    members: { voter1: REHEARSAL.voter1, voter2: REHEARSAL.voter2, agent: REHEARSAL.agent },
    rig: REHEARSAL.rig,
    proposerKeyNote:
      "On-chain rehearsal multisig 87FSQbixxUHcahHJpS6sumK1g7FTbzsNKtQRQtmPFyqt holds demo-agent.json (GiybMdc1ctf1tzJKR54HBb5MWcpwsPCmYcCfgFwDP7Wa) as its Initiate-only proposer per proof/rig.json and proof/ven02.json (test-agent.json is R2's Initiate-only member).",
    caps: {
      rigMaxSolLamports: CAPS.rigMaxSolLamports.toString(),
      rigMaxUsdcRaw: CAPS.rigMaxUsdcRaw.toString(),
      swapUsdcRaw: CAPS.swapUsdcRaw.toString(),
      maxSlippageBps: CAPS.maxSlippageBps,
      maxSimBelowQuoteBps: CAPS.maxSimBelowQuoteBps,
      maxValueLostUsdcRaw: CAPS.maxValueLostUsdcRaw.toString(),
      maxPriorityFeeLamports: CAPS.maxPriorityFeeLamports.toString(),
    },
    attributedRigOutflowLamports: "0",
    steps: {},
    startedAt: new Date().toISOString(),
  };
}

const state = loadState();
const persist = (): string => saveJson(STATE_PATH, state);

const jupiterClient = createJupiterClient({
  policy: swapPolicy,
  minIntervalMs: CAPS.minJupiterIntervalMs,
  maxRequests: Math.max(1, CAPS.maxJupiterRequests - state.jupiterRequestsUsed),
});

function syncJupiterCount(): void {
  state.jupiterRequestsUsed = Math.max(state.jupiterRequestsUsed, jupiterClient.requestCount());
}

function checkRigCap(nextMaxLamports: bigint): void {
  if (nextMaxLamports < 0n) throw new Error("Negative rig outflow bound");
  const projected = BigInt(state.attributedRigOutflowLamports) + nextMaxLamports;
  if (projected > CAPS.rigMaxSolLamports) {
    throw new Error(
      `RIG_CAP_EXCEEDED: projected net rig outflow ${projected} lamports exceeds cap ${CAPS.rigMaxSolLamports}`,
    );
  }
}

async function finalizePending(tx: RawTxResponse): Promise<StepRecord> {
  const pending = state.pending;
  if (!pending) throw new Error("No pending transaction to finalize");
  if (tx.meta.err) {
    throw new Error(`Pending tx ${pending.label} failed on chain: ${JSON.stringify(tx.meta.err)}`);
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
    signature: pending.signature,
    programId: pending.programId,
    signer: pending.signer,
    expectedError: null,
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
    `${JSON.stringify({
      step: record.step,
      signature: record.signature,
      programId: record.programId,
      signer: record.signer,
      expectedError: null,
      slot: record.slot,
      at: new Date().toISOString(),
    })}\n`,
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
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (msg.startsWith("TX_EXPIRED:")) {
      console.log(`[resume] pending step ${p.label} expired without landing; clearing pending`);
      delete state.pending;
      if (p.label === "swap-create" && !state.steps["swap-create"]) delete state.swap;
      persist();
      return;
    }
    throw error;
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
  checkSwapSimOutput?: { quotedOutRaw: U64; frozenMinOutRaw: U64 };
  meta: PendingTx["meta"];
}): Promise<StepRecord> {
  if (state.steps[input.label]) return state.steps[input.label]!;
  if (state.pending) throw new Error(`Cannot send ${input.label}: pending ${state.pending.label} unresolved`);
  if (input.rigMaxDebitLamports && input.rigMaxDebitLamports > 0n) {
    checkRigCap(input.rigMaxDebitLamports);
  }
  const balancesBefore = await readBalances();

  const simAccounts = input.checkSwapSimOutput ? [REHEARSAL.vault, REHEARSAL.vaultUsdcAta] : undefined;
  const preSim = simAccounts ? await rpc.readVerified(simAccounts, { commitment: "confirmed" }) : null;
  if (preSim && !preSim.read.match) {
    throw new Error(`Two-endpoint pre-simulation balance mismatch for ${input.label}`);
  }

  const sim = await rpc.simulate(input.signedB64, {
    sigVerify: true,
    replaceRecentBlockhash: false,
    commitment: "confirmed",
    ...(simAccounts ? { accounts: simAccounts } : {}),
  });
  const simReceipt = saveReceipt(`sim-${input.label}`, {
    slot: sim.slot,
    err: sim.err,
    unitsConsumed: sim.unitsConsumed ?? null,
    logs: sim.logs,
    accounts: sim.accounts?.map((a) =>
      a ? { address: a.address, lamports: a.lamports, owner: a.owner, dataLen: fromBase64(a.dataB64).length } : null,
    ),
  });
  if (sim.err !== null) {
    throw new Error(`Simulation failed for ${input.label}: ${sim.err}`);
  }

  if (input.checkSwapSimOutput && preSim && sim.accounts && state.swap) {
    const preVaultLamports = BigInt(preSim.accounts[0]?.lamports ?? "0");
    const postVaultLamports = BigInt(sim.accounts[0]?.lamports ?? "0");
    const preUsdc = BigInt(tokenAccountAmount(preSim.accounts[1] ?? null));
    const postUsdc = BigInt(tokenAccountAmount(sim.accounts[1] ?? null));
    const simSolOut = postVaultLamports - preVaultLamports;
    const usdcDelta = postUsdc - preUsdc;
    if (usdcDelta !== -CAPS.swapUsdcRaw) {
      throw new Error(`Simulated execute USDC delta ${usdcDelta} != -${CAPS.swapUsdcRaw}`);
    }
    if (simSolOut <= 0n) {
      throw new Error(`Simulated execute SOL output non-positive: ${simSolOut}`);
    }
    const simCheck = assertSimulatedOutput({
      quotedOutRaw: input.checkSwapSimOutput.quotedOutRaw,
      frozenMinOutRaw: input.checkSwapSimOutput.frozenMinOutRaw,
      simulatedOutRaw: simSolOut,
      maxBelowQuoteBps: CAPS.maxSimBelowQuoteBps,
    });
    state.swap.preExecuteSimulation = {
      slot: sim.slot,
      unitsConsumed: sim.unitsConsumed ?? null,
      vaultLamportsBefore: preVaultLamports.toString(),
      vaultLamportsAfter: postVaultLamports.toString(),
      simulatedOutRaw: simSolOut.toString(),
      simulatedOutSol: rawToExact(simSolOut, 9),
      usdcDeltaRaw: usdcDelta.toString(),
      check: simCheck,
      receipt: simReceipt,
    };
    persist();
    console.log(
      `[sim-execute] OK: simOut=${simSolOut} (${rawToExact(simSolOut, 9)} SOL), belowQuoteBps=${simCheck.belowQuoteBps} <= ${CAPS.maxSimBelowQuoteBps}`,
    );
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
    state.pending.signature = sentSig;
    persist();
  }
  console.log(`[sent] ${input.label}: sig=${sentSig}`);
  const finalized = await confirmFinalizedBoth(sentSig, input.lastValidBlockHeight);
  return finalizePending(finalized);
}

async function runPreflight(): Promise<void> {
  const [mRes, balances, clockRead] = await Promise.all([
    rpc.readVerified([REHEARSAL.multisig], { commitment: "finalized" }),
    readBalances(),
    rpc.readClock({ commitment: "finalized" }),
  ]);
  if (!mRes.read.match || !mRes.accounts[0]) throw new Error("Failed verified read of rehearsal multisig");
  if (!clockRead.read.match || !clockRead.clock) throw new Error("Clock disagreement between public endpoints");

  const snapshot = squadronSnapshot(mRes.accounts[0], [], [0], [REHEARSAL.agent]);
  assertRehearsalSquadron(snapshot);

  // Verify local key files match expected public addresses without logging any key bytes.
  loadKeypair(KEY_FILES.rig, REHEARSAL.rig);
  loadKeypair(KEY_FILES.agent, REHEARSAL.agent);
  loadKeypair(KEY_FILES.voter1, REHEARSAL.voter1);
  loadKeypair(KEY_FILES.voter2, REHEARSAL.voter2);

  const nextIdx = (BigInt(snapshot.transactionIndex) + 1n).toString();
  const buildEnv: BuildEnv = {
    multisig: REHEARSAL.multisig,
    vault: REHEARSAL.vault,
    vaultIndex: 0,
    transactionIndex: nextIdx,
    transactionPda: transactionPda(REHEARSAL.multisig, BigInt(nextIdx)),
    ephemeralSigners: [],
    timeLockSec: snapshot.timeLockSec,
  };

  // Probe Jupiter live through our own @opensquadron/swap builder (read-only, zero sends).
  const built = await buildSwapPlan(
    { policy: swapPolicy, client: jupiterClient },
    {
      env: buildEnv,
      sell: USDC_ASSET,
      buy: SOL_ASSET,
      sellAmount: CAPS.swapUsdcRaw.toString(),
      maxSlippageBps: CAPS.maxSlippageBps,
    },
  );
  syncJupiterCount();

  // Simulate inner swap as vault (read-only) to verify <= 1% below quote before any live run.
  const tables = await readVerifiedLookupTables(built.plan.lookupTables, "confirmed");
  const vaultMessage = compileVaultMessageBytes(built.plan, REHEARSAL.vault, tables);
  const blockhash = await rpc.getLatestBlockhash({ commitment: "confirmed" });
  const envB64 = buildSimulationEnvelope({
    vault: REHEARSAL.vault,
    feePayer: REHEARSAL.voter1,
    message: vaultMessage,
    encoding: "compact",
    lookupTables: tables,
    prelude: { instructions: [], lookupTables: [], computeUnitLimit: 1_000_000, heapBytes: built.recommendedHeapBytes },
    blockhash: blockhash.blockhash,
  });
  const preSim = await rpc.readVerified([REHEARSAL.vault, REHEARSAL.vaultUsdcAta], { commitment: "confirmed" });
  if (!preSim.read.match) throw new Error("Preflight pre-simulation balance mismatch");
  const sim = await rpc.simulate(envB64, {
    sigVerify: false,
    replaceRecentBlockhash: true,
    accounts: [REHEARSAL.vault, REHEARSAL.vaultUsdcAta],
    commitment: "confirmed",
  });
  if (sim.err !== null || !sim.accounts) {
    throw new Error(`Preflight inner-as-vault simulation failed: ${sim.err ?? "no post-state"}`);
  }
  const simSolOut = BigInt(sim.accounts[0]?.lamports ?? "0") - BigInt(preSim.accounts[0]?.lamports ?? "0");
  const simUsdcDelta =
    BigInt(tokenAccountAmount(sim.accounts[1] ?? null)) - BigInt(tokenAccountAmount(preSim.accounts[1] ?? null));
  const simCheck = assertSimulatedOutput({
    quotedOutRaw: built.quotedOutRaw,
    frozenMinOutRaw: built.frozenMinOutRaw,
    simulatedOutRaw: simSolOut,
    maxBelowQuoteBps: CAPS.maxSimBelowQuoteBps,
  });

  const preflight = {
    checkedAt: new Date().toISOString(),
    endpoints: PUBLIC_ENDPOINTS,
    transactionIndex: snapshot.transactionIndex,
    threshold: snapshot.threshold,
    timeLockSec: snapshot.timeLockSec,
    members: snapshot.members.map((m) => ({
      key: m.key,
      initiate: m.initiate,
      vote: m.vote,
      execute: m.execute,
    })),
    balances,
    clock: clockRead.clock,
    sampleBuild: {
      attempt: built.attempt,
      dexLabels: built.dexLabels,
      dexProgramIds: built.dexProgramIds,
      lookupTables: built.plan.lookupTables,
      stripped: built.stripped,
      quotedOutRaw: built.quotedOutRaw,
      frozenMinOutRaw: built.frozenMinOutRaw,
      route: built.decoded.action.route,
      distinctAccounts: built.distinctAccounts,
      jupiterRequestsUsed: state.jupiterRequestsUsed,
    },
    innerSimulation: {
      slot: sim.slot,
      unitsConsumed: sim.unitsConsumed ?? null,
      simulatedOutRaw: simSolOut.toString(),
      usdcDeltaRaw: simUsdcDelta.toString(),
      check: simCheck,
    },
  };
  saveReceipt("preflight", preflight);
  console.log(JSON.stringify(preflight, null, 2));
}

async function runLive(): Promise<void> {
  mkdirSync(LIVE_DIR, { recursive: true });
  mkdirSync(PROOF_DIR, { recursive: true });
  mkdirSync(LOCK_DIR);
  try {
    state.status = "IN_PROGRESS";
    persist();

    const rigKp = loadKeypair(KEY_FILES.rig, REHEARSAL.rig);
    const agentKp = loadKeypair(KEY_FILES.agent, REHEARSAL.agent);
    const voter1Kp = loadKeypair(KEY_FILES.voter1, REHEARSAL.voter1);
    const voter2Kp = loadKeypair(KEY_FILES.voter2, REHEARSAL.voter2);

    await resolveAnyPending();

    if (!state.initialBalances) {
      const mRes = await rpc.readVerified([REHEARSAL.multisig], { commitment: "finalized" });
      if (!mRes.read.match || !mRes.accounts[0]) throw new Error("Verified read of rehearsal multisig failed");
      const snapshot = squadronSnapshot(mRes.accounts[0], [], [0], [REHEARSAL.agent]);
      assertRehearsalSquadron(snapshot);
      state.initialBalances = await readBalances();
      persist();
      console.log(
        `[init] rig=${state.initialBalances.rigLamports} lamports/${state.initialBalances.rigUsdcRaw} usdc, vault=${state.initialBalances.vaultLamports} lamports/${state.initialBalances.vaultUsdcRaw} usdc, agent=${state.initialBalances.agentLamports} lamports`,
      );
    }

    // Step 0: Top up rehearsal Initiate-only agent from rig ONLY if below 0.015 SOL.
    if (!state.steps["fund-agent"] && !state.steps["swap-create"]) {
      const bal = await readBalances();
      if (BigInt(bal.agentLamports) < AGENT_MIN_LAMPORTS) {
        const block = await rpc.getLatestBlockhash({ commitment: "confirmed" });
        const cuUnits = 5_000;
        const cuPrice = 10_000; // 50 lamports priority fee (<= 20,000 cap)
        const msg = new TransactionMessage({
          payerKey: rigKp.publicKey,
          recentBlockhash: block.blockhash,
          instructions: [
            ComputeBudgetProgram.setComputeUnitLimit({ units: cuUnits }),
            ComputeBudgetProgram.setComputeUnitPrice({ microLamports: cuPrice }),
            SystemProgram.transfer({
              fromPubkey: rigKp.publicKey,
              toPubkey: agentKp.publicKey,
              lamports: Number(AGENT_TOPUP_LAMPORTS),
            }),
          ],
        }).compileToV0Message();
        const unsignedBytes = new VersionedTransaction(msg).serialize();
        const signed = signCheckedBytes(unsignedBytes, rigKp);
        await simulateSendConfirm({
          label: "fund-agent",
          signedBytes: signed.signedBytes,
          signedB64: signed.signedB64,
          signature: signed.signature,
          programId: SYSTEM_PROGRAM_ID,
          signer: REHEARSAL.rig,
          lastValidBlockHeight: block.lastValidBlockHeight,
          rigMaxDebitLamports: AGENT_TOPUP_LAMPORTS + 25_000n,
          meta: {},
        });
      }
    }

    const builders = createSquadsWriteBuilders(rpc, undefined, {
      priorityFee: { floorMicroLamports: 10_000n, ceilingMicroLamports: 30_000n },
      maxPriorityFeeLamports: CAPS.builderPriorityFeeCapLamports,
    });

    // Step 1: Build swap InnerPlan through @opensquadron/swap, simulate as vault (refuse if > 1% below quote), create proposal with agent.
    if (!state.steps["swap-create"]) {
      const mRes = await rpc.readVerified([REHEARSAL.multisig], { commitment: "finalized" });
      if (!mRes.read.match || !mRes.accounts[0]) throw new Error("Verified read of multisig failed");
      const snapshot = squadronSnapshot(mRes.accounts[0], [], [0], [REHEARSAL.agent]);
      assertRehearsalSquadron(snapshot);
      const nextIdx = (BigInt(snapshot.transactionIndex) + 1n).toString();
      const txPda = transactionPda(REHEARSAL.multisig, BigInt(nextIdx));

      const built = await buildSwapPlan(
        { policy: swapPolicy, client: jupiterClient },
        {
          env: {
            multisig: REHEARSAL.multisig,
            vault: REHEARSAL.vault,
            vaultIndex: 0,
            transactionIndex: nextIdx,
            transactionPda: txPda,
            ephemeralSigners: [],
            timeLockSec: snapshot.timeLockSec,
          },
          sell: USDC_ASSET,
          buy: SOL_ASSET,
          sellAmount: CAPS.swapUsdcRaw.toString(),
          maxSlippageBps: CAPS.maxSlippageBps,
        },
      );
      syncJupiterCount();

      // Check quoted price impact <= 5% (0.05 USDC on 1 USDC).
      const priceImpactStr = String(built.quote.priceImpactPct ?? "0");
      if (Number(priceImpactStr) > 0.05) {
        throw new Error(`Price impact ${priceImpactStr} exceeds 0.05 USDC cap on 1 USDC swap`);
      }

      const quoteReceipt = saveReceipt("quote", built.quote);
      const swapIxReceipt = saveReceipt("swap-instructions", built.swapInstructions);

      // Pre-create simulation as vault: refuse to propose/send if simulated output > 1% below quote.
      const tables = await readVerifiedLookupTables(built.plan.lookupTables, "confirmed");
      const compactWithAlts = compileVaultMessageBytes(built.plan, REHEARSAL.vault, tables);
      const compactNoAlts = compileVaultMessageBytes(built.plan, REHEARSAL.vault, []);

      const simBlock = await rpc.getLatestBlockhash({ commitment: "confirmed" });
      const envB64 = buildSimulationEnvelope({
        vault: REHEARSAL.vault,
        feePayer: REHEARSAL.voter1,
        message: compactWithAlts,
        encoding: "compact",
        lookupTables: tables,
        prelude: { instructions: [], lookupTables: [], computeUnitLimit: 1_000_000, heapBytes: built.recommendedHeapBytes },
        blockhash: simBlock.blockhash,
      });
      const preSim = await rpc.readVerified([REHEARSAL.vault, REHEARSAL.vaultUsdcAta], { commitment: "confirmed" });
      if (!preSim.read.match) throw new Error("Pre-create simulation balance mismatch");
      const innerSim = await rpc.simulate(envB64, {
        sigVerify: false,
        replaceRecentBlockhash: true,
        accounts: [REHEARSAL.vault, REHEARSAL.vaultUsdcAta],
        commitment: "confirmed",
      });
      const innerSimReceipt = saveReceipt("sim-inner-as-vault", {
        slot: innerSim.slot,
        err: innerSim.err,
        unitsConsumed: innerSim.unitsConsumed ?? null,
        logs: innerSim.logs,
      });
      if (innerSim.err !== null || !innerSim.accounts) {
        throw new Error(`Inner-as-vault swap simulation failed: ${innerSim.err ?? "no post-state"}`);
      }
      const preVaultLamports = BigInt(preSim.accounts[0]?.lamports ?? "0");
      const postVaultLamports = BigInt(innerSim.accounts[0]?.lamports ?? "0");
      const simSolOut = postVaultLamports - preVaultLamports;
      const simUsdcDelta =
        BigInt(tokenAccountAmount(innerSim.accounts[1] ?? null)) - BigInt(tokenAccountAmount(preSim.accounts[1] ?? null));
      if (simUsdcDelta !== -CAPS.swapUsdcRaw) {
        throw new Error(`Inner simulation USDC delta ${simUsdcDelta} != -${CAPS.swapUsdcRaw}`);
      }
      const preCreateSimCheck = assertSimulatedOutput({
        quotedOutRaw: built.quotedOutRaw,
        frozenMinOutRaw: built.frozenMinOutRaw,
        simulatedOutRaw: simSolOut,
        maxBelowQuoteBps: CAPS.maxSimBelowQuoteBps,
      });
      console.log(
        `[sim-inner] OK: simOut=${simSolOut} (${rawToExact(simSolOut, 9)} SOL), belowQuoteBps=${preCreateSimCheck.belowQuoteBps} <= ${CAPS.maxSimBelowQuoteBps}`,
      );

      state.swap = {
        transactionIndex: nextIdx,
        attempt: built.attempt,
        attempts: built.attempts,
        sellMint: USDC_MINT,
        buyMint: "SOL",
        sellAmountRaw: CAPS.swapUsdcRaw.toString(),
        slippageBps: CAPS.maxSlippageBps,
        quotedOutRaw: built.quotedOutRaw,
        quotedOutSol: rawToExact(built.quotedOutRaw, 9),
        frozenMinOutRaw: built.frozenMinOutRaw,
        frozenMinOutSol: rawToExact(built.frozenMinOutRaw, 9),
        priceImpactPct: priceImpactStr,
        dexLabels: built.dexLabels,
        dexProgramIds: built.dexProgramIds,
        lookupTables: built.plan.lookupTables,
        strippedInstructions: built.stripped,
        decodedAction: built.plan.actions[0]!,
        wording: toWording(built.plan.actions),
        routePlan: built.quote.routePlan,
        plan: built.plan,
        quoteReceipt,
        swapIxReceipt,
        preCreateSimulation: {
          slot: innerSim.slot,
          unitsConsumed: innerSim.unitsConsumed ?? null,
          vaultLamportsBefore: preVaultLamports.toString(),
          vaultLamportsAfter: postVaultLamports.toString(),
          simulatedOutRaw: simSolOut.toString(),
          simulatedOutSol: rawToExact(simSolOut, 9),
          usdcDeltaRaw: simUsdcDelta.toString(),
          check: preCreateSimCheck,
          receipt: innerSimReceipt,
        },
      };
      persist();

      // Build createProposal via @opensquadron/squads (Initiate-only agent key).
      const preparedList = await builders.createProposal({
        multisig: REHEARSAL.multisig,
        creator: REHEARSAL.agent,
        rentPayer: REHEARSAL.agent,
        plan: built.plan,
        alsoApprove: false,
      });
      if (preparedList.length !== 1) {
        throw new Error(`Expected 1 inline createProposal transaction, got ${preparedList.length}`);
      }
      const prepared = preparedList[0]!;
      const candidates = [compactNoAlts, compactWithAlts];
      const lookupTableMap = Object.fromEntries(
        tables.map((t) => [t.key.toBase58(), t.state.addresses.map((a) => a.toBase58())]),
      );
      const verifyOpts = {
        maxPriorityFeeLamports: CAPS.maxPriorityFeeLamports,
        ...(tables.length > 0 ? { lookupTables: lookupTableMap } : {}),
      };
      let verified: { vp: TxCheckResult; po: TxCheckResult; bytes: Uint8Array } | null = null;
      const candidateErrors: string[] = [];
      for (const candidate of candidates) {
        const intent: SignIntent = {
          action: "vault.create",
          multisig: REHEARSAL.multisig,
          vaultIndex: 0,
          transactionIndex: nextIdx,
          payloadHash: sha256Hex(candidate),
        };
        const vp = verifyPrepared(prepared, REHEARSAL.agent, intent, verifyOpts);
        const po = checkProposalOnly(prepared, REHEARSAL.agent, intent, verifyOpts);
        if (vp.ok && po.ok) {
          verified = { vp, po, bytes: vp.tx.bytes };
          break;
        }
        candidateErrors.push(
          `vp=${vp.ok ? "ok" : `${vp.refusal.code}:${vp.refusal.detail}`} po=${po.ok ? "ok" : `${po.refusal.code}:${po.refusal.detail}`}`,
        );
      }
      if (!verified) {
        throw new Error(`verifyPrepared / checkProposalOnly refused agent swap-create: ${candidateErrors.join(" | ")}`);
      }

      const signed = signCheckedBytes(verified.bytes, agentKp);
      await simulateSendConfirm({
        label: "swap-create",
        signedBytes: signed.signedBytes,
        signedB64: signed.signedB64,
        signature: signed.signature,
        programId: SQUADS_PROGRAM_ID,
        signer: REHEARSAL.agent,
        lastValidBlockHeight: prepared.lastValidBlockHeight,
        meta: {
          verifyPrepared: summarizeVerify(verified.vp),
          proposalOnly: summarizeVerify(verified.po),
        },
      });
    }

    if (!state.swap) throw new Error("Missing swap record in state");
    const txIndex = state.swap.transactionIndex;

    // Step 2 & 3: Voter 1 and Voter 2 run full two-endpoint signing checks and approve.
    for (const [label, voterAddr, voterKp] of [
      ["swap-approve-1", REHEARSAL.voter1, voter1Kp],
      ["swap-approve-2", REHEARSAL.voter2, voter2Kp],
    ] as const) {
      if (state.steps[label]) continue;
      const sc = await runSigningChecks(txIndex);
      let prepared: PreparedTx | null = null;
      for (let voteTry = 0; voteTry < 5; voteTry++) {
        try {
          prepared = await builders.vote({
            multisig: REHEARSAL.multisig,
            index: txIndex,
            member: voterAddr,
            vote: "approve",
          });
          break;
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          if (voteTry < 4 && /3012|AccountNotInitialized|Simulation failed/i.test(msg)) {
            console.log(`[retry] ${label} transient RPC simulation lag (${msg}); waiting 3s`);
            await pause(3_000);
            continue;
          }
          throw error;
        }
      }
      if (!prepared) throw new Error(`Failed to prepare ${label}`);
      const intent: SignIntent = {
        action: "approve",
        multisig: REHEARSAL.multisig,
        vaultIndex: 0,
        transactionIndex: txIndex,
        payloadHash: sc.payloadHash,
      };
      const vp = verifyPrepared(prepared, voterAddr, intent, {
        transactionAccount: sc.transactionAccount,
        maxPriorityFeeLamports: CAPS.maxPriorityFeeLamports,
      });
      if (!vp.ok) {
        throw new Error(`verifyPrepared refused ${label}: ${vp.refusal.code}: ${vp.refusal.detail}`);
      }
      const signed = signCheckedBytes(vp.tx.bytes, voterKp);
      await simulateSendConfirm({
        label,
        signedBytes: signed.signedBytes,
        signedB64: signed.signedB64,
        signature: signed.signature,
        programId: SQUADS_PROGRAM_ID,
        signer: voterAddr,
        lastValidBlockHeight: prepared.lastValidBlockHeight,
        meta: {
          verifyPrepared: summarizeVerify(vp),
          signingChecks: sc.summary,
        },
      });
    }

    // Step 4: Wait for 60s time lock, re-check quote drift, simulate execute (refuse if > 1% below quote), execute.
    if (!state.steps["swap-execute"]) {
      for (;;) {
        const sc = await runSigningChecks(txIndex);
        if (sc.summary.status !== "approved") {
          throw new Error(`Expected approved status before execute, got ${sc.summary.status}`);
        }
        const releaseSec = sc.executableAt !== undefined ? Math.ceil(sc.executableAt / 1000) : 0;
        const remainingSec = releaseSec - sc.clock.unixTimestamp;
        if (remainingSec <= 0) break;
        const waitSec = Math.min(remainingSec + 2, 15);
        console.log(`[timelock] ${remainingSec}s remaining (chain=${sc.clock.unixTimestamp}, release=${releaseSec}); waiting ${waitSec}s`);
        await pause(waitSec * 1000);
      }

      // Quote-drift re-check against frozen minimum right before execute.
      const driftRecheck = await recheckProposalQuoteDrift(
        { client: jupiterClient, policy: swapPolicy },
        {
          taker: state.vault,
          sellMint: USDC_MINT,
          buyMint: "SOL",
          sellAmountRaw: state.swap.sellAmountRaw,
          frozenMinOutRaw: state.swap.frozenMinOutRaw,
          originalQuotedOutRaw: state.swap.quotedOutRaw,
          slippageBps: state.swap.slippageBps,
          buyDecimals: 9,
          onlyDirectRoutes: state.swap.attempt !== "routed",
        },
      );
      syncJupiterCount();
      const freshQuoteReceipt = saveReceipt("quote-pre-execute-recheck", driftRecheck.freshQuote);
      state.swap.preExecuteDriftCheck = {
        checkedAt: new Date().toISOString(),
        routeLabels: driftRecheck.routeLabels,
        drift: driftRecheck.drift,
        freshQuoteReceipt,
      };
      persist();
      console.log(
        `[drift-recheck] status=${driftRecheck.drift.status} freshOut=${driftRecheck.drift.freshOutRaw} frozenMin=${state.swap.frozenMinOutRaw} headroomBps=${driftRecheck.drift.headroomBps}`,
      );

      // Build execute via @opensquadron/squads (wait if on-chain clock still needs 1-2s).
      let prepared: PreparedTx | null = null;
      let scFinal: SigningCheckFull | null = null;
      for (let attempt = 0; attempt < 10; attempt++) {
        scFinal = await runSigningChecks(txIndex);
        try {
          prepared = await builders.execute({
            multisig: REHEARSAL.multisig,
            index: txIndex,
            member: REHEARSAL.voter1,
          });
          break;
        } catch (error) {
          if (error instanceof TimeLockNotReleased) {
            console.log(`[timelock] builder reported TimeLockNotReleased (release=${error.releaseTimestamp}); waiting 5s`);
            await pause(5_000);
            continue;
          }
          const msg = error instanceof Error ? error.message : String(error);
          if (attempt < 9 && /6019|6005|TimeLockNotReleased|InvalidProposalStatus/i.test(msg)) {
            console.log(`[timelock] transient execute simulation lag (${msg}); waiting 4s`);
            await pause(4_000);
            continue;
          }
          throw error;
        }
      }
      if (!prepared || !scFinal) throw new Error("Failed to build execute transaction after time lock");

      const intent: SignIntent = {
        action: "execute",
        multisig: REHEARSAL.multisig,
        vaultIndex: 0,
        transactionIndex: txIndex,
        payloadHash: scFinal.payloadHash,
      };
      const vp = verifyPrepared(prepared, REHEARSAL.voter1, intent, {
        transactionAccount: scFinal.transactionAccount,
        maxPriorityFeeLamports: CAPS.maxPriorityFeeLamports,
      });
      if (!vp.ok) {
        throw new Error(`verifyPrepared refused swap-execute: ${vp.refusal.code}: ${vp.refusal.detail}`);
      }
      const signed = signCheckedBytes(vp.tx.bytes, voter1Kp);
      await simulateSendConfirm({
        label: "swap-execute",
        signedBytes: signed.signedBytes,
        signedB64: signed.signedB64,
        signature: signed.signature,
        programId: SQUADS_PROGRAM_ID,
        signer: REHEARSAL.voter1,
        lastValidBlockHeight: prepared.lastValidBlockHeight,
        checkSwapSimOutput: {
          quotedOutRaw: state.swap.quotedOutRaw,
          frozenMinOutRaw: state.swap.frozenMinOutRaw,
        },
        meta: {
          verifyPrepared: summarizeVerify(vp),
          signingChecks: scFinal.summary,
        },
      });
    }

    // Finalize proof
    const finalBalances = await readBalances();
    state.finalBalances = finalBalances;
    state.status = "PASS";
    state.finishedAt = new Date().toISOString();
    syncJupiterCount();
    const stateSha = persist();

    const execStep = state.steps["swap-execute"]!;
    const amountReceivedRaw = BigInt(execStep.balancesAfter.vaultLamports) - BigInt(execStep.balancesBefore.vaultLamports);
    const usdcSpentRaw = BigInt(execStep.balancesBefore.vaultUsdcRaw) - BigInt(execStep.balancesAfter.vaultUsdcRaw);
    const quotedOutRaw = BigInt(state.swap.quotedOutRaw);
    const frozenMinOutRaw = BigInt(state.swap.frozenMinOutRaw);
    const metFrozenMinimum = amountReceivedRaw >= frozenMinOutRaw;
    const withinOnePercentOfQuote = amountReceivedRaw * 10_000n >= quotedOutRaw * 9_900n;
    const rigOutflow = BigInt(state.attributedRigOutflowLamports);
    // Rig key never signs any USDC transfer in this task; track attributed rig USDC outflow explicitly.
    const attributedRigUsdcOutflow = 0n;

    // Estimate USDC-equivalent loss vs quoted output (exact integer ceil in micro-USDC).
    const shortfallLamports = quotedOutRaw > amountReceivedRaw ? quotedOutRaw - amountReceivedRaw : 0n;
    const shortfallMicroUsdc =
      shortfallLamports === 0n ? 0n : (shortfallLamports * CAPS.swapUsdcRaw + quotedOutRaw - 1n) / quotedOutRaw;

    const proof = {
      format: state.format,
      task: state.task,
      network: state.network,
      status: state.status,
      endpoints: state.endpoints,
      jupiterHost: state.jupiterHost,
      jupiterRequestsUsed: state.jupiterRequestsUsed,
      gateSource: state.gateSource,
      multisig: state.multisig,
      vault: state.vault,
      vaultUsdcAta: state.vaultUsdcAta,
      members: state.members,
      rig: state.rig,
      proposerKeyNote: state.proposerKeyNote,
      caps: state.caps,
      attributedRigOutflowLamports: state.attributedRigOutflowLamports,
      initialBalances: state.initialBalances,
      finalBalances,
      swap: {
        transactionIndex: state.swap.transactionIndex,
        attempt: state.swap.attempt,
        attempts: state.swap.attempts,
        route: state.swap.decodedAction.kind === "swap" ? state.swap.decodedAction.route : "",
        routePlan: state.swap.routePlan,
        dexLabels: state.swap.dexLabels,
        dexProgramIds: state.swap.dexProgramIds,
        lookupTables: state.swap.lookupTables,
        strippedInstructions: state.swap.strippedInstructions,
        sellMint: state.swap.sellMint,
        buyMint: state.swap.buyMint,
        sellAmountRaw: state.swap.sellAmountRaw,
        slippageBps: state.swap.slippageBps,
        quotedOutRaw: state.swap.quotedOutRaw,
        quotedOutSol: state.swap.quotedOutSol,
        frozenMinOutRaw: state.swap.frozenMinOutRaw,
        frozenMinOutSol: state.swap.frozenMinOutSol,
        amountReceivedRaw: amountReceivedRaw.toString(),
        amountReceivedSol: rawToExact(amountReceivedRaw, 9),
        usdcSpentRaw: usdcSpentRaw.toString(),
        estimatedShortfallVsQuoteUsdcRaw: shortfallMicroUsdc.toString(),
        metFrozenMinimum,
        withinOnePercentOfQuote,
        decodedAction: state.swap.decodedAction,
        wording: state.swap.wording,
        quoteReceipt: state.swap.quoteReceipt,
        swapIxReceipt: state.swap.swapIxReceipt,
        preCreateSimulation: state.swap.preCreateSimulation,
        preExecuteDriftCheck: state.swap.preExecuteDriftCheck,
        preExecuteSimulation: state.swap.preExecuteSimulation,
      },
      steps: state.steps,
      startedAt: state.startedAt,
      finishedAt: state.finishedAt,
      summary: {
        rigBefore: {
          lamports: state.initialBalances!.rigLamports,
          usdcRaw: state.initialBalances!.rigUsdcRaw,
        },
        rigAfter: {
          lamports: finalBalances.rigLamports,
          usdcRaw: finalBalances.rigUsdcRaw,
        },
        attributedRigOutflowLamports: state.attributedRigOutflowLamports,
        vaultBefore: {
          lamports: state.initialBalances!.vaultLamports,
          usdcRaw: state.initialBalances!.vaultUsdcRaw,
        },
        vaultAfter: {
          lamports: finalBalances.vaultLamports,
          usdcRaw: finalBalances.vaultUsdcRaw,
        },
        vaultDelta: {
          solReceivedLamports: amountReceivedRaw.toString(),
          solReceivedExact: rawToExact(amountReceivedRaw, 9),
          usdcDeltaRaw: (-usdcSpentRaw).toString(),
        },
        leftWhereAtEnd: {
          rigLamports: finalBalances.rigLamports,
          rigUsdcRaw: finalBalances.rigUsdcRaw,
          vaultLamports: finalBalances.vaultLamports,
          vaultUsdcRaw: finalBalances.vaultUsdcRaw,
          voter1Lamports: finalBalances.voter1Lamports,
          voter2Lamports: finalBalances.voter2Lamports,
          agentLamports: finalBalances.agentLamports,
        },
        acceptance: {
          swapBuiltByPackage: true,
          dexAllowListVerified: true,
          computeBudgetAndTipsStripped: true,
          lookupTablesCarried: state.swap.lookupTables.length > 0,
          simulatedOutputWithinOnePercent: state.swap.preExecuteSimulation?.check.ok === true,
          executedOnRehearsalVault: true,
          exactOneUsdcSpent: usdcSpentRaw === CAPS.swapUsdcRaw,
          outputStayedInVault: amountReceivedRaw > 0n,
          metFrozenMinimum,
          rigCapsRespected: rigOutflow <= CAPS.rigMaxSolLamports && attributedRigUsdcOutflow <= CAPS.rigMaxUsdcRaw,
          valueLossWithinCap: shortfallMicroUsdc <= CAPS.maxValueLostUsdcRaw,
        },
      },
      stateReceipt: { path: STATE_PATH, sha256: stateSha },
    };

    saveJson(PROOF_PATH, proof);
    console.log(`[PASS] Wrote ${PROOF_PATH}`);
    console.log(JSON.stringify(proof.summary, null, 2));
  } catch (error) {
    state.status = "FAIL";
    state.failure = {
      message: error instanceof Error ? error.message : String(error),
      at: new Date().toISOString(),
    };
    syncJupiterCount();
    persist();
    throw error;
  } finally {
    try {
      rmdirSync(LOCK_DIR);
    } catch {
      // Lock directory already removed.
    }
  }
}

const cmd = process.argv[2] ?? "preflight";
if (cmd === "preflight") {
  await runPreflight();
} else if (cmd === "run") {
  await runLive();
} else {
  console.error("Usage: node packages/swap/live/run.ts <preflight|run>");
  process.exit(1);
}
