/**
 * Shapes the agent tools share. Contract types come from `@opensquadron/contracts`; these add only what
 * the tools pass between their own steps.
 */
import type {
  Address, AssetRef, BuildEnv, Ctx, Exact, InnerPlan, PerpPosition, PerpsVenue, PoolLiquidity, Reading,
  SquadronSnapshot, U64, UnixMs, ValuedBalance,
} from "@opensquadron/contracts";
import type { AgentRunOption, NamedReading, PolicyEvaluation } from "@opensquadron/contracts/agentic";
import type { PolicyInputs } from "@opensquadron/policy";
import type { IdleVenueEquity } from "@opensquadron/risk";

export interface VenueRead {
  positions: PerpPosition[];
  observedAt: UnixMs;
  sourceAt?: UnixMs;
  /** Verified quote equity without an open leg. Never a vault balance or a tradable position. */
  idleEquity?: readonly IdleVenueEquity[];
}

/** Where the treasury is read from: the squadron, its vault holdings and its venue positions, all from chain. */
export interface TreasurySource {
  snapshot(multisig: Address): Promise<SquadronSnapshot>;
  /** Vault holdings with raw amounts. Any price they carry is replaced by the tools' own reading. */
  balances(snapshot: SquadronSnapshot): Promise<ValuedBalance[]>;
  positions(snapshot: SquadronSnapshot): Promise<PerpPosition[]>;
  /** Preserve source observations across concurrent account reads, including empty balances. */
  balancesWithEvidence?(snapshot: SquadronSnapshot): Promise<{ balances: ValuedBalance[]; observedAt: UnixMs }>;
  positionsWithEvidence?(snapshot: SquadronSnapshot): Promise<VenueRead>;
}

/** One read of the treasury. */
export interface TreasuryRead {
  snapshot: SquadronSnapshot;
  balances: ValuedBalance[];
  positions: PerpPosition[];
  idleEquity?: readonly IdleVenueEquity[];
  observedAt: UnixMs;
}

/** Prices and pool depth for the treasury's assets, as one provider answered. */
export interface MarketRead {
  /** The provider that answered, or null when no CoinGecko reading was available. */
  provider: "coingecko" | null;
  /** By asset key as held (`SOL` or the mint). */
  prices: Record<string, Reading<Exact>>;
  /** By asset key as held. Pools of native SOL are those of the wrapped mint. */
  pools: Record<string, PoolLiquidity[]>;
  /** Why a reading is missing, in plain words. */
  gaps: string[];
  observedAt: UnixMs;
  attribution?: { text: string; url: string };
}

/** Settings of the sizers. Every field has a default. */
export interface ToolsConfig {
  /** The asset a rebalance sells into. Defaults to USDC. */
  quote?: AssetRef;
  /** Asset keys (symbol for known mints, otherwise the mint) counted as cash. Defaults to the policy package's list. */
  stableAssets?: readonly string[];
  /** Slippage allowed below the expected pool proceeds of a swap, in bps. Default 50. */
  swapSlippageBps?: number;
  /** Slippage allowed on a perp order, in bps. Default 50. */
  hedgeSlippageBps?: number;
  /** Leverage of a new hedge, capped by the market's maximum. Default 2. */
  hedgeLeverage?: Exact;
  /** Oldest reading or pool row the sizers act on, in ms. Maximum and default 60000. */
  maxAgeMs?: number;
}

/** What a swap planner is asked to build: a vault swap of an exact raw amount with a floor on what it buys. */
export interface SwapPlanRequest {
  env: BuildEnv;
  sell: AssetRef;
  buy: AssetRef;
  /** Raw units of `sell`. */
  sellAmount: U64;
  /** Raw units of `buy`; the route must refuse to fill below it. */
  minBuyAmount: U64;
  maxSlippageBps: number;
}

/** Builds the vault plan of a swap (the swap package's route to an `InnerPlan`). */
export type SwapPlanner = (request: SwapPlanRequest) => Promise<InnerPlan>;

/** The perps venues a hedge may use, with the context their reads and builders take. */
export interface HedgeVenues {
  venues: readonly PerpsVenue[];
  ctx: Ctx;
}

/** A sale the rebalance sizer settled on, before any plan is built. */
export interface SaleSize {
  rule: string;
  asset: string;
  sell: AssetRef;
  vaultIndex: number;
  /** USD at mark the whole rebalance sells, rounded up to cents. */
  saleUsd: Exact;
  /** The largest USD sale the pool-impact cap allows, rounded down to cents. */
  capUsd: Exact;
  /** Number of tranches; 1 when the cap does not bind. */
  tranches: number;
  /** Raw units this proposal sells (the first tranche). */
  sellAmount: U64;
  /** USD at mark of `sellAmount`. */
  trancheUsd: Exact;
  /** Pool impact of `trancheUsd`, in bps, rounded up. Never above the cap. */
  poolImpactBps: Exact;
  /** Expected proceeds of the tranche from the pools (constant product), rounded down. */
  proceedsUsd: Exact;
  /** Raw units of the quote asset the swap must at least buy. */
  minBuyAmount: U64;
  /** True when the vault holding is smaller than the sale that restores the rule. */
  limitedByHolding: boolean;
  /** Figures after this tranche, keyed as `AgentRunOption.effect`. */
  effect: Record<string, Exact>;
}

/** An option refused by the signed policy before proposal building, with its reason and breached rules. */
export interface RefusedOption {
  id: string;
  reason: string;
  evaluations: PolicyEvaluation[];
}

/** What the tools hand the runner. `advised`: nothing to propose, with the reasons. */
export interface ToolsResult {
  status: "advised" | "options";
  reasons: string[];
  /** Options dropped because they would breach the signed policy. */
  refused?: RefusedOption[];
  inputs: NamedReading[];
  evaluations: PolicyEvaluation[];
  options: AgentRunOption[];
  /** The proposal index the options were built for: the squadron's next transaction index. */
  transactionIndex: U64;
  /** Risk figures computed by `assessTreasury`, for runner-level option policy re-verification. */
  risk?: PolicyInputs["risk"];
  /** Stable asset keys used by `assessTreasury`. */
  stableAssets?: string[];
}

/** Extra policy inputs the runner knows and the tools do not read. */
export type PolicyExtras = Pick<PolicyInputs, "agentProposalsToday" | "onChainFloors" | "providerSpreadBps" | "programs">;
