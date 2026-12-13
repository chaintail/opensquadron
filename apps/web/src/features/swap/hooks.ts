import { useEffect, useMemo, useState } from "react";
import type { FindingVerdict, Rpc } from "@opensquadron/contracts";
import { checkMarket } from "@opensquadron/intel";
import { usePools, usePrices } from "../../data/api/index.ts";
import { useTolerance } from "../intel/useChecks.ts";
import { FRESH_MS } from "../intel/model.ts";
import { useQuery } from "@tanstack/react-query";
import { useSettings } from "../../app/index.ts";
import { policyIdentity, swapPolicy, LOCAL_ONLY } from "./policy.ts";
import type { SwapInput } from "./model.ts";
import { REFRESH_INTERVAL } from "./model.ts";
import { loadQuote, problem, quoteClient } from "./quote.ts";
import type { Quote } from "./quote.ts";

interface Response {
  key: string;
  quote?: Quote;
  error?: string;
  pending?: boolean;
}

/** Debounce input, discard obsolete replies and freeze refreshes while reviewing. */
export function useQuote(rpc: Rpc | null, input: SwapInput | null, reviewing: boolean) {
  const [response, setResponse] = useState<Response>();
  const [nonce, setNonce] = useState(0);
  const key = JSON.stringify(input);
  useEffect(() => {
    if (reviewing) return;
    if (!rpc || key === "null") {
      setResponse(undefined);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    let next: number;
    const request = async () => {
      if (signal.aborted) return;
      if (document.hidden) {
        next = window.setTimeout(request, REFRESH_INTERVAL);
        return;
      }
      setResponse(prev => ({ key, pending: true, quote: prev?.key === key ? prev.quote : undefined }));
      try {
        const quote = await loadQuote(rpc, JSON.parse(key) as SwapInput, quoteClient(signal));
        if (signal.aborted) return;
        setResponse({ key, quote });
        next = window.setTimeout(request, REFRESH_INTERVAL);
      } catch (error) {
        if (!signal.aborted) setResponse({ key, error: problem(error) });
      }
    };
    next = window.setTimeout(request, 400);
    return () => {
      controller.abort();
      window.clearTimeout(next);
    };
  }, [rpc, key, nonce, reviewing]);

  const current = response?.key === key ? response : undefined;
  return {
    quote: current?.quote, error: current?.error, loading: Boolean(rpc && input && (!current || current.pending)),
    refresh: () => { setResponse(undefined); setNonce(n => n + 1); },
  };
}

export function useMarket(multisig: string, quote: Quote | undefined, now: number) {
  const [personal] = useTolerance(multisig);
  const { settings } = useSettings();
  const policy = useQuery({
    queryKey: ["swap-policy", settings.network, settings.serverUrl, multisig, quote?.started],
    enabled: !!quote, retry: false,
    queryFn: ({ signal }) => swapPolicy(settings, quote!, signal),
  });
  const applied = policy.data;
  const tolerance = applied?.maxExecutionDiscountBps ?? personal;
  const action = quote?.action;
  const mints = useMemo(() => action ? [action.sell.mint, action.buy.mint] : [], [action]);
  const prices = usePrices({ mints }, { enabled: !!action });
  const pools = usePools({ mint: action ? (action.buy.mint === "SOL" ? action.sell.mint : action.buy.mint) : "" }, { enabled: !!action });
  const readings = useMemo(() => {
    if (!action) return [];
    try {
      return checkMarket({
        actions: [action], prices: prices.data ?? {}, pools: pools.data ?? [], maxAgeMs: FRESH_MS, now,
        toleranceBps: tolerance, maxPoolImpactBps: applied?.maxPoolImpactBps, maxProviderSpreadBps: applied?.maxProviderSpreadBps,
      });
    } catch { return []; }
  }, [action, prices.data, pools.data, now, tolerance, applied]);

  const [market, depth, spread] = readings;
  const gap = market?.inputs.underReferencePct;
  const policyWarning = !!quote && policy.isError;
  const unavailable = !!applied && (!market?.inputs.referenceMinBuyAmount || market.verdict === "stop");
  const blocked = policyWarning || unavailable;
  const pin = policyIdentity(applied ?? null);
  const loading = policy.isLoading || prices.isLoading || pools.isLoading;
  const verdict: FindingVerdict = blocked || market?.verdict === "stop" ? "stop" :
    policyWarning || !market || readings.some(f => f.verdict === "review") ? "review" : "pass";
  const reason = loading ? "Checking market prices…" : !gap ? "No fresh reference price" :
    gap === "0" ? "At market" : gap.startsWith("-") ? `${gap.slice(1)}% above market` : `${gap}% below market`;
  const warning = policyWarning ? problem(policy.error) :
    unavailable ? "This quote cannot satisfy the squadron’s market tolerance. Refresh the quote." :
    market?.verdict === "stop" ? "The minimum falls outside your market tolerance." :
    depth?.verdict === "review" && depth.inputs.reserveUsd ? "The trade is large for this pool." :
    spread?.code === "PROVIDER_SPREAD_HIGH" ? "Price providers disagree." :
    depth?.verdict === "review" && gap ? "No fresh pool depth for this pair." :
    spread?.verdict === "review" && gap ? "No second price source to compare." : "";
  return {
    market, depth, spread, tolerance, verdict, reason, warning, loading, policyWarning, blocked,
    policyIdentity: pin, localOnly: !settings.serverUrl && !blocked ? LOCAL_ONLY : null, prices: prices.data,
    toleranceSource: policyWarning ? "Policy unavailable" : applied ? "Policy tolerance" : "Device tolerance",
    key: JSON.stringify([verdict, gap, tolerance, policyWarning, pin, blocked, loading, depth?.verdict, spread?.verdict]),
  };
}

export type Market = ReturnType<typeof useMarket>;
