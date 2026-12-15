import {
  DEFAULT_MAX_AGE_MS, USDC_MINT, WRAPPED_SOL_MINT, freshPools, sizeConcentrationSale, usable,
} from "@opensquadron/agent";
import { add, compare, divide, multiply, toRaw, tokenSideReserveUsd } from "@opensquadron/risk";
import { liveMarket } from "../../data/live/market.ts";

export async function observe(serverUrl: string, cancel: AbortSignal) {
  const signal = AbortSignal.any([cancel, AbortSignal.timeout(12_000)]);
  const market = liveMarket({serverUrl}, signal);
  const [prices, pools] = await Promise.all([
    market.prices(["SOL", USDC_MINT]), market.pools(WRAPPED_SOL_MINT),
  ]);
  return {prices, pools};
}

export function decide(snapshot: Awaited<ReturnType<typeof observe>>, limit: number, impact: number, now: number) {
  const { prices } = snapshot;
  const sol = prices.SOL;
  const cash = prices[USDC_MINT];
  if (!usable(sol, now, DEFAULT_MAX_AGE_MS) || !usable(cash, now, DEFAULT_MAX_AGE_MS)) {
    return {stop: "Waiting for fresh CoinGecko prices for both SOL and USDC."} as const;
  }
  // Only direct pairs contribute to this estimate. SOL pools against unrelated tokens cannot back a USDC exit.
  const pairs = freshPools(snapshot.pools, now, DEFAULT_MAX_AGE_MS).filter(p =>
    ((p.baseMint === WRAPPED_SOL_MINT && p.quoteMint === USDC_MINT) ||
     (p.quoteMint === WRAPPED_SOL_MINT && p.baseMint === USDC_MINT)) && compare(p.reserveUsd, "0") > 0);
  const pools = [...new Map(pairs.map(p => [p.pool, p])).values()];
  if (!pools.length) return {stop: "Waiting for fresh SOL / USDC pool reserves. No trade sized."} as const;
  const value = multiply("1000", sol.value);
  const navUsd = add(value, multiply("25000", cash.value));
  const breach = compare(multiply(value, "100"), multiply(navUsd, String(limit))) > 0;
  // The policy changes the decision, never the displayed portfolio weight.
  const share = divide(multiply(value, "100"), navUsd, {places: 2, rounding: "halfEven"});
  const evidence = {share, navUsd, sol, cash, pools, reserve: tokenSideReserveUsd(pools, WRAPPED_SOL_MINT)};
  if (!breach) return {...evidence, sale: null};
  const result = sizeConcentrationSale({
    now, maxAgeMs: DEFAULT_MAX_AGE_MS, slippageBps: 50,
    policy: { maxSingleAssetPct: limit, maxPoolImpactBps: impact },
    quote: {mint: USDC_MINT, decimals: 6, symbol: "USDC"},
    market: {provider: "coingecko", prices, pools: {SOL: pools}, gaps: [], observedAt: now},
    assessment: {
      navUsd, valueByAsset: {SOL: value},
      balances: [{vaultIndex: 0,
        asset: {mint: "SOL", decimals: 9, symbol: "SOL"}, amount: toRaw("1000", 9, "floor"),
        price: sol, valueUsd: value}],
    },
  }, "SOL");
  if (!result.ok) return {stop: result.reason} as const;
  return {...evidence, sale: result.sale};
}
