import { batchPage, batchVersion } from "./batch.ts";
import { createContext, createElement, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import type { UseQueryResult } from "@tanstack/react-query";
import type { DataHookName, DataHookParams, DataHookResult } from "@opensquadron/contracts";
import type { DataProvider } from "./provider.ts";
import type { ProposalHistoryProgress } from "@opensquadron/squads";
import { historyPage, combineHistory, ledgerLifetime, readRoster, readDecisions, readAccountBalances, readVenueAccounts } from "./windows.ts";
import { dataQueryOptions } from "./query.ts";
import { readActivityGroup, readActivityRange } from "./range.ts";
import { nextSearch } from "./roster.ts";
import type { RosterOwner, RosterResult } from "./roster.ts";
import type { MemberQueryWindow } from "@opensquadron/squads";

const ProviderContext = createContext<DataProvider | null>(null);

/** Mount inside the shell's QueryClientProvider; select the source explicitly at startup. */
export function DataProviderRoot({ provider, children }: { provider: DataProvider; children: ReactNode }) {
  return createElement(ProviderContext.Provider, { value: provider }, children);
}

export interface DataHookOptions {
  /** Wait for a wallet, selected squadron or dependent read without conditional hook calls. */
  enabled?: boolean;
}

function useData<N extends DataHookName>(name: N, params: DataHookParams<N>, options: DataHookOptions = {}): UseQueryResult<DataHookResult<N>, Error> {
  const provider = useContext(ProviderContext);
  if (!provider) throw new Error("Data hooks require DataProviderRoot inside QueryClientProvider");
  return useQuery({ ...dataQueryOptions(provider, name, params), enabled: options.enabled });
}

/** Never put draft instructions into the voting or execution cache. */
export function useBatchReview(p: DataHookResult<"useProposal">, first: number, options: DataHookOptions = {}) {
  const provider = useContext(ProviderContext);
  if (!provider) throw new Error("Data hooks require DataProviderRoot inside QueryClientProvider");
  const base = dataQueryOptions(provider, "useProposal", { multisig: p.multisig, index: p.index });
  return useQuery({
    queryKey: [...base.queryKey, "batch-review", batchVersion(p), first] as const,
    queryFn: ({ signal }) => batchPage(provider, p, first, signal),
    enabled: p.kind === "batch" && options.enabled !== false,
    // A wallet may have advanced a batch or closed an item while this page was hidden.
    staleTime: 0,
    refetchOnMount: "always",
    retry: false,
  });
}

/** Read only the first page even if Activity has many cached pages to revalidate. */
export function useProposalHead({ multisig }: DataHookParams<"useProposals">, options: DataHookOptions = {}) {
  const provider = useContext(ProviderContext);
  if (!provider) throw new Error("Data hooks require DataProviderRoot inside QueryClientProvider");
  const base = dataQueryOptions(provider, "useProposals", { multisig });
  const query = useQuery({
    queryKey: [...base.queryKey, "head"] as const,
    queryFn: ({ signal }) => historyPage(provider, multisig, null, signal),
    enabled: options.enabled,
  });
  return { ...query, data: query.data?.rows, firstPageAt: query.data?.requestedAt ?? 0,
    nextBeforeIndex: query.data?.before ?? null, checkedOpen: query.data?.checkedOpen ?? false };
}

/** Use for counts, permissions and safety checks that require every possible decision. */
export function useDecisionProposals({ multisig }: DataHookParams<"useProposals">, options: DataHookOptions = {}) {
  const provider = useContext(ProviderContext);
  if (!provider) throw new Error("Data hooks require DataProviderRoot inside QueryClientProvider");
  const base = dataQueryOptions(provider, "useProposals", { multisig });
  return useQuery({
    queryKey: [...base.queryKey, "decisions"] as const,
    queryFn: ({ signal }) => readDecisions(provider, multisig, signal),
    enabled: options.enabled,
  });
}

/** Paged browsing is opt-in. Never pass a browsing window into a whole-history check. */
export function useProposalHistory({ multisig }: DataHookParams<"useProposals">, options: DataHookOptions = {}) {
  const provider = useContext(ProviderContext);
  if (!provider) throw new Error("Data hooks require DataProviderRoot inside QueryClientProvider");
  const base = dataQueryOptions(provider, "useProposals", { multisig });
  const query = useInfiniteQuery({
    queryKey: [...base.queryKey, "history"] as const,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) => historyPage(provider, multisig, pageParam, signal),
    getNextPageParam: last => last.before ?? undefined,
    enabled: options.enabled,
  });
  const pages = query.data?.pages;
  const data = useMemo(() => pages && combineHistory(pages), [pages]);
  return { ...query, data,
    firstPageAt: pages?.[0]?.requestedAt ?? 0,
    firstPage: pages?.[0],
    nextBeforeIndex: pages?.at(-1)?.before ?? null,
    checkedOpen: !!pages?.length && (!!pages[0]?.checkedOpen || !query.hasNextPage),
  };
}

/** A click starts a single paired read outside all query caches, retries and full-history actions. */
function useActivityReader<Input, Result>(read: (source: DataProvider, input: Input, signal: AbortSignal) => Promise<Result>) {
  const provider = useContext(ProviderContext);
  if (!provider) throw new Error("Data hooks require DataProviderRoot inside QueryClientProvider");
  const source = useMemo(() => ({ provider, lifetime: new AbortController() }), [provider]);
  useLayoutEffect(() => {
    // Strict Mode also cleans up and reattaches the initial effect.
    if (source.lifetime.signal.aborted) source.lifetime = new AbortController();
    return () => source.lifetime.abort();
  }, [source]);
  return useCallback((input: Input, signal: AbortSignal) =>
    read(source.provider, input, AbortSignal.any([signal, source.lifetime.signal])), [read, source]);
}

export function useReadActivityGroup() { return useActivityReader(readActivityGroup); }
export function useReadActivityRange() { return useActivityReader(readActivityRange); }

/** Only Activity may reuse its full, strict display read. A changed head hides
 * the old rows immediately even if another read is still completing. */
export function useActivityLedger(
  { multisig }: DataHookParams<"useProposals">,
  { enabled, scope, freshMs }: { enabled: boolean; scope: string; freshMs: number },
) {
  const provider = useContext(ProviderContext);
  if (!provider) throw new Error("Data hooks require DataProviderRoot inside QueryClientProvider");
  const base = dataQueryOptions(provider, "useProposals", { multisig });
  const queryKey = [...base.queryKey, "activity-ledger"] as const;
  const client = useQueryClient();
  const [meter, setMeter] = useState<{ scope: string; failures: number; step: ProposalHistoryProgress } | null>(null);
  const query = useQuery({
    queryKey,
    queryFn: async ({ signal }) => {
      const requestedAt = Date.now();
      // TanStack keeps failureReason until success. Show a retry once that
      // attempt reports work, while hiding the previous attempt during backoff.
      const failures = client.getQueryState(queryKey)?.fetchFailureCount ?? 0;
      setMeter(null);
      let previous = "";
      const rows = await provider.read("useProposals", { multisig }, {
        signal,
        archiveProgress(step) {
          signal.throwIfAborted();
          // Bound rerenders for very large histories even on fast local nodes.
          const key = step.phase + ":" + Math.floor(100 * step.checked / Math.max(1, step.total));
          if (key === previous) return;
          previous = key;
          setMeter({ scope, failures, step });
        },
      });
      signal.throwIfAborted();
      return { requestedAt, scope, rows };
    },
    staleTime: q => ledgerLifetime(q.state, scope, freshMs, Date.now()),
    enabled,
  });
  const changed = !!query.data && query.data.scope !== scope;
  const { fetchStatus, isError, refetch } = query;
  // An active observer can receive a new head without a remount or focus event.
  useEffect(() => {
    if (enabled && changed && !isError && fetchStatus === "idle") void refetch({ cancelRefetch: false });
  }, [enabled, changed, isError, fetchStatus, refetch]);
  const current = changed ? undefined : query.data;
  const stop = () => client.cancelQueries({ queryKey, exact: true });
  const progress = query.isFetching && meter?.scope === scope && meter.failures === query.failureCount ? meter.step : null;
  return { ...query, data: current?.rows, requestedAt: current?.requestedAt ?? 0, progress, stop };
}

/** Retain successful rows even if a second treasury is unreadable. Show the unavailable set alongside them. */
export function useAvailableSquadrons(options: DataHookOptions & { owner?: RosterOwner | null } = {}) {
  const provider = useContext(ProviderContext);
  if (!provider) throw new Error("Data hooks require DataProviderRoot inside QueryClientProvider");
  const client = useQueryClient();
  const owner = options.owner ? { mode: options.owner.mode, key: options.owner.key } : options.owner;
  const scope = owner === undefined ? {} : { expected: owner };
  const queryKey = [...dataQueryOptions(provider, "useSquadrons", {}).queryKey, "available", scope] as const;
  const current = () => client.getQueryData<RosterResult>(queryKey);
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => {
      const previous = current();
      return readRoster(provider, signal, previous?.expanded ? { ...scope, previous } : scope);
    },
    enabled: options.enabled,
  });
  const [meter, setMeter] = useState<{ previous: RosterResult; window: MemberQueryWindow }>();
  // A separate disabled observer deduplicates an explicit action across the
  // roster and its open sheet. No focus, timer or retry may load another page.
  const actionKey = [...queryKey, "member-search"] as const;
  const action = useQuery({
    queryKey: actionKey, enabled: false, retry: false, gcTime: 0,
    queryFn: async ({ signal }) => {
      const previous = current();
      if (!previous || !nextSearch(previous.search)) return null;
      setMeter(undefined);
      const result = await readRoster(provider, signal, {
        ...scope, previous, advance: true, progress: window => setMeter({ previous, window }),
      });
      signal.throwIfAborted();
      // A membership or provider refresh may have superseded this page.
      if (current() === previous && client.getQueryState(queryKey)?.fetchStatus === "idle") {
        client.setQueryData(queryKey, result);
      }
      return null;
    },
  });
  const search = query.data?.search;
  const next = nextSearch(search);
  const session = useMemo(() => ({ active: false }), [client, provider, owner?.mode, owner?.key, options.enabled]);
  useLayoutEffect(() => {
    session.active = true;
    return () => { session.active = false; };
  }, [session]);
  const advance = () => {
    if (!session.active || options.enabled === false || !next || query.isFetching || action.isFetching || current() !== query.data) return;
    void action.refetch({ cancelRefetch: false });
  };
  const cancelSearch = () => client.cancelQueries({ queryKey: actionKey, exact: true });
  const restartSearch = () => client.resetQueries({ queryKey });
  const progress = action.isFetching && meter && meter.previous === query.data ? meter.window : undefined;
  return { ...query, data: query.data?.rows, unavailable: query.data?.unavailable ?? [], search, next, advance,
    cancelSearch, restartSearch, progress, searching: action.isFetching, searchError: action.error,
    expanded: !!query.data?.expanded, isFetching: query.isFetching || action.isFetching };
}

export const useSquadrons = (params: DataHookParams<"useSquadrons"> = {}, options?: DataHookOptions) => useData("useSquadrons", params, options);
export const useSquadron = (params: DataHookParams<"useSquadron">, options?: DataHookOptions) => useData("useSquadron", params, options);
export const useOverview = (params: DataHookParams<"useOverview">, options?: DataHookOptions) => useData("useOverview", params, options);
/** Same invalidation family as balances, isolated from source-free caches. */
export function useAccountBalances(params: DataHookParams<"useBalances">, options: DataHookOptions = {}) {
  const provider = useContext(ProviderContext);
  if (!provider) throw new Error("Data hooks require DataProviderRoot inside QueryClientProvider");
  const base = dataQueryOptions(provider, "useBalances", params);
  return useQuery({
    queryKey: [...base.queryKey, "token-accounts"] as const,
    queryFn: ({ signal }) => readAccountBalances(provider, base.queryKey[4], signal),
    enabled: options.enabled,
  });
}

export const useBalances = (params: DataHookParams<"useBalances">, options?: DataHookOptions) => useData("useBalances", params, options);
export const useProposals = (params: DataHookParams<"useProposals">, options?: DataHookOptions) => useData("useProposals", params, options);
export const useProposal = (params: DataHookParams<"useProposal">, options?: DataHookOptions) => useData("useProposal", params, options);
export const useSettlement = (params: DataHookParams<"useSettlement">, options?: DataHookOptions) => useData("useSettlement", params, options);
/** One observation for the Assets venue section, without changing the ordinary positions result. */
export function useVenueAccounts({ multisig }: DataHookParams<"usePositions">, options: DataHookOptions = {}) {
  const provider = useContext(ProviderContext);
  if (!provider) throw new Error("Data hooks require DataProviderRoot inside QueryClientProvider");
  const base = dataQueryOptions(provider, "usePositions", { multisig });
  return useQuery({
    queryKey: [...base.queryKey, "venue-accounts"] as const,
    queryFn: ({ signal }) => readVenueAccounts(provider, multisig, signal),
    enabled: options.enabled,
  });
}
export const usePositions = (params: DataHookParams<"usePositions">, options?: DataHookOptions) => useData("usePositions", params, options);
export const useRisk = (params: DataHookParams<"useRisk">, options?: DataHookOptions) => useData("useRisk", params, options);
export const useHealth = (params: DataHookParams<"useHealth">, options?: DataHookOptions) => useData("useHealth", params, options);
export const useIntel = (params: DataHookParams<"useIntel">, options?: DataHookOptions) => useData("useIntel", params, options);
export const useVenueMarkets = (params: DataHookParams<"useVenueMarkets"> = {}, options?: DataHookOptions) => useData("useVenueMarkets", params, options);
export const useVenueStatus = (params: DataHookParams<"useVenueStatus">, options?: DataHookOptions) => useData("useVenueStatus", params, options);
export const usePrices = (params: DataHookParams<"usePrices">, options?: DataHookOptions) => useData("usePrices", params, options);
export const usePriceHistory = (params: DataHookParams<"usePriceHistory">, options?: DataHookOptions) => useData("usePriceHistory", params, options);
export const usePools = (params: DataHookParams<"usePools">, options?: DataHookOptions) => useData("usePools", params, options);
export const useGlobalMarket = (params: DataHookParams<"useGlobalMarket"> = {}, options?: DataHookOptions) => useData("useGlobalMarket", params, options);
export const useCallLog = (params: DataHookParams<"useCallLog"> = {}, options?: DataHookOptions) => useData("useCallLog", params, options);
