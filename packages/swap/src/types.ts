/**
 * Core types, constants, and typed refusals for `@opensquadron/swap`.
 *
 * All money and token amounts stay as exact decimal strings (`Exact`) or raw integer
 * strings (`U64`) / `bigint`. No float arithmetic is ever used on amounts or prices.
 */
import type { Address, AssetRef, BuildEnv, DecodedAction, Exact, InnerPlan, Ix, U64 } from "@opensquadron/contracts";

export const JUPITER_AGGREGATOR_PROGRAM_ID: Address = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
export const SYSTEM_PROGRAM_ID: Address = "11111111111111111111111111111111";
export const COMPUTE_BUDGET_PROGRAM_ID: Address = "ComputeBudget111111111111111111111111111111";
export const ASSOCIATED_TOKEN_PROGRAM_ID: Address = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
export const WSOL_MINT: Address = "So11111111111111111111111111111111111111112";
export const USDC_MINT: Address = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

export const BPS_DENOMINATOR = 10_000;
export const DEFAULT_SLIPPAGE_BPS = 50;
export const DEFAULT_MAX_SLIPPAGE_BPS = 500;
export const DEFAULT_MAX_ACCOUNTS = 48;
export const DEFAULT_SIMULATION_MAX_DRIFT_BPS = 100; // 1.00% below quote
export const RECOMMENDED_EXECUTE_HEAP_BYTES = 262_144;
export const MAX_SQUADS_BUFFER_BYTES = 10_128;
export const MAX_SOLANA_TX_ACCOUNTS = 64;
export const MAX_SOLANA_PACKET_BYTES = 1232;

export const KEYLESS_JUPITER_HOST = "api.jup.ag";
export const JUPITER_BUILD_URL = "https://" + KEYLESS_JUPITER_HOST + "/swap/v2/build";
/** Historical endpoint recorded by G-S1. This value never controls a network request. */
export const GATE_JUPITER_HOST = "lite-api.jup.ag";
export const DEFAULT_QUOTE_PATH = "/swap/v1/quote";
export const DEFAULT_SWAP_INSTRUCTIONS_PATH = "/swap/v1/swap-instructions";

/** Known Jito tip accounts stripped from Jupiter swap responses before entering a vault message. */
export const JITO_TIP_ACCOUNTS: ReadonlySet<Address> = new Set<Address>([
  "96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5",
  "HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe",
  "Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY",
  "ADaUMid9yfUytqMBgopwjb2DTLSokTSzL1zt6iGPaS49",
  "DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLWNDXjh",
  "ADuUkR4vqLUMWXxW9gh6D6L8pMSawimctcNZ5pGwDcEt",
  "DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL",
  "3AVi9Tg9Uo68tJfuvoKvqKNWKkC5wPdSSdeBnizKZ6jT",
]);

/** Tip and MEV-guard programs stripped from Jupiter swap responses. */
export const TIP_PROGRAMS: ReadonlySet<Address> = new Set<Address>([
  "T1pyyaTNZsKv2WcRAB8oVnk93mLJw2XzjtVYqCsaHqt",
  "jitodontfront111111111111111111111111111111",
]);

export type SwapRefusalCode =
  | "GATE_UNAVAILABLE"
  | "DEX_NOT_ALLOWED"
  | "QUOTE_DRIFT_BELOW_MINIMUM"
  | "SIMULATION_OUTPUT_TOO_LOW"
  | "MIN_BUY_NOT_MET"
  | "SLIPPAGE_OUT_OF_RANGE"
  | "ROUTE_UNAVAILABLE"
  | "UNSAFE_INSTRUCTIONS"
  | "MESSAGE_TOO_LARGE"
  | "DECODE_MISMATCH"
  | "API_ERROR";

export const SWAP_REFUSAL_CODES = [
  "GATE_UNAVAILABLE",
  "DEX_NOT_ALLOWED",
  "QUOTE_DRIFT_BELOW_MINIMUM",
  "SIMULATION_OUTPUT_TOO_LOW",
  "MIN_BUY_NOT_MET",
  "SLIPPAGE_OUT_OF_RANGE",
  "ROUTE_UNAVAILABLE",
  "UNSAFE_INSTRUCTIONS",
  "MESSAGE_TOO_LARGE",
  "DECODE_MISMATCH",
  "API_ERROR",
] as const satisfies readonly SwapRefusalCode[];

export interface SwapAttemptSummary {
  readonly mode: "routed" | "direct";
  readonly ok: boolean;
  readonly routeLabels?: readonly string[];
  readonly refusalCode?: SwapRefusalCode;
  readonly detail?: string;
}

export type SwapRefusal =
  | {
      readonly code: "GATE_UNAVAILABLE";
      readonly message: string;
      readonly reason: string;
    }
  | {
      readonly code: "DEX_NOT_ALLOWED";
      readonly message: string;
      readonly disallowedDexes: readonly string[];
      readonly routeLabels: readonly string[];
      readonly allowedDexes: readonly string[];
      readonly disallowedProgramIds?: readonly Address[];
      readonly attempts?: readonly SwapAttemptSummary[];
    }
  | {
      readonly code: "QUOTE_DRIFT_BELOW_MINIMUM";
      readonly message: string;
      readonly frozenMinOutRaw: U64;
      readonly freshOutRaw: U64;
      readonly originalQuotedOutRaw?: U64;
      readonly shortfallRaw: U64;
      readonly driftBps?: number;
      readonly maxDriftBps?: number;
    }
  | {
      readonly code: "SIMULATION_OUTPUT_TOO_LOW";
      readonly message: string;
      readonly quotedOutRaw: U64;
      readonly frozenMinOutRaw: U64;
      readonly simulatedOutRaw: U64;
      readonly shortfallRaw: U64;
      readonly belowQuoteBps: number;
      readonly maxBelowQuoteBps: number;
    }
  | {
      readonly code: "MIN_BUY_NOT_MET";
      readonly message: string;
      readonly requiredMinBuyRaw: U64;
      readonly frozenMinOutRaw: U64;
      readonly attempts?: readonly SwapAttemptSummary[];
    }
  | {
      readonly code: "SLIPPAGE_OUT_OF_RANGE";
      readonly message: string;
      readonly slippageBps: number;
      readonly maxSlippageBps: number;
    }
  | {
      readonly code: "ROUTE_UNAVAILABLE";
      readonly message: string;
      readonly attempts?: readonly SwapAttemptSummary[];
    }
  | {
      readonly code: "UNSAFE_INSTRUCTIONS";
      readonly message: string;
      readonly reason: string;
      readonly programId?: Address;
      readonly account?: Address;
      readonly attempts?: readonly SwapAttemptSummary[];
    }
  | {
      readonly code: "MESSAGE_TOO_LARGE";
      readonly message: string;
      readonly estimatedBytes?: number;
      readonly distinctAccounts?: number;
      readonly attempts?: readonly SwapAttemptSummary[];
    }
  | {
      readonly code: "DECODE_MISMATCH";
      readonly message: string;
      readonly reason: string;
      readonly attempts?: readonly SwapAttemptSummary[];
    }
  | {
      readonly code: "API_ERROR";
      readonly message: string;
      readonly status?: number;
      readonly endpoint?: string;
      readonly attempts?: readonly SwapAttemptSummary[];
    };

export class SwapRefusalError extends Error {
  readonly code: SwapRefusalCode;
  readonly refusal: SwapRefusal;

  constructor(refusal: SwapRefusal) {
    super(refusal.message);
    this.name = "SwapRefusalError";
    this.code = refusal.code;
    this.refusal = refusal;
  }
}

export function isSwapRefusalError(error: unknown): error is SwapRefusalError {
  return error instanceof SwapRefusalError;
}

/** One DEX program that passed the live G-S1 gate inside a Squads vault transaction. */
export interface AllowedDexEntry {
  readonly programId: Address;
  readonly label: string;
  readonly routes: readonly string[];
  readonly maxInvokeLevel: number | null;
}

/** Parsed G-S1 evidence for the historical endpoints and DEX allow-list. */
export interface SwapGatePolicy {
  readonly gate: "G-S1";
  readonly host: string;
  readonly baseUrl: string;
  readonly quotePath: string;
  readonly swapInstructionsPath: string;
  readonly keyNeeded: false;
  readonly allowedDexes: readonly AllowedDexEntry[];
  readonly allowedLabels: ReadonlySet<string>;
  readonly allowedProgramIds: ReadonlySet<Address>;
  readonly failedProgramIds: ReadonlySet<Address>;
  readonly failedLabels: ReadonlySet<string>;
  readonly recommendedHeapBytes: number;
}

/** Normalized exact-in quote from a historical V1 receipt or a V2 build. */
export interface JupiterRoutePlanStep {
  readonly swapInfo: {
    readonly ammKey: Address;
    readonly label?: string;
    readonly inputMint: Address;
    readonly outputMint: Address;
    readonly inAmount: U64;
    readonly outAmount: U64;
    readonly feeAmount?: U64;
    readonly feeMint?: Address;
  };
  readonly percent?: number;
  readonly bps?: number | null;
}

export interface JupiterQuoteResponse {
  readonly inputMint: Address;
  readonly inAmount: U64;
  readonly outputMint: Address;
  readonly outAmount: U64;
  readonly otherAmountThreshold: U64;
  readonly swapMode: string;
  readonly slippageBps: number;
  readonly platformFee: unknown;
  readonly priceImpactPct?: string;
  readonly routePlan: readonly JupiterRoutePlanStep[];
  readonly contextSlot?: number;
  /** V2 blockhash metadata, checked for stale responses only. */
  readonly fetchedAt?: number;
  readonly [key: string]: unknown;
}

/** Instruction fields shared by the Jupiter V1 and V2 formats. */
export interface JupiterApiAccountMeta {
  readonly pubkey: Address;
  readonly isSigner: boolean;
  readonly isWritable: boolean;
}

export interface JupiterApiInstruction {
  readonly programId: Address;
  readonly accounts: readonly JupiterApiAccountMeta[];
  readonly data: string;
}

export interface JupiterSwapInstructionsResponse {
  readonly tokenLedgerInstruction?: JupiterApiInstruction | null;
  readonly computeBudgetInstructions?: readonly JupiterApiInstruction[];
  readonly setupInstructions?: readonly JupiterApiInstruction[];
  readonly swapInstruction?: JupiterApiInstruction | null;
  readonly cleanupInstruction?: JupiterApiInstruction | null;
  readonly otherInstructions?: readonly JupiterApiInstruction[];
  readonly addressLookupTableAddresses?: readonly Address[];
  readonly computeUnitLimit?: number;
  readonly [key: string]: unknown;
}

export type SwapAction = Extract<DecodedAction, { kind: "swap" }>;

/** Context matching `@opensquadron/decode`'s `DecodeContext` without importing decode at runtime. */
export interface SwapDecodeContext {
  readonly assets?: ReadonlyMap<Address, AssetRef>;
  readonly tokenAccounts?: ReadonlyMap<Address, AssetRef>;
}

export interface SwapDecodeResult {
  readonly actions: DecodedAction[];
  readonly flags: never[];
}

export type JupiterSwapVariant =
  | "route"
  | "shared_accounts_route"
  | "route_v2"
  | "shared_accounts_route_v2";

export interface DecodedSwapDetails {
  readonly variant: JupiterSwapVariant;
  readonly user: Address;
  readonly sourceAccount: Address;
  readonly destAccount: Address;
  readonly sourceMint: Address;
  readonly destMint: Address;
  readonly sourceTokenProgram?: Address;
  readonly destTokenProgram: Address;
  readonly inAmountRaw: U64;
  readonly quotedOutAmountRaw: U64;
  readonly minBuyAmountRaw: U64;
  readonly slippageBps: number;
  readonly venues: readonly string[];
  readonly action: SwapAction;
}

export interface StrippedInstructionsReport {
  readonly computeBudgetCount: number;
  readonly tipCount: number;
  readonly strippedProgramIds: readonly Address[];
  readonly strippedAccounts: readonly Address[];
}

export interface PreparedSwapInstructions {
  readonly instructions: Ix[];
  readonly lookupTables: Address[];
  readonly swapInstruction: Ix;
  readonly stripped: StrippedInstructionsReport;
  readonly wrapsSol: boolean;
  readonly unwrapsSol: boolean;
  readonly distinctAccounts: number;
  readonly estimatedInnerBytes: number;
}

export interface SwapBuildRequest {
  readonly env: BuildEnv;
  readonly sell: AssetRef;
  readonly buy: AssetRef;
  /** Raw atomic units of `sell` (exact u64 decimal integer string). */
  readonly sellAmount: U64;
  /** Optional minimum raw atomic units of `buy` the caller requires. */
  readonly minBuyAmount?: U64;
  /** Slippage tolerance in basis points (e.g. 50 = 0.5%). */
  readonly maxSlippageBps: number;
  /** Force direct routes immediately without attempting a routed path first. */
  readonly onlyDirectRoutes?: boolean;
  /** Maximum accounts requested from Jupiter (default 48). */
  readonly maxAccounts?: number;
  /** Pass allow-listed DEX labels to Jupiter's quote query (default true). Allow-list is always verified on the response. */
  readonly constrainQuoteToAllowList?: boolean;
  /** Optional proposal memo carried on the resulting InnerPlan. */
  readonly memo?: string;
}

export interface SwapPlanResult {
  readonly plan: InnerPlan;
  readonly attempt: "routed" | "direct" | "direct-fallback";
  readonly attempts: readonly SwapAttemptSummary[];
  readonly quote: JupiterQuoteResponse;
  readonly swapInstructions: JupiterSwapInstructionsResponse;
  readonly decoded: DecodedSwapDetails;
  readonly stripped: StrippedInstructionsReport;
  readonly dexLabels: readonly string[];
  readonly dexProgramIds: readonly Address[];
  readonly quotedOutRaw: U64;
  readonly frozenMinOutRaw: U64;
  readonly slippageBps: number;
  readonly recommendedHeapBytes: number;
  readonly distinctAccounts: number;
  readonly estimatedInnerBytes: number;
}
