/**
 * @opensquadron/market / composite
 *
 * One reader over the market providers: a cache, the gap between providers in basis points, a
 * staleness verdict of its own and the call log. Import `createCompositeMarket` and `createCallLog`
 * from `@opensquadron/market`.
 */
export { createCompositeMarket } from "./market.ts";
export type { CompositeMarket, CompositeOptions, CompositeReading, Disagreement, MarketSource, MarketSourceId } from "./market.ts";
export { createCallLog, loggedEndpoint } from "./calllog.ts";
export type { CallLog, CallLogOptions, EndpointSummary } from "./calllog.ts";
export { gapBpsRoundUp } from "./decimal.ts";
