/**
 * Market data, intelligence findings and notifications. PLAN section 4.2, "market, intel, notify",
 * and section 4.5 for `PushType` and the push payload.
 */
import { z } from "zod";
import { AddressSchema, ExactSchema, ReadingStringSchema, SourceSchema, U64Schema, UnixMsSchema } from "./base.ts";
import type { Address, Exact, Reading, Source, U64, UnixMs } from "./base.ts";
import { RiskCodeSchema, RiskFlagSchema, SeveritySchema } from "./decode.ts";
import type { RiskCode, RiskFlag, Severity } from "./decode.ts";

// ---- types ----

export type HistoryRange = "1D" | "30D" | "1Y";
export interface PricePoint {
  t: UnixMs;
  price: Exact;
}
export interface GlobalMetrics {
  marketCapUsd: Exact;
  btcDominancePct: Exact;
  fearGreed?: number;
  observedAt: UnixMs;
}
export interface TokenInfo {
  marketCapUsd?: Exact;
  volume24hUsd?: Exact;
  top10HolderPct?: Exact;
  flags: RiskFlag[];
}
export interface PoolLiquidity {
  pool: Address;
  dex: string;
  baseMint: Address;
  quoteMint: Address;
  reserveUsd: Exact;
  volume24hUsd: Exact;
  source: Source;
  observedAt: UnixMs;
}
export interface MarketData {
  readonly id: "coingecko" | "cmc" | "keyless";
  readonly attribution?: { text: string; url: string };
  prices(mints: (Address | "SOL")[]): Promise<Record<string, Reading<Exact>>>;
  history(mint: Address | "SOL", range: HistoryRange): Promise<PricePoint[]>;
  pools(mint: Address): Promise<PoolLiquidity[]>;
  tokenInfo(mint: Address): Promise<TokenInfo>;
  global?(): Promise<GlobalMetrics>;
}
export interface CallLogEntry {
  provider: "coingecko" | "cmc";
  endpoint: string;
  at: UnixMs;
  status: number;
  latencyMs: number;
  lastLiveAt?: UnixMs;
}
export type FindingVerdict = "pass" | "review" | "stop";
export interface Finding {
  check: string;
  verdict: FindingVerdict;
  title: string;
  code?: RiskCode;
  inputs: Record<string, string>;
  sources: Reading<string>[];
}
export type PushType =
  | "proposal.new"
  | "proposal.approved"
  | "proposal.unlocked"
  | "proposal.executed"
  | "position.health"
  | "agent.proposal"
  | "policy.breach"
  | "audit.verdict";
export type NotificationChannel = "telegram" | "fcm" | "apns" | "webhook";
/** What a sink is asked to deliver. */
export interface Notification {
  type: PushType;
  severity: Severity;
  title: string;
  body: string;
  link: string;
  dedupeKey: string;
}
/** The payload a device receives (section 4.5). The phone re-decodes from chain before showing detail. */
export interface PushPayload {
  type: PushType;
  multisig: Address;
  index?: U64;
  title: string;
  body: string;
}
export interface NotificationSink {
  readonly channel: NotificationChannel;
  send(a: Notification): Promise<{ delivered: boolean }>;
}

// ---- runtime constants ----

export const HISTORY_RANGES = ["1D", "30D", "1Y"] as const satisfies readonly HistoryRange[];
export const FINDING_VERDICTS = ["pass", "review", "stop"] as const satisfies readonly FindingVerdict[];
export const PUSH_TYPES = [
  "proposal.new",
  "proposal.approved",
  "proposal.unlocked",
  "proposal.executed",
  "position.health",
  "agent.proposal",
  "policy.breach",
  "audit.verdict",
] as const satisfies readonly PushType[];
export const NOTIFICATION_CHANNELS = ["telegram", "fcm", "apns", "webhook"] as const satisfies readonly NotificationChannel[];

// ---- schemas ----

export const HistoryRangeSchema = z.enum(HISTORY_RANGES);
export const PricePointSchema = z.object({ t: UnixMsSchema, price: ExactSchema });
export const GlobalMetricsSchema = z.object({
  marketCapUsd: ExactSchema,
  btcDominancePct: ExactSchema,
  fearGreed: z.int().min(0).max(100).optional(),
  observedAt: UnixMsSchema,
});
export const TokenInfoSchema = z.object({
  marketCapUsd: ExactSchema.optional(),
  volume24hUsd: ExactSchema.optional(),
  top10HolderPct: ExactSchema.optional(),
  flags: z.array(RiskFlagSchema),
});
export const PoolLiquiditySchema = z.object({
  pool: AddressSchema,
  dex: z.string(),
  baseMint: AddressSchema,
  quoteMint: AddressSchema,
  reserveUsd: ExactSchema,
  volume24hUsd: ExactSchema,
  source: SourceSchema,
  observedAt: UnixMsSchema,
});
export const CallLogEntrySchema = z.object({
  provider: z.enum(["coingecko", "cmc"]),
  endpoint: z.string(),
  at: UnixMsSchema,
  status: z.int().min(0).max(999),
  latencyMs: z.int().nonnegative(),
  lastLiveAt: UnixMsSchema.optional(),
});
export const FindingVerdictSchema = z.enum(FINDING_VERDICTS);
export const FindingSchema = z.object({
  check: z.string(),
  verdict: FindingVerdictSchema,
  title: z.string(),
  code: RiskCodeSchema.optional(),
  inputs: z.record(z.string(), z.string()),
  sources: z.array(ReadingStringSchema),
});
export const PushTypeSchema = z.enum(PUSH_TYPES);
export const NotificationChannelSchema = z.enum(NOTIFICATION_CHANNELS);
export const NotificationSchema = z.object({
  type: PushTypeSchema,
  severity: SeveritySchema,
  title: z.string(),
  body: z.string(),
  link: z.string(),
  dedupeKey: z.string(),
});
export const PushPayloadSchema = z.object({
  type: PushTypeSchema,
  multisig: AddressSchema,
  index: U64Schema.optional(),
  title: z.string(),
  body: z.string(),
});
