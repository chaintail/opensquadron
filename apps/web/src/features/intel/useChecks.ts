/**
 * The checks of one proposal, from the data hooks and the intel package.
 *
 * `useIntel` serves every check. The price checks are judged again on this device with
 * `@opensquadron/intel` when the reference prices, pools and markets are readable, so a change of
 * tolerance changes the verdict at once and each result keeps the readings that produced it. When
 * evidence is missing, the local check says so. Retained stops survive failed or unrelated reads.
 */
import type { AssetRef, Finding, ProposalView, UnixMs } from "@opensquadron/contracts";
import { checkEndpointMismatch } from "@opensquadron/intel";
import { useIntel, usePools } from "../../data/api/index.ts";
import { usePriceChecks } from "../../data/market/PriceSource.tsx";
import type { PriceChecks } from "../../data/market/PriceSource.tsx";
import { FRESH_MS, appliedTolerance, summarize, viewsOf } from "./model.ts";
import type { CheckView, Summary } from "./model.ts";
import { marketFindings, mergeMarketFindings } from "./marketChecks.ts";
import { useActionPrices } from "./useActionPrices.ts";
export { useClock, useTolerance } from "./preferences.ts";

// ---- the checks ----

export interface Checks {
  state: "loading" | "error" | "ready";
  /** The last read failed; the rows shown are the last ones read. */
  stale: boolean;
  initialError: boolean;
  assets: AssetRef[];
  checks: PriceChecks;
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

export function useChecks(p: ProposalView): Checks {
  const { keys, toleranceBps, now, prices, markets, pending } = useActionPrices(p.multisig, p.actions);
  const served = useIntel({ multisig: p.multisig, index: p.index });
  const pools = usePools({ mint: keys.poolMint }, { enabled: !!keys.poolMint });
  const checks = usePriceChecks({ mints: keys.assets.map(a => a.mint), prices: prices.data, now, maxAgeMs: FRESH_MS });
  const local = marketFindings({
    actions: p.actions, prices: prices.data ?? {}, markets: markets.data ?? [], pools: pools.data ?? [],
    checks: checks.byMint, now, toleranceBps,
  });
  const findings = mergeMarketFindings(served.data ?? [], local)
    .filter(f => p.read.match || f.check !== "endpoint.mismatch");
  if (!p.read.match) findings.push(checkEndpointMismatch(p.read));
  if (served.isError && local.length > 0) {
    findings.push({ check: "data.unavailable", verdict: "review", title: "Some checks are unavailable", inputs: {}, sources: [] });
  }
  const views = viewsOf(findings, { actions: p.actions, now });
  const state = served.isError && !served.data && !local.length ? "error"
    : served.isLoading || (served.isPending && !served.isError) || pending || (!!keys.poolMint && pools.isLoading) ? "loading" : "ready";
  const queries = [served, ...(keys.mints.length ? [prices] : []), ...(keys.poolMint ? [pools] : []), ...(keys.needsPerps ? [markets] : [])];
  const ranAt = Math.max(0, ...queries.map((q) => q.dataUpdatedAt));
  const run = async () => {
    await Promise.all([checks.refresh(), ...queries.map(q => q.refetch({ cancelRefetch: false }))]);
  };

  return {
    state,
    initialError: served.isError && !served.data,
    stale: served.isError || queries.some(q => q.isRefetchError),
    checks, assets: keys.assets,
    views,
    summary: summarize(views),
    toleranceBps,
    appliedText: appliedTolerance(findings),
    ranAt,
    now,
    running: checks.running || queries.some((q) => q.isFetching),
    run,
  };
}
