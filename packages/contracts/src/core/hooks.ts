/**
 * The data-hook names the web and Android data layers implement (PLAN section 4.2 closing paragraph,
 * section 4.6 "Web data"). Each hook has named parameters and one result type. Web wraps each in a
 * React hook of the same name with a local data provider and a live provider; Android exposes the same
 * names as repository methods (without the `use` prefix). `DATA_HOOKS` carries the result schema
 * name of each hook so generated models can type it.
 */
import type { Address, Exact, Reading, U64, VenueId } from "./base.ts";
import type { CallLogEntry, Finding, GlobalMetrics, PoolLiquidity } from "./market.ts";
import type { ProposalView, SquadronSnapshot } from "./squads.ts";
import type { PerpMarket, PerpPosition, Settlement, VenueStatus } from "./venues.ts";
import type { RiskReport, SquadronListItem, SquadronOverview, ValuedBalance } from "./api.ts";

type M = { multisig: Address };

export interface DataHooks {
  useSquadrons: { params: Record<string, never>; result: SquadronListItem[] };
  useSquadron: { params: M; result: SquadronSnapshot };
  useOverview: { params: M & { monthlySpendUsd?: Exact }; result: SquadronOverview };
  useBalances: { params: M & { vaultIndex?: number }; result: ValuedBalance[] };
  useProposals: { params: M; result: ProposalView[] };
  useProposal: { params: M & { index: U64 }; result: ProposalView };
  useSettlement: { params: M & { index: U64 }; result: Settlement | null };
  usePositions: { params: M; result: PerpPosition[] };
  useRisk: { params: M & { monthlySpendUsd?: Exact }; result: RiskReport };
  useHealth: { params: M; result: Finding[] };
  useIntel: { params: M & { index: U64 }; result: Finding[] };
  useVenueMarkets: { params: { venue?: VenueId }; result: PerpMarket[] };
  useVenueStatus: { params: { venue: VenueId; vault?: Address }; result: VenueStatus };
  usePrices: { params: { mints: (Address | "SOL")[] }; result: Record<string, Reading<Exact>> };
  /** Percent change over 24 hours, keyed by the requested mint. */
  useDayChange: { params: { mints: (Address | "SOL")[] }; result: Record<string, Reading<Exact>> };
  usePools: { params: { mint: Address }; result: PoolLiquidity[] };
  useGlobalMarket: { params: Record<string, never>; result: GlobalMetrics };
  useCallLog: { params: Record<string, never>; result: CallLogEntry[] };
}
export type DataHookName = keyof DataHooks;
export type DataHookParams<N extends DataHookName> = DataHooks[N]["params"];
export type DataHookResult<N extends DataHookName> = DataHooks[N]["result"];

/** Result shape per hook: a schema name from `schema/core`, `[]` for a list, `{}` for a map keyed by string, `?` for nullable. */
export const DATA_HOOKS = {
  useSquadrons: { result: "SquadronListItem[]", cut: 1 },
  useSquadron: { result: "SquadronSnapshot", cut: 1 },
  useOverview: { result: "SquadronOverview", cut: 1 },
  useBalances: { result: "ValuedBalance[]", cut: 1 },
  useProposals: { result: "ProposalView[]", cut: 1 },
  useProposal: { result: "ProposalView", cut: 1 },
  useSettlement: { result: "Settlement?", cut: 1 },
  usePositions: { result: "PerpPosition[]", cut: 1 },
  useRisk: { result: "RiskReport", cut: 1 },
  useHealth: { result: "Finding[]", cut: 1 },
  useIntel: { result: "Finding[]", cut: 2 },
  useVenueMarkets: { result: "PerpMarket[]", cut: 1 },
  useVenueStatus: { result: "VenueStatus", cut: 1 },
  usePrices: { result: "ReadingExact{}", cut: 1 },
  useDayChange: { result: "ReadingExact{}", cut: 1 },
  usePools: { result: "PoolLiquidity[]", cut: 1 },
  useGlobalMarket: { result: "GlobalMetrics", cut: 2 },
  useCallLog: { result: "CallLogEntry[]", cut: 2 },
} as const satisfies Record<DataHookName, { result: string; cut: 1 | 2 | 3 }>;

export const DATA_HOOK_NAMES = Object.keys(DATA_HOOKS) as DataHookName[];
