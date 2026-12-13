/**
 * S16 and S17. Registered by folder: the market screen is listed in navigation; one asset's stats and
 * the data sources drawer open from it and from deep links.
 */
// The wording table's package reads the Buffer API while it loads; the data layer's shim goes first.
import "../../data/live/runtime.ts";
import "@opensquadron/ui-tokens/tokens.css";
import { lazy } from "react";

const AssetPage = lazy(() => import("./Market.tsx").then(m => ({ default: m.AssetPage })));
const Market = lazy(() => import("./Market.tsx").then(m => ({ default: m.Market })));

export const path = "/s/:multisig/market";
export const title = "Market";
export const nav = { order: 45 };
export const element = <Market sources={false} />;
export const routes = [
  { path: "/s/:multisig/market/:symbol", title: "Market", element: <AssetPage /> },
  { path: "/s/:multisig/data-sources", title: "Data sources", element: <Market sources /> },
];
