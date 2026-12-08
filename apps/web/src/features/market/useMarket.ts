/**
 * The reads behind the market strip and the asset pages, joined once: the squadron's held assets,
 * a price for each, and the global figures. Hooks only; no source is chosen here.
 */
import { useCallback, useMemo } from "react";
import type { Exact, GlobalMetrics, Reading } from "@opensquadron/contracts";
import { useGlobalMarket, useOverview, usePrices } from "../../data/api/index.ts";
import { readWait } from "../../app/readError.ts";
import { heldAssets } from "./model.ts";
import type { HeldAsset } from "./model.ts";

export interface MarketState {
  /** loading: nothing to draw yet; error: nothing to show and the read failed; empty: no price and no global figure. */
  status: "loading" | "error" | "empty" | "ready";
  held: HeldAsset[];
  prices: Record<string, Reading<Exact>>;
  global: GlobalMetrics | null;
  /** True while the global figures are still being read, so their cells hold their place. */
  globalLoading: boolean;
  /** A later read failed and the values on screen are the last good ones. */
  refetchFailed: boolean;
  /** Why the last read failed, for the words on screen; null when nothing failed. */
  error: unknown;
  /** While loading: a read failed and waits for its automatic retry; null otherwise. */
  waiting: { error: unknown } | null;
  retry: () => void;
}

export function useMarket(multisig: string): MarketState {
  const overview = useOverview({ multisig });
  const held = useMemo(() => (overview.data ? heldAssets(overview.data.balances) : []), [overview.data]);
  const mints = useMemo(() => held.map((h) => h.mint), [held]);
  const prices = usePrices({ mints }, { enabled: mints.length > 0 });
  const global = useGlobalMarket();

  const priced = prices.data ?? {};
  const pricesWaiting = mints.length > 0 && prices.isPending && !prices.isError;
  const loading = overview.isPending || pricesWaiting;
  const failed = !loading && ((overview.isError && !overview.data) || (prices.isError && !prices.data));
  const hasGlobal = global.data !== undefined;
  const nothing = !loading && !failed && Object.keys(priced).length === 0 && !hasGlobal && !global.isPending;

  const refetchAll = overview.refetch;
  const refetchPrices = prices.refetch;
  const refetchGlobal = global.refetch;
  const retry = useCallback(() => {
    void refetchAll();
    if (mints.length > 0) void refetchPrices();
    void refetchGlobal();
  }, [refetchAll, refetchPrices, refetchGlobal, mints.length]);

  return {
    status: loading ? "loading" : failed ? "error" : nothing ? "empty" : "ready",
    held,
    prices: priced,
    global: global.data ?? null,
    globalLoading: global.isPending && !global.isError,
    refetchFailed: !loading && !failed && (overview.isError || prices.isError),
    error: (overview.isError ? overview.error : null) ?? (prices.isError ? prices.error : null),
    waiting: loading ? ([readWait(overview), readWait(prices)].find((f) => f.failed) ?? null) : null,
    retry,
  };
}
