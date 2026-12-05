/**
 * Decoded actions, risk flags and the wording key list. PLAN section 4.2, "decode".
 */
import { z } from "zod";
import { AddressSchema, ExactSchema, HexSchema, IxKeySchema, VenueIdSchema } from "./base.ts";
import type { Address, Exact, Ix, VenueId } from "./base.ts";

// ---- types ----

export type AssetRef = { mint: Address | "SOL"; symbol?: string; decimals: number };
export type ConfigOp =
  | "addMember"
  | "removeMember"
  | "changeThreshold"
  | "setTimeLock"
  | "setRentCollector"
  | "addSpendingLimit"
  | "removeSpendingLimit";
export type DecodedAction =
  | { kind: "transfer"; asset: AssetRef; from: Address; to: Address; amount: Exact }
  | { kind: "swap"; sell: AssetRef; buy: AssetRef; sellAmount: Exact; minBuyAmount: Exact; route: string }
  | {
      kind: "perp.open" | "perp.close";
      venue: VenueId;
      market: string;
      side: "long" | "short";
      sizeBase?: Exact;
      sizeUsd?: Exact;
      collateral?: { asset: AssetRef; amount: Exact };
      limitPrice: Exact;
      settle: "sync" | "keeper";
      account: Address;
      /** v1.4. Optional counterparty leg on a bilateral trade (portfolio account and side). */
      counterparty?: { account: Address; side: "long" | "short" };
    }
  | { kind: "perp.collateral"; venue: VenueId; direction: "deposit" | "withdraw"; asset: AssetRef; amount: Exact; account: Address }
  | { kind: "perp.account"; venue: VenueId; op: "create" | "close"; account: Address; /** v1.4. Optional rent recipient on account close. */ rentRecipient?: Address }
  | { kind: "config"; op: ConfigOp; before: string; after: string }
  | { kind: "token.authority"; op: "approve" | "setAuthority" | "closeAccount"; account: Address; to?: Address }
  | { kind: "system.takeover"; op: "assign" | "allocate"; account: Address; to?: Address }
  | { kind: "account.create" | "token.account.create" | "compute.budget" | "memo"; detail: string }
  | { kind: "unknown"; programId: Address; accounts: Ix["keys"]; dataHex: string };
export type ActionKind = DecodedAction["kind"];
/**
 * v1.3. A venue trade whose effect depends on the account state when it executes, such as a Percolator
 * NETTED trade (op 23, mode 4): the same bytes can open, close, hand off or flip exposure. It names the
 * direction and the most it may fill, never an open or a close. `account` is the taker portfolio,
 * `counterparty` the account it trades against (the matcher LP for a Percolator matcher trade),
 * `maxSizeBase` the most it may fill in the base asset and `limitPrice` the limit frozen in the instruction,
 * both exact decimals in the units of `sizeBase` and `limitPrice` of `perp.open`.
 * Not a member of `DecodedAction` in v1.3: readers that can show it parse with `DecodedActionV13Schema`.
 */
export interface PerpTradeAction {
  kind: "perp.trade";
  venue: VenueId;
  market: string;
  account: Address;
  direction: "buy" | "sell";
  maxSizeBase: Exact;
  limitPrice: Exact;
  mode: "netted";
  counterparty: Address;
  settle: "sync" | "keeper";
}
/** v1.3. `DecodedAction` plus the kinds added in v1.3. */
export type DecodedActionV13 = DecodedAction | PerpTradeAction;
export type ActionKindV13 = DecodedActionV13["kind"];
export type RiskCode =
  | "VAULT_TAKEOVER"
  | "AUTHORITY_CHANGE"
  | "TOKEN_DELEGATE_OR_CLOSE"
  | "AGENT_CONFIG_PROPOSAL"
  | "ORPHANED_SPENDING_LIMIT"
  | "PRICE_TOLERANCE_EXCEEDED"
  | "PROVIDER_SPREAD_HIGH"
  | "DATA_STALE"
  | "UNKNOWN_PROGRAM"
  | "NEW_RECIPIENT"
  | "DUPLICATE_PAYMENT"
  | "TREASURY_SHARE_HIGH"
  | "SIMULATION_FAILED"
  | "SIMULATION_CONTRADICTED"
  | "ENDPOINT_MISMATCH"
  | "STALES_PENDING_PROPOSALS"
  | "POLICY_BREACH"
  | "TOKEN_SECURITY"
  | "PRICE_BAND_PASSED"
  | "NONCE_USE"
  | "HEALTH";
export type Severity = "info" | "warn" | "danger";
export interface RiskFlag {
  code: RiskCode;
  severity: Severity;
  enforcement: "onChain" | "advisory";
  evidence: Record<string, string>;
}

// ---- runtime constants ----

export const CONFIG_OPS = [
  "addMember",
  "removeMember",
  "changeThreshold",
  "setTimeLock",
  "setRentCollector",
  "addSpendingLimit",
  "removeSpendingLimit",
] as const satisfies readonly ConfigOp[];

/** Every `DecodedAction["kind"]`, in declaration order. */
export const ACTION_KINDS = [
  "transfer",
  "swap",
  "perp.open",
  "perp.close",
  "perp.collateral",
  "perp.account",
  "config",
  "token.authority",
  "system.takeover",
  "account.create",
  "token.account.create",
  "compute.budget",
  "memo",
  "unknown",
] as const satisfies readonly ActionKind[];

/** v1.3. Every `DecodedActionV13["kind"]`: `ACTION_KINDS`, then the kinds added in v1.3. */
export const ACTION_KINDS_V13 = [...ACTION_KINDS, "perp.trade"] as const satisfies readonly ActionKindV13[];
export const TRADE_DIRECTIONS = ["buy", "sell"] as const satisfies readonly PerpTradeAction["direction"][];
export const TRADE_MODES = ["netted"] as const satisfies readonly PerpTradeAction["mode"][];

export const RISK_CODES = [
  "VAULT_TAKEOVER",
  "AUTHORITY_CHANGE",
  "TOKEN_DELEGATE_OR_CLOSE",
  "AGENT_CONFIG_PROPOSAL",
  "ORPHANED_SPENDING_LIMIT",
  "PRICE_TOLERANCE_EXCEEDED",
  "PROVIDER_SPREAD_HIGH",
  "DATA_STALE",
  "UNKNOWN_PROGRAM",
  "NEW_RECIPIENT",
  "DUPLICATE_PAYMENT",
  "TREASURY_SHARE_HIGH",
  "SIMULATION_FAILED",
  "SIMULATION_CONTRADICTED",
  "ENDPOINT_MISMATCH",
  "STALES_PENDING_PROPOSALS",
  "POLICY_BREACH",
  "TOKEN_SECURITY",
  "PRICE_BAND_PASSED",
  "NONCE_USE",
  "HEALTH",
] as const satisfies readonly RiskCode[];

export const SEVERITIES = ["info", "warn", "danger"] as const satisfies readonly Severity[];

// ---- schemas ----

export const AssetMintSchema = z.union([AddressSchema, z.literal("SOL")]);
export const AssetRefSchema = z.object({
  mint: AssetMintSchema,
  symbol: z.string().optional(),
  decimals: z.int().min(0).max(255),
});
export const ConfigOpSchema = z.enum(CONFIG_OPS);
export const SideSchema = z.enum(["long", "short"]);
export const SettleModeSchema = z.enum(["sync", "keeper"]);

export const DecodedActionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("transfer"), asset: AssetRefSchema, from: AddressSchema, to: AddressSchema, amount: ExactSchema }),
  z.object({
    kind: z.literal("swap"),
    sell: AssetRefSchema,
    buy: AssetRefSchema,
    sellAmount: ExactSchema,
    minBuyAmount: ExactSchema,
    route: z.string(),
  }),
  z.object({
    kind: z.enum(["perp.open", "perp.close"]),
    venue: VenueIdSchema,
    market: z.string(),
    side: SideSchema,
    sizeBase: ExactSchema.optional(),
    sizeUsd: ExactSchema.optional(),
    collateral: z.object({ asset: AssetRefSchema, amount: ExactSchema }).optional(),
    limitPrice: ExactSchema,
    settle: SettleModeSchema,
    account: AddressSchema,
    counterparty: z.object({ account: AddressSchema, side: SideSchema }).optional(),
  }),
  z.object({
    kind: z.literal("perp.collateral"),
    venue: VenueIdSchema,
    direction: z.enum(["deposit", "withdraw"]),
    asset: AssetRefSchema,
    amount: ExactSchema,
    account: AddressSchema,
  }),
  z.object({
    kind: z.literal("perp.account"),
    venue: VenueIdSchema,
    op: z.enum(["create", "close"]),
    account: AddressSchema,
    rentRecipient: AddressSchema.optional(),
  }),
  z.object({ kind: z.literal("config"), op: ConfigOpSchema, before: z.string(), after: z.string() }),
  z.object({
    kind: z.literal("token.authority"),
    op: z.enum(["approve", "setAuthority", "closeAccount"]),
    account: AddressSchema,
    to: AddressSchema.optional(),
  }),
  z.object({ kind: z.literal("system.takeover"), op: z.enum(["assign", "allocate"]), account: AddressSchema, to: AddressSchema.optional() }),
  z.object({ kind: z.enum(["account.create", "token.account.create", "compute.budget", "memo"]), detail: z.string() }),
  z.object({ kind: z.literal("unknown"), programId: AddressSchema, accounts: z.array(IxKeySchema), dataHex: HexSchema }),
]);

/** v1.3. See `PerpTradeAction`. */
export const PerpTradeActionSchema = z.object({
  kind: z.literal("perp.trade"),
  venue: VenueIdSchema,
  market: z.string(),
  account: AddressSchema,
  direction: z.enum(TRADE_DIRECTIONS),
  maxSizeBase: ExactSchema,
  limitPrice: ExactSchema,
  mode: z.enum(TRADE_MODES),
  counterparty: AddressSchema,
  settle: SettleModeSchema,
});
/** v1.3. A `DecodedAction` or a `PerpTradeAction`. */
export const DecodedActionV13Schema = z.union([DecodedActionSchema, PerpTradeActionSchema]);

export const RiskCodeSchema = z.enum(RISK_CODES);
export const SeveritySchema = z.enum(SEVERITIES);
export const RiskFlagSchema = z.object({
  code: RiskCodeSchema,
  severity: SeveritySchema,
  enforcement: z.enum(["onChain", "advisory"]),
  evidence: z.record(z.string(), z.string()),
});
