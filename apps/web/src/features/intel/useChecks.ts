/**
 * The checks of one proposal, from the data hooks and the intel package.
 *
 * `useIntel` serves every check. The price checks are judged again on this device with
 * `@opensquadron/intel` when the reference prices, pools and markets are readable, so a change of
 * tolerance changes the verdict at once and each result keeps the readings that produced it. When
 * they are not readable the served price checks stand. No model is involved.
 */
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { DecodedAction, Finding, PerpMarket, ProposalView, UnixMs } from "@opensquadron/contracts";
import { checkEndpointMismatch, checkMarket } from "@opensquadron/intel";
import type { PriceReading } from "@opensquadron/intel";
import { useIntel, usePools, usePrices, useVenueMarkets } from "../../data/api/index.ts";
import { FRESH_MS, appliedTolerance, summarize, viewsOf } from "./model.ts";
import type { CheckView, Summary } from "./model.ts";
import { loadTolerance, saveTolerance } from "./tolerance.ts";

type Swap = Extract<DecodedAction, { kind: "swap" }>;
type Perp = Extract<DecodedAction, { kind: "perp.open" | "perp.close" }>;

// ---- the tolerance this device holds ----

const listeners = new Set<() => void>();
const store = (): Storage | null => {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
};
const memory = new Map<string, string>();
const fallback = { getItem: (k: string) => memory.get(k) ?? null, setItem: (k: string, v: string) => void memory.set(k, v) };

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  window.addEventListener("storage", fn);
  return () => {
    listeners.delete(fn);
    window.removeEventListener("storage", fn);
  };
}

export function useTolerance(multisig: string): [number, (bps: number) => void] {
  const bps = useSyncExternalStore(subscribe, () => loadTolerance(store() ?? fallback, multisig), () => loadTolerance(fallback, multisig));
  const set = useCallback(
    (next: number) => {
      saveTolerance(store() ?? fallback, multisig, next);
      for (const l of listeners) l();
    },
    [multisig],
  );
  return [bps, set];
}

// ---- a clock for ages ----

export function useClock(everyMs = 15_000): UnixMs {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(t);
  }, [everyMs]);
  return now;
}

// ---- the checks ----

export interface Checks {
  state: "loading" | "error" | "ready";
  /** The last read failed; the rows shown are the last ones read. */
  stale: boolean;
  views: CheckView[];
  summary: Summary;
  toleranceBps: number;
  /** The tolerance the shown findings were judged against, as text, when they say. */
  appliedText: string | undefined;
  ranAt: UnixMs;
  now: UnixMs;
  running: boolean;
  run: () => Promise<void>;
}

const isSwap = (a: DecodedAction): a is Swap => a.kind === "swap";
const isPerp = (a: DecodedAction): a is Perp => a.kind === "perp.open" || a.kind === "perp.close";
const isMarketFinding = (f: Finding): boolean => f.check.startsWith("market.");
const EMPTY: Finding[] = [];

export function useChecks(p: ProposalView): Checks {
  const [toleranceBps] = useTolerance(p.multisig);
  const now = useClock();
  const served = useIntel({ multisig: p.multisig, index: p.index });

  const swaps = useMemo(() => p.actions.filter(isSwap), [p.actions]);
  const perps = useMemo(() => p.actions.filter(isPerp), [p.actions]);
  const mints = useMemo(() => [...new Set(swaps.flatMap((s) => [s.sell.mint, s.buy.mint]))], [swaps]);
  const poolMint = swaps[0] ? (swaps[0].buy.mint === "SOL" ? swaps[0].sell.mint : swaps[0].buy.mint) : "";
  const venue = perps[0]?.venue ?? "jupiter";
  const prices = usePrices({ mints }, { enabled: swaps.length > 0 });
  const pools = usePools({ mint: poolMint }, { enabled: swaps.length > 0 });
  const markets = useVenueMarkets({ venue }, { enabled: perps.length > 0 });

  const needsLocal = swaps.length > 0 || perps.length > 0;
  const localLoading = (swaps.length > 0 && (prices.isLoading || pools.isLoading)) || (perps.length > 0 && markets.isLoading);

  const local = useMemo((): Finding[] | undefined => {
    if (!needsLocal || localLoading) return undefined;
    const priceMap: Record<string, PriceReading> = {};
    for (const m of mints) {
      const r = prices.data?.[m];
      if (!r) return undefined;
      priceMap[m] = r;
    }
    const refs: Record<string, PriceReading> = {};
    for (const a of perps) {
      const symbol = a.market.split("-")[0];
      const market: PerpMarket | undefined = markets.data?.find((m) => m.symbol === symbol);
      if (!market) return undefined;
      refs[a.market] = market.mark;
    }
    try {
      return checkMarket({ actions: p.actions, prices: priceMap, perpReferences: refs, pools: pools.data ?? [], now, maxAgeMs: FRESH_MS, toleranceBps });
    } catch {
      return undefined;
    }
  }, [needsLocal, localLoading, mints, perps, p.actions, prices.data, pools.data, markets.data, now, toleranceBps]);

  const findings = useMemo((): Finding[] => {
    const base = served.data ?? EMPTY;
    const rest = local ? base.filter((f) => !isMarketFinding(f)) : base;
    // A mismatch between the two endpoints is judged here from the read itself, whatever was served.
    const out = (local ? [...local, ...rest] : [...rest]).filter((f) => p.read.match || f.check !== "endpoint.mismatch");
    if (!p.read.match) out.push(checkEndpointMismatch(p.read));
    return out;
  }, [served.data, local, p.read]);

  const views = useMemo(() => viewsOf(findings, { actions: p.actions, now }), [findings, p.actions, now]);
  const state = served.isError && !served.data ? "error" : served.isLoading || (served.isPending && !served.isError) || localLoading ? "loading" : "ready";
  const queries = [served, ...(swaps.length > 0 ? [prices, pools] : []), ...(perps.length > 0 ? [markets] : [])];
  const ranAt = Math.max(0, ...queries.map((q) => q.dataUpdatedAt));
  const hasSwaps = swaps.length > 0;
  const hasPerps = perps.length > 0;
  const { refetch: refetchServed } = served;
  const { refetch: refetchPrices } = prices;
  const { refetch: refetchPools } = pools;
  const { refetch: refetchMarkets } = markets;
  const run = useCallback(async () => {
    await Promise.all([refetchServed(), ...(hasSwaps ? [refetchPrices(), refetchPools()] : []), ...(hasPerps ? [refetchMarkets()] : [])]);
  }, [refetchServed, refetchPrices, refetchPools, refetchMarkets, hasSwaps, hasPerps]);

  return {
    state,
    stale: served.isError && served.data !== undefined,
    views,
    summary: summarize(views),
    toleranceBps,
    appliedText: appliedTolerance(findings),
    ranAt,
    now,
    running: queries.some((q) => q.isFetching),
    run,
  };
}
