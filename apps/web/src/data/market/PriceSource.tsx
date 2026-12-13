import { createContext, useContext, useMemo } from "react";
import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { activeReads, readPrices, requestMints } from "./read.ts";
import type { PriceConfig, ReadStatus } from "./read.ts";
import { comparePrice, priceKey } from "./prices.ts";
import type { ByMint, PriceCheck, Quote } from "./prices.ts";

const PriceContext = createContext<PriceConfig & { id: number }>({ server: "", id: 0 });
let nextId = 0;

/**
 * The shell opts in when its live projection provider is active on mainnet.
 * Supplying a custom data provider does not enable remote calls in fixtures.
 * An opaque scope isolates old requests without logging endpoints or identities in query keys.
 */
export function PriceSource({ server, rpcPair, session, children }: PriceConfig & { children: ReactNode; session?: string | null }) {
  const [a, b] = rpcPair ?? [];
  const source = useMemo(() => ({
    server, rpcPair: a && b ? [a, b] as const : undefined, id: ++nextId,
  }), [a, b, server, session]);
  return <PriceContext.Provider value={source}>{children}</PriceContext.Provider>;
}

export interface PriceChecks {
  byMint: ByMint<PriceCheck>;
  /** Hosted and on-chain checks complement the quoted price, never silently substitute it. */
  hosted: ReadStatus | "loading";
  oracle: ReadStatus | "loading";
  omitted: number;
  running: boolean;
  retryAt: number;
  refresh: () => Promise<unknown>;
}

export function usePriceChecks({ mints, prices, observed, now, maxAgeMs }: {
  mints: readonly string[];
  prices?: ByMint<Quote> | undefined;
  observed?: ByMint<readonly Quote[]> | undefined;
  now: number;
  maxAgeMs?: number | undefined;
}): PriceChecks {
  const source = useContext(PriceContext);
  const keys = requestMints(mints);
  const active = activeReads(source, keys);
  const enabled = active.hosted || active.oracle;
  const query = useQuery({
    queryKey: ["opensquadron", "price-check", source.id, keys],
    queryFn: ({ signal }) => readPrices(source, keys, signal),
    enabled, staleTime: 15_000, retry: false, refetchInterval: false, refetchOnWindowFocus: false,
  });
  const retryAt = query.data?.hosted.retryAt ?? 0;
  // "now" belongs to the same clock as the screen. A response can arrive between ticks.
  const at = Math.max(now, Date.now());
  const all = [...new Set(mints.filter(priceKey))];
  const byMint: Record<string, PriceCheck> = {};
  for (const key of all) {
    byMint[key] = comparePrice(key, {
      primary: prices?.[key], observed: observed?.[key], maxAgeMs,
      composite: query.data?.hosted.byMint[key], oracle: query.data?.oracle.byMint[key],
    }, at);
  }
  return {
    byMint,
    hosted: !active.hosted ? "off" : query.data?.hosted.status ?? (query.isError ? "unavailable" : "loading"),
    oracle: !active.oracle ? "off" : query.data?.oracle.status ?? (query.isError ? "unavailable" : "loading"),
    omitted: all.length - keys.length,
    running: query.isFetching,
    retryAt,
    refresh: async () => {
      if (enabled && Date.now() >= retryAt) await query.refetch({ cancelRefetch: false });
    },
  };
}
