/**
 * @opensquadron/swap: Jupiter aggregator route to an InnerPlan, G-S1 DEX allow-list
 * enforcement, direct-route second try, quote-drift re-check, and Jupiter v6 swap decode.
 *
 * Other packages import this package by name, never by deep path.
 */
export {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  BPS_DENOMINATOR,
  COMPUTE_BUDGET_PROGRAM_ID,
  DEFAULT_MAX_ACCOUNTS,
  DEFAULT_MAX_SLIPPAGE_BPS,
  DEFAULT_QUOTE_PATH,
  DEFAULT_SIMULATION_MAX_DRIFT_BPS,
  DEFAULT_SLIPPAGE_BPS,
  DEFAULT_SWAP_INSTRUCTIONS_PATH,
  isSwapRefusalError,
  JITO_TIP_ACCOUNTS,
  JUPITER_AGGREGATOR_PROGRAM_ID,
  KEYLESS_JUPITER_HOST,
  JUPITER_BUILD_URL,
  MAX_SOLANA_PACKET_BYTES,
  MAX_SOLANA_TX_ACCOUNTS,
  MAX_SQUADS_BUFFER_BYTES,
  RECOMMENDED_EXECUTE_HEAP_BYTES,
  SWAP_REFUSAL_CODES,
  SwapRefusalError,
  SYSTEM_PROGRAM_ID,
  TIP_PROGRAMS,
  USDC_MINT,
  WSOL_MINT,
} from "./types.ts";
export type {
  AllowedDexEntry,
  DecodedSwapDetails,
  JupiterApiAccountMeta,
  JupiterApiInstruction,
  JupiterQuoteResponse,
  JupiterRoutePlanStep,
  JupiterSwapInstructionsResponse,
  JupiterSwapVariant,
  PreparedSwapInstructions,
  StrippedInstructionsReport,
  SwapAction,
  SwapAttemptSummary,
  SwapBuildRequest,
  SwapDecodeContext,
  SwapDecodeResult,
  SwapGatePolicy,
  SwapPlanResult,
  SwapRefusal,
  SwapRefusalCode,
} from "./types.ts";

export { minimumOutRaw, rawToExact } from "./bytes.ts";
export {
  assertDecodedVenuesAllowed,
  assertRouteAllowed,
  assertSwapInstructionProgramsAllowed,
  checkRouteAllowList,
  extractRouteLabels,
  parseSwapGate,
} from "./gate.ts";
export type { RouteAllowListCheck } from "./gate.ts";

export {
  decodeSwap,
  decodeSwapDetails,
  decodeSwapInstruction,
  JUPITER_EVENT_AUTHORITY,
  jupiterProgramAuthority,
} from "./decode.ts";

export { prepareSwapInstructions } from "./instructions.ts";
export type { PrepareSwapInstructionsInput } from "./instructions.ts";

export {
  assertQuoteDrift,
  assertSimulatedOutput,
  checkQuoteDrift,
  checkSimulatedOutput,
  recheckProposalQuoteDrift,
} from "./drift.ts";
export type {
  QuoteDriftCheck,
  QuoteDriftInput,
  RecheckQuoteDriftInput,
  RecheckQuoteDriftResult,
  SimulatedOutputCheck,
  SimulatedOutputInput,
} from "./drift.ts";

export { createJupiterClient } from "./client.ts";
export type {
  JupiterClientOptions,
  JupiterSwapClient,
  QuoteQueryParams,
  JupiterBuild,
  JupiterBuildQuery,
} from "./client.ts";

export { buildSwapPlan, buildSwapPlanFromQuote, createSwapPlanner } from "./builder.ts";
export type { BuildSwapFromQuoteInput, SwapBuilderDeps } from "./builder.ts";

export { parseJupiterBuild } from "./buildResponse.ts";

export { verifyVaultSwap } from "./vaultRoute.ts";
export type { VerifyVaultSwapInput } from "./vaultRoute.ts";
