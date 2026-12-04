/**
 * What other screens may use from the market folder. S05 Overview shows `MarketStrip` between its
 * metric grid and "Needs you"; S06's asset detail shows `AssetMarketStats`; the shell's SOL price chip
 * opens the drawer at `dataSourcesHref`. These integrations are change requests (README.md).
 */
export { MarketStrip, StripView, assetHref } from "./Strip.tsx";
export { AssetMarketStats } from "./Stats.tsx";
export { DataSources, DataSourcesPanel } from "./Sources.tsx";
export { marketHref, sourcesHref as dataSourcesHref } from "./Market.tsx";
export { useMarket } from "./useMarket.ts";
