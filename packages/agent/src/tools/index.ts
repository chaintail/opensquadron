/**
 * @opensquadron/agent / tools
 *
 * The agent's deterministic tools (PLAN section 3.7 steps 1 to 4): treasury snapshot, CoinGecko prices and
 * pools, policy evaluation, a rebalance swap sized to restore a rule and capped by the pool-impact cap
 * (tranches when the cap binds), and a hedge sized by `@opensquadron/risk`. The draft and signing step lives
 * in the server export. With no CoinGecko reading the tools return `advised` and no option.
 */
export { USDC, evaluateOptionPolicy, runTools, sizeOptions, swapExecutionDiscountBps } from "./options.ts";
export type { OptionPolicyCheck, OptionPolicyContext, RunToolsInput, SizeOptionsInput } from "./options.ts";
export { DEFAULT_MAX_AGE_MS, USDC_MINT, WRAPPED_SOL_MINT, freshPools, namedInputs, poolMint, readCoinGecko, readTreasury, usable } from "./read.ts";
export { assessTreasury, assetKey } from "./assess.ts";
export type { AssessResult, Assessment } from "./assess.ts";
export { concentrationSaleUsd, proceedsSaleUsd, sizeConcentrationSale, sizeRunwaySales } from "./rebalance.ts";
export type { SaleContext, SaleResult } from "./rebalance.ts";
export { adversePriceDiscountBps, sizeHedges } from "./hedge.ts";
export type { HedgeContext } from "./hedge.ts";
export { EPHEMERAL_SIGNERS, buildEnv, nextTransactionIndex } from "./env.ts";
export { compileVaultMessage, vaultMessageBytes, vaultMessageCandidates } from "./message.ts";
export type { LookupTables } from "./message.ts";
export type {
  HedgeVenues, MarketRead, PolicyExtras, RefusedOption, SaleSize, SwapPlanRequest, SwapPlanner, ToolsConfig, ToolsResult, TreasuryRead, TreasurySource,
} from "./types.ts";
