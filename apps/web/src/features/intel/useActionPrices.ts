import { useMemo } from "react";
import type { DecodedAction } from "@opensquadron/contracts";
import { usePrices, useVenueMarkets } from "../../data/api/index.ts";
import { useClock, useTolerance } from "./preferences.ts";
import { marketKeys } from "./marketChecks.ts";

/** The panel, dock and sign sheet share the same primary quotes. Extras never replace a primary. */
export function useActionPrices(multisig: string, actions: readonly DecodedAction[]) {
  const keys = useMemo(() => marketKeys(actions), [actions]);
  const [toleranceBps] = useTolerance(multisig);
  const now = useClock(1_000);
  const prices = usePrices({ mints: keys.mints }, { enabled: keys.mints.length > 0 });
  const markets = useVenueMarkets(keys.venue ? { venue: keys.venue } : {}, { enabled: keys.needsPerps });
  const pending = (!!keys.mints.length && prices.isLoading) || (keys.needsPerps && markets.isLoading);
  return { keys, toleranceBps, now: Math.max(now, Date.now()), prices, markets, pending };
}
