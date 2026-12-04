/**
 * Perps venue contracts. PLAN section 4.2, "venues".
 */
import { z } from "zod";
import { AddressSchema, ExactSchema, IxSchema, ReadingExactSchema, SigSchema, U64Schema, UnixMsSchema, VenueIdSchema } from "./base.ts";
import type { Address, Exact, Ix, Reading, Sig, U64, UnixMs, VenueId } from "./base.ts";
import { AssetRefSchema, DecodedActionSchema, SideSchema, SettleModeSchema } from "./decode.ts";
import type { AssetRef, DecodedAction } from "./decode.ts";
import type { Rpc } from "./rpc.ts";
import type { SimReason } from "./squads.ts";

// ---- types ----

export type PerpSymbol = "SOL" | "BTC" | "ETH";
export interface Ctx {
  rpc: Rpc;
  now: UnixMs;
}
export interface BuildEnv {
  multisig: Address;
  vault: Address;
  vaultIndex: number;
  transactionIndex: U64;
  transactionPda: Address;
  ephemeralSigners: Address[];
  timeLockSec: number;
}
export interface InnerPlan {
  vaultIndex: number;
  instructions: Ix[];
  lookupTables: Address[];
  ephemeralSigners: number;
  actions: DecodedAction[];
  priceBand?: { limitPrice: Exact; referencePrice: Exact; bandBps: number };
  memo?: string;
}
export interface OuterPrelude {
  instructions: Ix[];
  lookupTables: Address[];
  computeUnitLimit: number;
  heapBytes?: number;
}
export interface VaultTxRef {
  multisig: Address;
  transactionIndex: U64;
  actions: DecodedAction[];
}
export interface VenueCapabilities {
  maturity: "production" | "experimental";
  settle: "sync" | "keeper";
  symbols: PerpSymbol[];
  needsOnboarding: boolean;
  carryModel: "funding" | "borrow";
  collateralCapUsd?: Exact;
}
export interface PerpMarket {
  venue: VenueId;
  symbol: PerpSymbol;
  mark: Reading<Exact>;
  feeBps: number;
  carryAprPct: Reading<Exact>; // signed: positive means a short earns
  maxSizeUsd: Exact;
  minCollateralUsd: Exact;
  maxLeverage: Exact;
  active: boolean;
  /** v1.1. The minimum collateral, or `{ state: "unknown" }` when it is not known; then `minCollateralUsd` is not a minimum. */
  minCollateral?: PerpMinimum;
  /** v1.1. Terms per side and collateral, when they differ from the single figures above. */
  sides?: PerpMarketSide[];
}
/** v1.1. A venue minimum that is either known or explicitly unknown. */
export type PerpMinimum = { state: "known"; usd: Exact } | { state: "unknown" };
/**
 * v1.1. Terms of one side of a market with one collateral asset. The top-level `feeBps`, `carryAprPct`
 * and `maxSizeUsd` of `PerpMarket` stay as they are; this list adds the side and collateral dimension.
 */
export interface PerpMarketSide {
  side: "long" | "short";
  collateral: AssetRef;
  /** Opening fee in basis points for this side. */
  feeBps: number;
  /** Signed: positive means this side earns. */
  carryAprPct: Reading<Exact>;
  maxSizeUsd: Exact;
  /**
   * What bounds `maxSizeUsd`: `remaining` counts the venue's current aggregate headroom; `configured` uses
   * the configured aggregate cap because current headroom is not available.
   */
  maxSizeBasis: "remaining" | "configured";
  minCollateral?: PerpMinimum;
  active: boolean;
}
export interface HedgeRequest {
  symbol: PerpMarket["symbol"];
  side: "long" | "short";
  notionalUsd: Exact;
  collateralUsd: Exact;
  maxSlippageBps: number;
}
export interface PerpQuote {
  venue: VenueId;
  request: HedgeRequest;
  sizeBase: Exact;
  expectedPrice: Exact;
  limitPrice: Exact;
  feeUsd: Exact;
  carryAprPct: Exact;
  liquidationPrice: Exact;
  warnings: string[];
  observedAt: UnixMs;
}
export interface PerpPosition {
  venue: VenueId;
  symbol: string;
  side: "long" | "short";
  account: Address;
  owner: Address;
  sizeBase: Exact;
  notionalUsd: Exact;
  entryPrice: Exact;
  markPrice: Exact;
  collateralUsd: Exact;
  unrealizedPnlUsd: Exact;
  liquidationPrice: Exact;
  leverage: Exact;
  health: Exact;
  pending?: Settlement;
  /** v1.3. Mint of the token the venue holds as this position's collateral. */
  collateralMint?: Address;
  /** v1.3. Charges accrued and not yet paid, in USD (borrow interest, funding owed): what `equityUsd` subtracts. */
  accruedFeesUsd?: Exact;
  /** v1.3. Fee to close the whole position at `markPrice` now, in USD. Not subtracted from `equityUsd`. */
  closeFeeUsd?: Exact;
  /** v1.3. Net account equity in USD: `collateralUsd + unrealizedPnlUsd - accruedFeesUsd`, signed. A NAV after fees uses this figure. */
  equityUsd?: Exact;
}
export type Settlement =
  | { state: "filled"; fillSig?: Sig }
  | { state: "pending"; request: Address; expiresAt: UnixMs }
  | { state: "refundPending"; request: Address }
  | { state: "refunded"; reason: string; refundSig?: Sig }
  | { state: "failed"; code: string; retryable: boolean };
export interface VenueStatus {
  ok: boolean;
  tradable: boolean;
  closePath: boolean;
  onboarded?: boolean;
  reasons: string[];
  pins: Record<string, Address>;
}
export interface Onboarding {
  // web only; never a PreparedTx; the venue's API co-signs and submits
  build(c: Ctx, vault: Address, feePayer: Address): Promise<{ txB64: string; submitUrl: string }>;
  confirm(c: Ctx, vault: Address): Promise<boolean>;
}
export interface PerpsVenue {
  readonly id: VenueId;
  readonly capabilities: VenueCapabilities;
  readonly onboarding?: Onboarding;
  status(c: Ctx, vault?: Address): Promise<VenueStatus>;
  markets(c: Ctx): Promise<PerpMarket[]>;
  quote(c: Ctx, r: HedgeRequest): Promise<PerpQuote>;
  positions(c: Ctx, vault: Address): Promise<PerpPosition[]>;
  buildOpen(c: Ctx, q: PerpQuote, e: BuildEnv): Promise<InnerPlan>;
  buildClose(c: Ctx, p: PerpPosition, fraction: Exact, maxSlippageBps: number, e: BuildEnv): Promise<InnerPlan>;
  buildCollateral?(c: Ctx, p: PerpPosition, direction: "deposit" | "withdraw", amountUsd: Exact, e: BuildEnv): Promise<InnerPlan>; // P1
  buildExit?(c: Ctx, vault: Address, e: BuildEnv): Promise<InnerPlan>;
  buildOuterPrelude(c: Ctx, t: VaultTxRef): Promise<OuterPrelude>; // empty for keeper venues
  settlement(c: Ctx, t: VaultTxRef, executeSig: Sig): Promise<Settlement>;
  decode(ix: Ix): DecodedAction | null; // never throws
  explainError(code: number): SimReason | null;
}


// ---- runtime constants ----

export const PERP_SYMBOLS = ["SOL", "BTC", "ETH"] as const satisfies readonly PerpSymbol[];
export const SETTLEMENT_STATES = ["filled", "pending", "refundPending", "refunded", "failed"] as const satisfies readonly Settlement["state"][];

// ---- schemas ----

const Bps = z.int().min(0).max(10000);

export const PerpSymbolSchema = z.enum(PERP_SYMBOLS);
export const BuildEnvSchema = z.object({
  multisig: AddressSchema,
  vault: AddressSchema,
  vaultIndex: z.int().min(0).max(255),
  transactionIndex: U64Schema,
  transactionPda: AddressSchema,
  ephemeralSigners: z.array(AddressSchema),
  timeLockSec: z.int().nonnegative(),
});
export const InnerPlanSchema = z.object({
  vaultIndex: z.int().min(0).max(255),
  instructions: z.array(IxSchema),
  lookupTables: z.array(AddressSchema),
  ephemeralSigners: z.int().min(0).max(255),
  actions: z.array(DecodedActionSchema),
  priceBand: z.object({ limitPrice: ExactSchema, referencePrice: ExactSchema, bandBps: Bps }).optional(),
  memo: z.string().optional(),
});
export const OuterPreludeSchema = z.object({
  instructions: z.array(IxSchema),
  lookupTables: z.array(AddressSchema),
  computeUnitLimit: z.int().min(0).max(1400000),
  heapBytes: z.int().min(0).max(262144).optional(),
});
export const VaultTxRefSchema = z.object({
  multisig: AddressSchema,
  transactionIndex: U64Schema,
  actions: z.array(DecodedActionSchema),
});
export const VenueCapabilitiesSchema = z.object({
  maturity: z.enum(["production", "experimental"]),
  settle: SettleModeSchema,
  symbols: z.array(PerpSymbolSchema),
  needsOnboarding: z.boolean(),
  carryModel: z.enum(["funding", "borrow"]),
  collateralCapUsd: ExactSchema.optional(),
});
export const PerpMinimumSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("known"), usd: ExactSchema }),
  z.object({ state: z.literal("unknown") }),
]);
export const PerpMarketSideSchema = z.object({
  side: SideSchema,
  collateral: AssetRefSchema,
  feeBps: Bps,
  carryAprPct: ReadingExactSchema,
  maxSizeUsd: ExactSchema,
  maxSizeBasis: z.enum(["remaining", "configured"]),
  minCollateral: PerpMinimumSchema.optional(),
  active: z.boolean(),
});
export const PerpMarketSchema = z.object({
  venue: VenueIdSchema,
  symbol: PerpSymbolSchema,
  mark: ReadingExactSchema,
  feeBps: Bps,
  carryAprPct: ReadingExactSchema,
  maxSizeUsd: ExactSchema,
  minCollateralUsd: ExactSchema,
  maxLeverage: ExactSchema,
  active: z.boolean(),
  minCollateral: PerpMinimumSchema.optional(),
  sides: z.array(PerpMarketSideSchema).optional(),
});
export const HedgeRequestSchema = z.object({
  symbol: PerpSymbolSchema,
  side: SideSchema,
  notionalUsd: ExactSchema,
  collateralUsd: ExactSchema,
  maxSlippageBps: Bps,
});
export const PerpQuoteSchema = z.object({
  venue: VenueIdSchema,
  request: HedgeRequestSchema,
  sizeBase: ExactSchema,
  expectedPrice: ExactSchema,
  limitPrice: ExactSchema,
  feeUsd: ExactSchema,
  carryAprPct: ExactSchema,
  liquidationPrice: ExactSchema,
  warnings: z.array(z.string()),
  observedAt: UnixMsSchema,
});
export const SettlementSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("filled"), fillSig: SigSchema.optional() }),
  z.object({ state: z.literal("pending"), request: AddressSchema, expiresAt: UnixMsSchema }),
  z.object({ state: z.literal("refundPending"), request: AddressSchema }),
  z.object({ state: z.literal("refunded"), reason: z.string(), refundSig: SigSchema.optional() }),
  z.object({ state: z.literal("failed"), code: z.string(), retryable: z.boolean() }),
]);
export const PerpPositionSchema = z.object({
  venue: VenueIdSchema,
  symbol: z.string(),
  side: SideSchema,
  account: AddressSchema,
  owner: AddressSchema,
  sizeBase: ExactSchema,
  notionalUsd: ExactSchema,
  entryPrice: ExactSchema,
  markPrice: ExactSchema,
  collateralUsd: ExactSchema,
  unrealizedPnlUsd: ExactSchema,
  liquidationPrice: ExactSchema,
  leverage: ExactSchema,
  health: ExactSchema,
  pending: SettlementSchema.optional(),
  collateralMint: AddressSchema.optional(),
  accruedFeesUsd: ExactSchema.optional(),
  closeFeeUsd: ExactSchema.optional(),
  equityUsd: ExactSchema.optional(),
});
export const VenueStatusSchema = z.object({
  ok: z.boolean(),
  tradable: z.boolean(),
  closePath: z.boolean(),
  onboarded: z.boolean().optional(),
  reasons: z.array(z.string()),
  pins: z.record(z.string(), AddressSchema),
});
export const OnboardingBuildSchema = z.object({ txB64: z.base64(), submitUrl: z.url() });
