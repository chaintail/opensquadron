/**
 * @opensquadron/intel / market: price, depth and provider checks for swaps and perp orders.
 */
export {
  DEFAULT_MAX_POOL_IMPACT_BPS, DEFAULT_MAX_PROVIDER_SPREAD_BPS, DEFAULT_TOLERANCE_BPS, TOLERANCE_PRESETS_BPS,
  checkMarket, checkPerpLimit, checkPoolDepth, checkProviderSpread, checkSwapMinimum,
} from "./checks.ts";
export type { MarketCheckOptions, MarketInputs, PriceReading } from "./checks.ts";
