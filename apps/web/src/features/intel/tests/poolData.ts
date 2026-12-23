import type { PoolLiquidity } from "@opensquadron/contracts";
import { VERIFIED_USDC_MINT, WRAPPED_SOL_MINT } from "../../../data/live/tokens.ts";
import { PINNED_NOW } from "../../proposals/tests/support.ts";

// Off-network inputs. A different provider for the first pool exposes an order-dependent join.
export const DEEP: PoolLiquidity = {
  pool: "GBeYyAZrJdA16ye4U9yDmBXu3PrnR4FoC6D7jYbS1mJd", dex: "Whirlpool",
  baseMint: VERIFIED_USDC_MINT, quoteMint: WRAPPED_SOL_MINT, reserveUsd: "100000.00345", volume24hUsd: "12.2",
  source: "dexscreener", observedAt: PINNED_NOW - 19_000,
};
export const SMALL: PoolLiquidity = {
  ...DEEP, pool: "9VJ7jGHX45H24f3oa2bkcvyKHTJfvrHvQvuu4U4qiNQ5", dex: "Other market",
  baseMint: WRAPPED_SOL_MINT, quoteMint: VERIFIED_USDC_MINT, reserveUsd: "30", source: "jupiter", observedAt: PINNED_NOW - 180_000,
};
