/**
 * The reads behind the market strip and the asset pages, joined once: the squadron's held assets,
 * a price for each, and the global figures. Hooks only; no source is chosen here.
 */
import { useMemo } from "react";
import type { Exact, GlobalMetrics, Reading } from "@opensquadron/contracts";
import { useGlobalMarket, useBalances, usePrices } from "../../data/api/index.ts";
import { balanceReadings, MAX_MINTS, outdated, quote } from "../../data/market/prices.ts";
import { usePriceChecks } from "../../data/market/PriceSource.tsx";
import type { PriceChecks } from "../../data/market/PriceSource.tsx";
import { readWait } from "../../app/readError.ts";
import { heldAssets } from "./model.ts";
import type { HeldAsset } from "./model.ts";

export interface MarketState {
  /** loading: nothing to draw yet; error: nothing to show and the read failed; empty: no price and no global figure. */
  status: "loading" | "error" | "empty" | "ready";
  checks: PriceChecks;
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

export function useMarket(multisig: string, now: number = Date.now()): MarketState {
  const balances = useBalances({ multisig });
  const held = useMemo(() => (balances.data ? heldAssets(balances.data) : []), [balances.data]);
  const mints = useMemo(() => held.map((h) => h.mint), [held]);
  const prices = usePrices({ mints: mints.slice(0, MAX_MINTS) }, { enabled: mints.length > 0 });
  const global = useGlobalMarket();

  const observed = useMemo(() => balanceReadings(balances.data ?? []), [balances.data]);
  const checks = usePriceChecks({ mints, prices: prices.data, observed, now });
  const priced: Record<string, Reading<Exact>> = {};
  for (const key of mints) {
    const row = quote(prices.data?.[key]);
    if (row) priced[key] = row;
  }
  const pricesWaiting = mints.length > 0 && prices.isPending && !prices.isError;
  const loading = balances.isPending || pricesWaiting;
  const failed = !loading && balances.isError && !balances.data;
  const current = global.data && !outdated({ source: "cmc", observedAt: global.data.observedAt, stale: false }, now) ? global.data : null;
  const nothing = !loading && !failed && !held.length && !current && !global.isPending;

  const refetchAll = balances.refetch;
  const refetchPrices = prices.refetch;
  const refetchGlobal = global.refetch;
  const retry = () => {
    void checks.refresh();
    void refetchAll();
    if (mints.length > 0) void refetchPrices();
    void refetchGlobal();
  };

  return {
    status: loading ? "loading" : failed ? "error" : nothing ? "empty" : "ready",
    held,
    checks,
    prices: priced,
    global: current,
    globalLoading: global.isPending && !global.isError,
    refetchFailed: !loading && !failed && (balances.isError || prices.isError),
    error: (balances.isError ? balances.error : null) ?? (prices.isError ? prices.error : null),
    waiting: loading ? ([readWait(balances), readWait(prices)].find((f) => f.failed) ?? null) : null,
    retry,
  };
}
