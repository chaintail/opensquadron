/**
 * @opensquadron/market: Market data providers: CoinGecko, CoinMarketCap, the composite reader and keyless sources.
 *
 * Each area under src/<area>/ is owned by one task and exports its public names from its own index.
 * Other packages import this package by name, never by deep path.
 */
export * from "./coingecko/index.ts";
export * from "./cmc/index.ts";
export * from "./composite/index.ts";
export * from "./keyless/index.ts";
