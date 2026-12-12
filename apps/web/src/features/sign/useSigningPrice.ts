import type { DecodedAction } from "@opensquadron/contracts";
import { useQuery } from "@tanstack/react-query";
import { useSettings } from "../../app/index.ts";
import { usePools, usePrices } from "../../data/api/index.ts";
import { marketKeys } from "../intel/marketChecks.ts";
import { useTolerance } from "../intel/preferences.ts";
import { usePriceGate } from "../intel/usePriceGate.ts";
import type { PriceGate } from "../intel/priceGate.ts";
import { swapPolicy } from "../swap/policy.ts";
import type { StoredSwap } from "./swap.ts";
import { signingGate } from "./swapMarket.ts";
import type { SigningGate } from "./swapMarket.ts";

export function useSigningPrice(multisig: string, actions: readonly DecodedAction[], swap?: StoredSwap) {
  const { settings } = useSettings();
  const [personal] = useTolerance(multisig);
  const device = usePriceGate(multisig, actions);
  const { poolMint, mints } = marketKeys(swap ? [swap.action] : []);
  const prices = usePrices({ mints }, { enabled: !!swap });
  const pools = usePools({ mint: poolMint }, { enabled: !!swap && !!poolMint });
  const policy = useQuery({
    queryKey: ["sign-swap-policy", settings.network, settings.serverUrl, multisig, swap?.digest],
    enabled: !!swap, retry: false, queryFn: ({ signal }) => swapPolicy(settings, swap!, signal),
  });
  function evaluate(base: PriceGate, p = prices, d = pools, auth: Pick<typeof policy, "isLoading" | "isError" | "data"> = policy): SigningGate {
    if (!swap) return base;
    if (base.state === "pending" || p.isLoading || d.isLoading || auth.isLoading) {
      return { state: "pending", key: "", message: "Checking prices and squadron policy…" };
    }
    if (settings.network !== "mainnet-beta") {
      return { state: "stop", key: "network", blocked: true, message: "Swaps require Solana mainnet." };
    }
    return signingGate({
      action: swap.action, device: base, personal, localOnly: !settings.serverUrl,
      prices: p.isError ? {} : p.data ?? {}, pools: d.isError ? [] : d.data ?? [],
      policy: auth.isError ? undefined : auth.data, now: Date.now(),
    });
  }
  return {
    gate: evaluate(device.gate),
    current: () => evaluate(device.current()),
    refresh: async (candidate?: StoredSwap): Promise<SigningGate> => {
      if (!swap) return device.refresh();
      const opts = { cancelRefetch: false };
      const [base, p, d, auth] = await Promise.all([
        device.refresh(), prices.refetch(opts), poolMint ? pools.refetch(opts) : pools,
        candidate ? swapPolicy(settings, candidate).then(data => ({ data, isLoading: false, isError: false })) : policy.refetch(opts),
      ]);
      return evaluate(base, p, d, auth);
    },
  };
}
