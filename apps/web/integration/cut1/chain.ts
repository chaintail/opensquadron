/**
 * Direct two-endpoint Solana RPC helpers for Cut 1 integration verification:
 * - Ground-truth chain reads (multisig, members, vault SOL + USDC, proposals, Jupiter positions & quote)
 * - Pre-flight & post-flight two-endpoint verification (`readVerified`)
 * - Keeper settlement polling and on-chain proposal / transaction account reads
 *
 * Cloudflare Access headers are attached ONLY to requests matching `baseOrigin` (e.g., `/v1/rpc`),
 * never to third-party RPC hosts.
 */
import type {
  AccountInfo,
  Address,
  DecodedAction,
  Exact,
  HedgeRequest,
  PerpMarket,
  PerpPosition,
  PerpQuote,
  ProposalView,
  RpcTransaction,
  SettlementBaseline,
  SettlementV14,
  Sig,
  SquadronSnapshot,
  U64,
  VaultTxRef,
} from "@opensquadron/contracts";
import {
  calculateHedgeNotional,
  calculateLeverage,
  compare,
  divide,
  fromRaw,
  multiply,
  planHedge,
} from "@opensquadron/risk";
import { associatedTokenAddress, SolanaRpc, TOKEN_PROGRAM } from "@opensquadron/solana";
import { decodeSquadsAccount, loadProposals, loadSquadron, proposalPda, transactionPda } from "@opensquadron/squads";
import { SQUADS_PROGRAM_ID, squadsInstructionName } from "@opensquadron/txcheck";
import {
  captureSettlementBaseline,
  createJupiterReader,
  settlement as jupiterSettlement,
} from "@opensquadron/venue-jupiter";
import {
  assertNoForeignInFlightProposals,
  assertNoUnexpectedOpenPositions,
  assertPreflightBalances,
  assertRehearsalSnapshot,
  assertRunSpendWithinCaps,
  formatLamportsToSol,
  formatRawUsdc,
} from "./caps.ts";
import type { BalanceLedger, SpendDelta } from "./caps.ts";
import { shouldAttachAccessHeaders, USDC_MINT } from "./config.ts";
import type { AccessHeaders, SpendCaps } from "./config.ts";
import { planStepResume } from "./journal.ts";
import type { CycleStepName, JournalRunRecord, JournalStep } from "./journal.ts";
import { isOracleStaleError, OracleStaleError, oracleAgeSec, withOracleStaleRetry } from "./read-checks.ts";
import type { OracleRetryOptions } from "./read-checks.ts";

export interface ChainGroundTruth {
  readonly endpoints: readonly [string, string];
  readonly snapshot: SquadronSnapshot;
  readonly vault: Address;
  readonly vaultUsdcAta: Address;
  readonly balances: BalanceLedger;
  readonly vaultSolExact: Exact;
  readonly vaultUsdcExact: Exact;
  readonly proposals: readonly ProposalView[];
  readonly positions: readonly PerpPosition[];
  readonly solMarket: PerpMarket;
  readonly plannedQuote: {
    readonly ratioPct: number;
    readonly sizeSol: Exact;
    readonly notionalUsd: Exact;
    readonly collateralUsd: Exact;
    readonly leverage: Exact;
    readonly request: HedgeRequest;
    readonly quote: PerpQuote;
  } | null;
  readonly observedAt: string;
}

export interface Cut1RpcPair {
  readonly paired: SolanaRpc;
  readonly endpoints: readonly [SolanaRpc, SolanaRpc];
}

export function createCut1EndpointPair(
  primary: string,
  secondary: string,
  accessHeaders: AccessHeaders | null,
  baseOrigin: string,
  options: { fetch?: typeof fetch } = {},
): Cut1RpcPair {
  const baseFetch = options.fetch ?? fetch;
  const customFetch: typeof fetch = (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (accessHeaders && shouldAttachAccessHeaders(url, baseOrigin)) {
      const headers = new Headers(init?.headers);
      headers.set("CF-Access-Client-Id", accessHeaders.clientId);
      headers.set("CF-Access-Client-Secret", accessHeaders.clientSecret);
      return baseFetch(input, { ...init, headers });
    }
    return baseFetch(input, init);
  };
  // Prefer the same-origin /v1/rpc proxy first for single-endpoint discovery queries (e.g.
  // getProgramAccounts), while readVerified always compares both independent endpoints byte for byte.
  const ordered: [string, string] = shouldAttachAccessHeaders(secondary, baseOrigin)
    ? [secondary, primary]
    : [primary, secondary];
  const rpcOpts = {
    commitment: "confirmed" as const,
    batchSize: 1,
    timeoutMs: 25_000,
    retries: 3,
    retryDelayMs: 600,
    fetch: customFetch,
  };
  return {
    paired: new SolanaRpc(ordered, rpcOpts),
    endpoints: [new SolanaRpc([ordered[0]], rpcOpts), new SolanaRpc([ordered[1]], rpcOpts)] as const,
  };
}

export function createCut1Rpc(
  primary: string,
  secondary: string,
  accessHeaders: AccessHeaders | null,
  baseOrigin: string,
): SolanaRpc {
  return createCut1EndpointPair(primary, secondary, accessHeaders, baseOrigin).paired;
}

function tokenAccountAmountRaw(info: AccountInfo | null): U64 {
  if (!info) return "0";
  const buf = Buffer.from(info.dataB64, "base64");
  if (buf.length < 72) throw new Error(`Invalid SPL token account data length ${buf.length}`);
  return buf.readBigUInt64LE(64).toString();
}

/** Reads vault SOL, vault USDC, and member SOL balances byte-for-byte from BOTH endpoints. */
export async function readVerifiedBalances(
  rpc: SolanaRpc,
  params: {
    readonly vault: Address;
    readonly member1: Address;
    readonly member2: Address;
    readonly rentPayer?: Address;
  },
): Promise<{ readonly balances: BalanceLedger; readonly endpoints: readonly [string, string] }> {
  const usdcAta = associatedTokenAddress(params.vault, USDC_MINT, TOKEN_PROGRAM);
  const addresses: Address[] = [params.vault, usdcAta, params.member1, params.member2];
  if (params.rentPayer) addresses.push(params.rentPayer);

  const verified = await rpc.readVerified(addresses, { commitment: "confirmed" });
  if (!verified.read.match) {
    throw new Error("Two-endpoint readVerified mismatch while reading rehearsal balances");
  }
  const [vaultInfo, usdcInfo, m1Info, m2Info, rentInfo] = verified.accounts;
  const slots = verified.read.accounts.map((a) => a.slot);
  const balances: BalanceLedger = {
    vaultLamports: vaultInfo?.lamports ?? "0",
    vaultUsdcRaw: tokenAccountAmountRaw(usdcInfo ?? null),
    member1Lamports: m1Info?.lamports ?? "0",
    member2Lamports: m2Info?.lamports ?? "0",
    ...(params.rentPayer ? { rentPayerAddress: params.rentPayer, rentPayerLamports: rentInfo?.lamports ?? "0" } : {}),
    slots,
    observedAt: new Date().toISOString(),
  };
  return {
    balances,
    endpoints: [verified.read.endpoints[0], verified.read.endpoints[1]],
  };
}

/** Computes the exact S20 planner quote for `heldSol` at `ratioPct` and 3x leverage cap. */
export async function computeExpectedPlannerQuote(
  rpc: SolanaRpc,
  heldSol: Exact,
  solMarket: PerpMarket,
  ratioPct: number,
  spotPriceUsd?: Exact,
): Promise<ChainGroundTruth["plannedQuote"]> {
  if (compare(heldSol, "0") <= 0) return null;
  const price = spotPriceUsd ?? solMarket.mark.value;
  const mark = solMarket.mark.value;
  const exposureUsd = multiply(heldSol, price);
  const theoreticalUsd = calculateHedgeNotional(exposureUsd, String(ratioPct));
  const sizeSol = divide(theoreticalUsd, mark, { places: 2, rounding: "halfEven" });
  if (compare(sizeSol, "0") <= 0) return null;
  const notionalUsd = divide(multiply(sizeSol, mark), "1", { places: 6, rounding: "halfEven" });
  const planned = planHedge(notionalUsd, "100", "3", solMarket, 50, 2);
  const collateralUsd = multiply(divide(planned.collateralUsd, "0.5", { places: 0, rounding: "ceil" }), "0.5");
  const request: HedgeRequest = { ...planned, collateralUsd };
  const leverage = calculateLeverage(notionalUsd, collateralUsd, { places: 2, rounding: "halfEven" });
  const jup = createJupiterReader();
  const quote = await jup.quote({ rpc, now: Date.now() }, request);
  return { ratioPct, sizeSol, notionalUsd, collateralUsd, leverage, request, quote };
}

/** Reads complete on-chain ground truth for the target squadron directly via two RPC endpoints. */
export async function readChainGroundTruth(
  rpc: SolanaRpc,
  params: {
    readonly multisig: Address;
    readonly member1: Address;
    readonly member2: Address;
    readonly rentPayer?: Address;
    readonly ratioPct: number;
    readonly spotPriceUsd?: Exact;
  },
): Promise<ChainGroundTruth> {
  const snapshot = await loadSquadron(rpc, params.multisig);
  const vault = snapshot.vaults.find((v) => v.index === 0)?.address;
  if (!vault) throw new Error(`Squadron ${params.multisig} has no vault 0`);
  const vaultUsdcAta = associatedTokenAddress(vault, USDC_MINT, TOKEN_PROGRAM);

  const marketsRead = createJupiterReader().markets({ rpc, now: Date.now() });
  // A stale oracle (thrown by the Jupiter reader) is rethrown with the oracle age this same read exposed.
  const withOracleAge = async (e: unknown): Promise<never> => {
    if (!isOracleStaleError(e)) throw e;
    const sol = (await marketsRead.catch(() => null))?.find((m) => m.symbol === "SOL");
    throw new OracleStaleError(sol ? oracleAgeSec(sol, Date.now()) : null);
  };
  const [{ balances, endpoints }, proposals, markets, positions] = await Promise.all([
    readVerifiedBalances(rpc, {
      vault,
      member1: params.member1,
      member2: params.member2,
      ...(params.rentPayer ? { rentPayer: params.rentPayer } : {}),
    }),
    loadProposals(rpc, params.multisig, { limit: 25 }),
    marketsRead,
    createJupiterReader().positions({ rpc, now: Date.now() }, vault),
  ]).catch(withOracleAge);

  const solMarket = markets.find((m) => m.symbol === "SOL");
  if (!solMarket) throw new Error("Jupiter Perps SOL market not found on chain");

  const vaultSolExact = fromRaw(balances.vaultLamports, 9);
  const vaultUsdcExact = fromRaw(balances.vaultUsdcRaw, 6);
  const plannedQuote = await computeExpectedPlannerQuote(
    rpc,
    vaultSolExact,
    solMarket,
    params.ratioPct,
    params.spotPriceUsd,
  ).catch(withOracleAge);

  return {
    endpoints,
    snapshot,
    vault,
    vaultUsdcAta,
    balances,
    vaultSolExact,
    vaultUsdcExact,
    proposals,
    positions,
    solMarket,
    plannedQuote,
    observedAt: new Date().toISOString(),
  };
}

/** Reads a VaultTransaction account byte-for-byte from BOTH endpoints for independent wallet verification. */
export async function readVerifiedTransactionAccount(
  rpc: SolanaRpc,
  multisig: Address,
  index: U64,
): Promise<{
  readonly transactionAccount: Uint8Array;
  readonly proposalExists: boolean;
  readonly endpoints: readonly [string, string];
}> {
  const txPda = transactionPda(multisig, index);
  const propPda = proposalPda(multisig, index);
  const res = await rpc.readVerified([multisig, propPda, txPda], { commitment: "confirmed" });
  if (!res.read.match) {
    throw new Error(`Two-endpoint readVerified mismatch for proposal #${index}`);
  }
  const txInfo = res.accounts[2];
  if (!txInfo) {
    throw new Error(`VaultTransaction account ${txPda} not found for proposal #${index}`);
  }
  return {
    transactionAccount: Uint8Array.from(Buffer.from(txInfo.dataB64, "base64")),
    proposalExists: res.accounts[1] !== null,
    endpoints: [res.read.endpoints[0], res.read.endpoints[1]],
  };
}

/** Runs strict two-endpoint pre-flight verification before any live signing step. */
export async function runLivePreflight(
  rpc: SolanaRpc,
  params: {
    readonly multisig: Address;
    readonly member1: Address;
    readonly member2: Address;
    readonly rentPayer: Address;
    readonly allowedJournalIndexes: ReadonlySet<U64>;
    readonly allowOpenPosition: boolean;
    readonly ratioPct: number;
  },
  options: OracleRetryOptions = {},
): Promise<ChainGroundTruth> {
  // Read-only: a stale oracle is re-read (bounded); nothing is signed or sent before this returns.
  const truth = await withOracleStaleRetry(() => readChainGroundTruth(rpc, params), options);
  assertRehearsalSnapshot(truth.snapshot, {
    multisig: params.multisig,
    member1: params.member1,
    member2: params.member2,
  });
  assertPreflightBalances(truth.balances, { skipVaultUsdcMin: params.allowOpenPosition });
  assertNoForeignInFlightProposals(truth.proposals, params.allowedJournalIndexes);
  assertNoUnexpectedOpenPositions(truth.positions, params.allowOpenPosition);
  return truth;
}

/** Runs strict two-endpoint post-flight verification after close fills and checks spend caps. */
export async function runLivePostflight(
  rpc: SolanaRpc,
  params: {
    readonly multisig: Address;
    readonly vault: Address;
    readonly member1: Address;
    readonly member2: Address;
    readonly rentPayer: Address;
    readonly initialBalances: BalanceLedger;
    readonly caps: SpendCaps;
  },
): Promise<{
  readonly balances: BalanceLedger;
  readonly spendDelta: SpendDelta;
  readonly positions: readonly PerpPosition[];
  readonly endpoints: readonly [string, string];
  readonly summary: string;
}> {
  const [{ balances, endpoints }, positions] = await Promise.all([
    readVerifiedBalances(rpc, {
      vault: params.vault,
      member1: params.member1,
      member2: params.member2,
      rentPayer: params.rentPayer,
    }),
    createJupiterReader().positions({ rpc, now: Date.now() }, params.vault),
  ]);
  if (positions.length !== 0) {
    throw new Error(`Post-flight failed: ${positions.length} open position(s) still remain on vault ${params.vault}`);
  }
  const spendDelta = assertRunSpendWithinCaps({
    before: params.initialBalances,
    current: balances,
    member1: params.member1,
    member2: params.member2,
    caps: params.caps,
    positionClosed: true,
  });
  const summary =
    `vaultSOL=${formatLamportsToSol(balances.vaultLamports)} vaultUSDC=${formatRawUsdc(balances.vaultUsdcRaw)} ` +
    `outflowLamports=${spendDelta.totalLamportsOutflow} netUsdcOutflowRaw=${spendDelta.vaultUsdcOutflowRaw}`;
  return { balances, spendDelta, positions, endpoints, summary };
}

/** Captures pre-execute settlement baseline for Jupiter keeper tracking. */
export async function captureKeeperBaseline(
  rpc: SolanaRpc,
  ref: VaultTxRef,
): Promise<SettlementBaseline> {
  return captureSettlementBaseline({ rpc, now: Date.now() }, ref);
}

/** Polls Jupiter keeper settlement & vault positions until filled, refunded, failed, or timed out. */
export async function waitForKeeperSettlement(
  rpc: SolanaRpc,
  params: {
    readonly multisig: Address;
    readonly vault: Address;
    readonly proposalIndex: U64;
    readonly executeSig: Sig;
    readonly action: Extract<DecodedAction, { kind: "perp.open" | "perp.close" }>;
    readonly baseline?: SettlementBaseline;
    readonly timeoutMs: number;
    readonly pollMs?: number;
  },
): Promise<{
  readonly settlement: SettlementV14;
  readonly positions: readonly PerpPosition[];
  readonly fillSig?: Sig;
}> {
  const pollMs = params.pollMs ?? 4_000;
  const deadline = Date.now() + params.timeoutMs;
  const jup = createJupiterReader();

  while (Date.now() < deadline) {
    const positions = await jup.positions({ rpc, now: Date.now() }, params.vault);
    const s = await jupiterSettlement(
      { rpc, now: Date.now() },
      {
        multisig: params.multisig,
        transactionIndex: params.proposalIndex,
        actions: [params.action],
      },
      params.executeSig,
      params.baseline ? { baseline: params.baseline } : undefined,
    );

    if (s.state === "filled") {
      const openFound = positions.some((p) => p.account === params.action.account);
      if (params.action.kind === "perp.open" && openFound) {
        return { settlement: s, positions, ...(s.fillSig ? { fillSig: s.fillSig } : {}) };
      }
      if (params.action.kind === "perp.close" && !openFound) {
        return { settlement: s, positions, ...(s.fillSig ? { fillSig: s.fillSig } : {}) };
      }
    } else if (s.state === "refunded") {
      throw new Error(`Jupiter keeper refunded request (${s.reason})${s.refundSig ? ` sig=${s.refundSig}` : ""}`);
    } else if (s.state === "failed" && !s.retryable) {
      throw new Error(`Jupiter keeper settlement failed: ${s.code}`);
    }

    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  throw new Error(`Timed out after ${params.timeoutMs}ms waiting for Jupiter keeper ${params.action.kind} fill`);
}

// ---- Two-endpoint resume reconciliation (FIX-SEND) ----

export const LEGACY_RETRY_MIN_AGE_MS = 5 * 60 * 1_000;

const APPROVE_STEPS = new Set<CycleStepName>([
  "open.approve1",
  "open.approve2",
  "close.approve1",
  "close.approve2",
]);

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function decodeBase58Bytes(value: string): Uint8Array | null {
  if (!value) return new Uint8Array();
  let n = 0n;
  for (const ch of value) {
    const d = BASE58_ALPHABET.indexOf(ch);
    if (d < 0) return null;
    n = n * 58n + BigInt(d);
  }
  const bytes: number[] = [];
  while (n > 0n) {
    bytes.push(Number(n & 0xffn));
    n >>= 8n;
  }
  for (const ch of value) {
    if (ch !== "1") break;
    bytes.push(0);
  }
  return Uint8Array.from(bytes.reverse());
}

/** True when a two-endpoint verified transaction contains a successful Squads `proposal_approve` for `(proposal, signer)`. */
export function isVerifiedApprovalTransaction(tx: RpcTransaction, propPda: Address, signer: Address): boolean {
  if (!tx.meta || tx.meta.err !== null) return false;
  const allKeys = [
    ...tx.transaction.message.accountKeys,
    ...(tx.meta.loadedAddresses?.writable ?? []),
    ...(tx.meta.loadedAddresses?.readonly ?? []),
  ];
  for (const ix of tx.transaction.message.instructions) {
    if (allKeys[ix.programIdIndex] !== SQUADS_PROGRAM_ID) continue;
    const raw = decodeBase58Bytes(ix.data);
    if (!raw || squadsInstructionName(raw) !== "proposal_approve") continue;
    const ixKeys = ix.accounts.map((idx) => allKeys[idx]);
    if (ixKeys.includes(propPda) && ixKeys.includes(signer)) return true;
  }
  return false;
}

export type TwoEndpointSigStatus =
  | { readonly state: "confirmed"; readonly slot: number }
  | { readonly state: "failed_on_chain"; readonly slot: number; readonly err: string }
  | { readonly state: "not_found" }
  | { readonly state: "ambiguous"; readonly detail: string };

export type TwoEndpointApprovalCheck =
  | { readonly state: "not_approved" }
  | { readonly state: "approved"; readonly signature: Sig; readonly slot: number }
  | { readonly state: "approved_tx_missing"; readonly detail: string }
  | { readonly state: "ambiguous"; readonly detail: string };

export interface ResumeChainClient {
  checkSignatureBothEndpoints(signature: Sig): Promise<TwoEndpointSigStatus>;
  checkBlockhashExpiredBothEndpoints(lastValidBlockHeight: number): Promise<
    | { readonly expired: true; readonly blockHeight: number }
    | { readonly expired: false; readonly detail: string }
  >;
  readChainTimeMsBothEndpoints(): Promise<
    | { readonly ok: true; readonly chainTimeMs: number }
    | { readonly ok: false; readonly detail: string }
  >;
  checkProposalApprovalBothEndpoints(params: {
    readonly multisig: Address;
    readonly proposalIndex: U64;
    readonly signer: Address;
    readonly candidateSignature?: Sig;
  }): Promise<TwoEndpointApprovalCheck>;
}

/** Builds a two-endpoint resume reconciliation client over a verified endpoint pair. */
export function createResumeChainClient(pair: Cut1RpcPair): ResumeChainClient {
  return {
    async checkSignatureBothEndpoints(signature: Sig): Promise<TwoEndpointSigStatus> {
      const [r0, r1] = await Promise.allSettled([
        pair.endpoints[0].getSignatureStatuses([signature]),
        pair.endpoints[1].getSignatureStatuses([signature]),
      ]);
      if (r0.status === "rejected" || r1.status === "rejected") {
        const msg = r0.status === "rejected" ? String(r0.reason) : String((r1 as PromiseRejectedResult).reason);
        return { state: "ambiguous", detail: `Endpoint error checking signature history: ${msg}` };
      }
      const s0 = r0.value[0] ?? null;
      const s1 = r1.value[0] ?? null;
      if (s0 === null && s1 === null) return { state: "not_found" };
      if (s0 === null || s1 === null) {
        return { state: "ambiguous", detail: "Signature found on only one of the two endpoints" };
      }
      if (s0.err !== null && s1.err !== null) {
        return { state: "failed_on_chain", slot: Math.min(s0.slot, s1.slot), err: s0.err };
      }
      if (
        s0.err === null &&
        s1.err === null &&
        (s0.confirmationStatus === "confirmed" || s0.confirmationStatus === "finalized") &&
        (s1.confirmationStatus === "confirmed" || s1.confirmationStatus === "finalized")
      ) {
        return { state: "confirmed", slot: Math.min(s0.slot, s1.slot) };
      }
      return { state: "ambiguous", detail: "Endpoints disagree or signature is not yet confirmed on both" };
    },

    async checkBlockhashExpiredBothEndpoints(lastValidBlockHeight: number) {
      const decision = await pair.paired.checkBlockhashExpiry(lastValidBlockHeight, { commitment: "confirmed" });
      if (decision.state === "expired") {
        return { expired: true as const, blockHeight: decision.blockHeight };
      }
      const detail =
        decision.state === "unknown"
          ? decision.detail
          : `blockHeight ${decision.blockHeight} <= lastValidBlockHeight ${lastValidBlockHeight}`;
      return { expired: false as const, detail };
    },

    async readChainTimeMsBothEndpoints() {
      try {
        const read = await pair.paired.readClock({ commitment: "confirmed" });
        if (!read.read.match || !read.clock) {
          return { ok: false as const, detail: "Clock sysvar disagreed across the two endpoints" };
        }
        return { ok: true as const, chainTimeMs: read.clock.unixTimestamp * 1000 };
      } catch (e) {
        return { ok: false as const, detail: e instanceof Error ? e.message : String(e) };
      }
    },

    async checkProposalApprovalBothEndpoints(params): Promise<TwoEndpointApprovalCheck> {
      const propPda = proposalPda(params.multisig, params.proposalIndex);
      let verified;
      try {
        verified = await pair.paired.readVerified([propPda], { commitment: "confirmed" });
      } catch (e) {
        return { state: "ambiguous", detail: e instanceof Error ? e.message : String(e) };
      }
      if (!verified.read.match) {
        return { state: "ambiguous", detail: `Two-endpoint readVerified mismatch for proposal #${params.proposalIndex}` };
      }
      const pInfo = verified.accounts[0];
      if (!pInfo) return { state: "not_approved" };
      const prop = decodeSquadsAccount(pInfo, "Proposal");
      if (!prop.approved.some((k) => k.toBase58() === params.signer)) {
        return { state: "not_approved" };
      }

      if (params.candidateSignature) {
        try {
          const txRes = await pair.paired.getTransactionVerified(params.candidateSignature, { commitment: "confirmed" });
          if (txRes.read.match && txRes.transaction && isVerifiedApprovalTransaction(txRes.transaction, propPda, params.signer)) {
            return { state: "approved", signature: params.candidateSignature, slot: txRes.transaction.slot };
          }
        } catch {
          // Fall through to proposal address history search.
        }
      }

      let history;
      try {
        history = await pair.paired.getSignaturesForAddressVerified(propPda, { commitment: "confirmed", limit: 50 });
      } catch (e) {
        return { state: "approved_tx_missing", detail: e instanceof Error ? e.message : String(e) };
      }
      if (!history.read.match) {
        return {
          state: "approved_tx_missing",
          detail: `Proposal #${params.proposalIndex} already has approval from ${params.signer}, but the two endpoints disagreed on proposal signature history`,
        };
      }
      for (const entry of history.signatures) {
        if (entry.err !== null) continue;
        try {
          const txRes = await pair.paired.getTransactionVerified(entry.signature, { commitment: "confirmed" });
          if (txRes.read.match && txRes.transaction && isVerifiedApprovalTransaction(txRes.transaction, propPda, params.signer)) {
            return { state: "approved", signature: entry.signature, slot: txRes.transaction.slot };
          }
        } catch {
          continue;
        }
      }
      return {
        state: "approved_tx_missing",
        detail: `Proposal #${params.proposalIndex} already has approval from ${params.signer} on both endpoints, but its confirming transaction could not be verified in history`,
      };
    },
  };
}

export type ReconcileOutcome =
  | { readonly action: "skip"; readonly step: JournalStep }
  | { readonly action: "execute" }
  | {
      readonly action: "confirmed";
      readonly signature: Sig;
      readonly slot: number;
      readonly proposalIndex: U64;
      readonly detail: string;
      readonly supersededSignature?: Sig;
    }
  | {
      readonly action: "retry";
      readonly supersededSignature: Sig;
      readonly reason: string;
    }
  | {
      readonly action: "stop";
      readonly code: "AMBIGUOUS_PENDING_STEP";
      readonly reason: string;
    };

/**
 * Reconciles a live step on resume against two independent endpoints:
 * - Already confirmed / skipped_bundled steps are skipped.
 * - On a resumed approve step, if the Proposal account on BOTH endpoints already carries the
 *   member's approval, marks the step confirmed with the verified transaction found, without sending.
 * - A `failed` step WITH a signature is retried ONLY after BOTH endpoints prove the signature is
 *   absent (with history search) AND either its recorded `lastValidBlockHeight` has passed on both
 *   endpoints OR (for legacy journals lacking `lastValidBlockHeight`) the step is strictly older
 *   than 5 minutes by both the journal's own timestamp and the verified chain Clock.
 * - Otherwise stops fail-closed with `AMBIGUOUS_PENDING_STEP`.
 */
export async function reconcileStepOnResume(params: {
  readonly run: JournalRunRecord;
  readonly stepName: CycleStepName;
  readonly stepKey: string;
  readonly resumed: boolean;
  readonly multisig: Address;
  readonly proposalIndex: U64;
  readonly signer: Address;
  readonly chain: ResumeChainClient;
  readonly nowMs?: number;
}): Promise<ReconcileOutcome> {
  const plan = planStepResume(params.run, params.stepKey);
  if (plan.action === "skip") {
    return { action: "skip", step: plan.step };
  }

  const isApprove = APPROVE_STEPS.has(params.stepName);
  const prev = plan.action === "reconcile" ? plan.step : params.run.steps[params.stepKey];
  const proposalIndex = prev?.proposalIndex ?? params.proposalIndex;

  if (params.resumed && isApprove) {
    const approval = await params.chain.checkProposalApprovalBothEndpoints({
      multisig: params.multisig,
      proposalIndex,
      signer: params.signer,
      ...(prev?.signature ? { candidateSignature: prev.signature } : {}),
    });
    if (approval.state === "approved") {
      return {
        action: "confirmed",
        signature: approval.signature,
        slot: approval.slot,
        proposalIndex,
        detail: `Proposal #${proposalIndex} already approved by ${params.signer} on both endpoints`,
        ...(prev?.signature && prev.signature !== approval.signature ? { supersededSignature: prev.signature } : {}),
      };
    }
    if (approval.state === "approved_tx_missing" || approval.state === "ambiguous") {
      return {
        action: "stop",
        code: "AMBIGUOUS_PENDING_STEP",
        reason: `Step ${params.stepKey}: ${approval.detail}`,
      };
    }
  }

  if (plan.action === "execute") {
    return { action: "execute" };
  }

  if (!prev?.signature) {
    return {
      action: "stop",
      code: "AMBIGUOUS_PENDING_STEP",
      reason: `Journal step ${params.stepKey} stopped in state "${prev?.status ?? "unknown"}" without a signature (proposal=#${proposalIndex}). Inspect chain state before resuming.`,
    };
  }

  const sigStatus = await params.chain.checkSignatureBothEndpoints(prev.signature);
  if (sigStatus.state === "confirmed") {
    return {
      action: "confirmed",
      signature: prev.signature,
      slot: sigStatus.slot,
      proposalIndex,
      detail: `Recorded signature ${prev.signature} confirmed on both endpoints`,
    };
  }

  if (prev.status !== "failed") {
    return {
      action: "stop",
      code: "AMBIGUOUS_PENDING_STEP",
      reason: `Journal step ${params.stepKey} crashed in state "${prev.status}" (sig=${prev.signature}, status=${sigStatus.state}, proposal=#${proposalIndex}). Inspect chain state before resuming.`,
    };
  }

  if (sigStatus.state !== "not_found") {
    return {
      action: "stop",
      code: "AMBIGUOUS_PENDING_STEP",
      reason: `Journal step ${params.stepKey} failed signature ${prev.signature} was not verified absent on both endpoints (${sigStatus.state}${sigStatus.state === "ambiguous" ? `: ${sigStatus.detail}` : ""}).`,
    };
  }

  if (prev.lastValidBlockHeight !== undefined) {
    if (!Number.isSafeInteger(prev.lastValidBlockHeight) || prev.lastValidBlockHeight < 0) {
      return {
        action: "stop",
        code: "AMBIGUOUS_PENDING_STEP",
        reason: `Journal step ${params.stepKey} has invalid lastValidBlockHeight ${String(prev.lastValidBlockHeight)}.`,
      };
    }
    const expiry = await params.chain.checkBlockhashExpiredBothEndpoints(prev.lastValidBlockHeight);
    if (!expiry.expired) {
      return {
        action: "stop",
        code: "AMBIGUOUS_PENDING_STEP",
        reason: `Journal step ${params.stepKey} signature ${prev.signature} is absent on both endpoints, but lastValidBlockHeight ${prev.lastValidBlockHeight} has not passed on both endpoints (${expiry.detail}).`,
      };
    }
    return {
      action: "retry",
      supersededSignature: prev.signature,
      reason: `Signature ${prev.signature} absent on both endpoints with history search and blockHeight ${expiry.blockHeight} > lastValidBlockHeight ${prev.lastValidBlockHeight}`,
    };
  }

  // Legacy journal without lastValidBlockHeight: require BOTH journal timestamp AND verified
  // two-endpoint chain Clock to prove the step is older than 5 minutes.
  const nowMs = params.nowMs ?? Date.now();
  const startedMs = Date.parse(prev.startedAt);
  const updatedMs = Date.parse(prev.updatedAt);
  if (!Number.isFinite(startedMs) || !Number.isFinite(updatedMs)) {
    return {
      action: "stop",
      code: "AMBIGUOUS_PENDING_STEP",
      reason: `Journal step ${params.stepKey} lacks valid timestamps to verify legacy 5-minute expiry.`,
    };
  }
  const stepRefMs = Math.max(startedMs, updatedMs);
  if (nowMs - stepRefMs <= LEGACY_RETRY_MIN_AGE_MS) {
    return {
      action: "stop",
      code: "AMBIGUOUS_PENDING_STEP",
      reason: `Journal step ${params.stepKey} has no lastValidBlockHeight and is not older than 5 minutes by journal timestamp (${Math.floor((nowMs - stepRefMs) / 1000)}s).`,
    };
  }
  const chainTime = await params.chain.readChainTimeMsBothEndpoints();
  if (!chainTime.ok) {
    return {
      action: "stop",
      code: "AMBIGUOUS_PENDING_STEP",
      reason: `Journal step ${params.stepKey} has no lastValidBlockHeight and chain block time could not be verified on both endpoints (${chainTime.detail}).`,
    };
  }
  if (chainTime.chainTimeMs - stepRefMs <= LEGACY_RETRY_MIN_AGE_MS) {
    return {
      action: "stop",
      code: "AMBIGUOUS_PENDING_STEP",
      reason: `Journal step ${params.stepKey} has no lastValidBlockHeight and is not older than 5 minutes by chain block time (${Math.floor((chainTime.chainTimeMs - stepRefMs) / 1000)}s).`,
    };
  }
  return {
    action: "retry",
    supersededSignature: prev.signature,
    reason: `Legacy journal without lastValidBlockHeight: signature ${prev.signature} absent on both endpoints with history search and step is older than 5 minutes by journal timestamp and chain block time`,
  };
}
