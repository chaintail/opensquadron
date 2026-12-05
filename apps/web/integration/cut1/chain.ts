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
import { loadProposals, loadSquadron, proposalPda, transactionPda } from "@opensquadron/squads";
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

export function createCut1Rpc(
  primary: string,
  secondary: string,
  accessHeaders: AccessHeaders | null,
  baseOrigin: string,
): SolanaRpc {
  const customFetch: typeof fetch = (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (accessHeaders && shouldAttachAccessHeaders(url, baseOrigin)) {
      const headers = new Headers(init?.headers);
      headers.set("CF-Access-Client-Id", accessHeaders.clientId);
      headers.set("CF-Access-Client-Secret", accessHeaders.clientSecret);
      return fetch(input, { ...init, headers });
    }
    return fetch(input, init);
  };
  // Prefer the same-origin /v1/rpc proxy first for single-endpoint discovery queries (e.g.
  // getProgramAccounts), while readVerified always compares both independent endpoints byte for byte.
  const endpoints: [string, string] = shouldAttachAccessHeaders(secondary, baseOrigin)
    ? [secondary, primary]
    : [primary, secondary];
  return new SolanaRpc(endpoints, {
    commitment: "confirmed",
    batchSize: 1,
    timeoutMs: 25_000,
    retries: 3,
    retryDelayMs: 600,
    fetch: customFetch,
  });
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

  const [{ balances, endpoints }, proposals, markets, positions] = await Promise.all([
    readVerifiedBalances(rpc, {
      vault,
      member1: params.member1,
      member2: params.member2,
      ...(params.rentPayer ? { rentPayer: params.rentPayer } : {}),
    }),
    loadProposals(rpc, params.multisig, { limit: 25 }),
    createJupiterReader().markets({ rpc, now: Date.now() }),
    createJupiterReader().positions({ rpc, now: Date.now() }, vault),
  ]);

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
  );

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
): Promise<ChainGroundTruth> {
  const truth = await readChainGroundTruth(rpc, params);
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
