import type { DecodedAction } from "@opensquadron/contracts";
import { useActionPrices } from "./useActionPrices.ts";
import { priceGate } from "./priceGate.ts";

/** Recheck exact decoded trade amounts against direct prices without changing the signing read. */
export function usePriceGate(multisig: string, actions: readonly DecodedAction[]) {
  const { keys, toleranceBps, now, prices, markets, pending } = useActionPrices(multisig, actions);
  function evaluate(p: typeof prices, m: typeof markets, at: number, loading = false) {
    return priceGate({
      actions, toleranceBps, prices: p.data ?? {}, markets: m.data ?? [], now: at,
    }, loading, (!!keys.mints.length && p.isError) || (keys.needsPerps && m.isError));
  }
  const gate = evaluate(prices, markets, now, pending);
  return {
    gate,
    current: () => evaluate(prices, markets, Date.now(), pending),
    refresh: async () => {
      const [p, m] = await Promise.all([
        keys.mints.length ? prices.refetch({ cancelRefetch: false }) : prices,
        keys.needsPerps ? markets.refetch({ cancelRefetch: false }) : markets,
      ]);
      return evaluate(p, m, Date.now());
    },
  };
}
