/**
 * Bodies of the server HTTP API (PLAN section 4.3) that section 4.2 does not already declare:
 * health, JSON-RPC envelopes, read models for phones, session, device registration and errors.
 * Read models are projections; nothing here decides what a signature authorises.
 */
import { z } from "zod";
import { AddressSchema, ExactSchema, ReadingExactSchema, SigSchema, SlotSchema, U64Schema, UnixMsSchema, VenueIdSchema } from "./base.ts";
import type { Address, Exact, Reading, Sig, U64, UnixMs, VenueId } from "./base.ts";
import { AssetRefSchema, SeveritySchema } from "./decode.ts";
import type { AssetRef, Severity } from "./decode.ts";
import { NotificationChannelSchema, PushTypeSchema } from "./market.ts";
import type { NotificationChannel, PushType } from "./market.ts";
import { SquadronSnapshotSchema } from "./squads.ts";
import type { SquadronSnapshot } from "./squads.ts";

// ---- types ----

export interface ProviderStatus {
  id: string;
  kind: "rpc" | "market";
  ok: boolean;
  latencyMs?: number;
  lastLiveAt?: UnixMs;
  reason?: string;
}
/** `GET /v1/health` */
export interface HealthResponse {
  version: string;
  slot: number | null;
  providers: ProviderStatus[];
}

/** `POST /v1/rpc` takes one request or a batch. */
export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: string | number | null;
  method: string;
  params?: unknown[] | Record<string, unknown>;
}
export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

/** One holding: an asset in a vault, or equity held at a venue. */
export interface ValuedBalance {
  holder: "vault" | VenueId;
  vaultIndex: number;
  owner: Address;
  asset: AssetRef;
  amount: U64;
  price?: Reading<Exact>;
  valueUsd?: Exact;
  sharePct?: Exact;
  liquidityAdjustedUsd?: Exact;
}
/** Exposure to one underlying (staked SOL counts toward SOL through the beta map). Perp USD is signed. */
export interface ExposureLine {
  asset: string;
  spotUsd: Exact;
  perpUsd: Exact;
  netUsd: Exact;
  grossUsd: Exact;
  navSharePct: Exact;
}
/** `GET /v1/squadrons/:multisig/overview` */
export interface SquadronOverview {
  snapshot: SquadronSnapshot;
  balances: ValuedBalance[];
  navUsd: Exact;
  dayChangeUsd?: Exact;
  dayChangePct?: Exact;
  liquidReservesUsd: Exact;
  monthlySpendUsd?: Exact;
  runwayMonths?: Exact;
  exposure: ExposureLine[];
  pendingCount: number;
  observedAt: UnixMs;
}
export interface StressRow {
  scenario: string;
  /** Percentage move per symbol, signed. */
  moves: Record<string, Exact>;
  navUsd: Exact;
  changeUsd: Exact;
  changePct: Exact;
}
/** `GET /v1/squadrons/:multisig/risk` */
export interface RiskReport {
  navUsd: Exact;
  liquidReservesUsd: Exact;
  monthlySpendUsd?: Exact;
  runwayMonths?: Exact;
  exposure: ExposureLine[];
  concentration: { asset: string; sharePct: Exact }[];
  leverage: Exact;
  marginUsePct: Exact;
  heldAtVenuesUsd: Exact;
  stress: StressRow[];
  observedAt: UnixMs;
}
/** A row of S03. */
export interface SquadronListItem {
  multisig: Address;
  name?: string;
  threshold: number;
  memberCount: number;
  navUsd?: Exact;
  pendingCount: number;
  health: "ok" | Severity;
}

/** `POST /v1/session`: Sign In With Solana. `message` is the exact UTF-8 text the wallet signed. */
export interface SessionRequest {
  address: Address;
  message: string;
  signature: Sig;
}
export interface SessionResponse {
  token: string;
  address: Address;
  expiresAt: UnixMs;
}
/** `POST /v1/devices` */
export interface DeviceRegistration {
  multisig: Address;
  channel: NotificationChannel;
  /** Push token, Telegram chat id or webhook URL. */
  target: string;
  events: PushType[];
}
export interface DeviceRegistered {
  id: string;
}
export interface ApiError {
  error: { code: string; message: string };
}

// ---- schemas ----

const Count = z.int().nonnegative();

export const ProviderStatusSchema = z.object({
  id: z.string(),
  kind: z.enum(["rpc", "market"]),
  ok: z.boolean(),
  latencyMs: Count.optional(),
  lastLiveAt: UnixMsSchema.optional(),
  reason: z.string().optional(),
});
export const HealthResponseSchema = z.object({
  version: z.string(),
  slot: SlotSchema.nullable(),
  providers: z.array(ProviderStatusSchema),
});
const JsonRpcId = z.union([z.string(), z.int(), z.null()]);
export const JsonRpcRequestSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: JsonRpcId,
  method: z.string(),
  params: z.union([z.array(z.unknown()), z.record(z.string(), z.unknown())]).optional(),
});
export const JsonRpcResponseSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: JsonRpcId,
  result: z.unknown().optional(),
  error: z.object({ code: z.int(), message: z.string(), data: z.unknown().optional() }).optional(),
});
export const ValuedBalanceSchema = z.object({
  holder: z.union([z.literal("vault"), VenueIdSchema]),
  vaultIndex: z.int().min(0).max(255),
  owner: AddressSchema,
  asset: AssetRefSchema,
  amount: U64Schema,
  price: ReadingExactSchema.optional(),
  valueUsd: ExactSchema.optional(),
  sharePct: ExactSchema.optional(),
  liquidityAdjustedUsd: ExactSchema.optional(),
});
export const ExposureLineSchema = z.object({
  asset: z.string(),
  spotUsd: ExactSchema,
  perpUsd: ExactSchema,
  netUsd: ExactSchema,
  grossUsd: ExactSchema,
  navSharePct: ExactSchema,
});
export const SquadronOverviewSchema = z.object({
  snapshot: SquadronSnapshotSchema,
  balances: z.array(ValuedBalanceSchema),
  navUsd: ExactSchema,
  dayChangeUsd: ExactSchema.optional(),
  dayChangePct: ExactSchema.optional(),
  liquidReservesUsd: ExactSchema,
  monthlySpendUsd: ExactSchema.optional(),
  runwayMonths: ExactSchema.optional(),
  exposure: z.array(ExposureLineSchema),
  pendingCount: Count,
  observedAt: UnixMsSchema,
});
export const StressRowSchema = z.object({
  scenario: z.string(),
  moves: z.record(z.string(), ExactSchema),
  navUsd: ExactSchema,
  changeUsd: ExactSchema,
  changePct: ExactSchema,
});
export const RiskReportSchema = z.object({
  navUsd: ExactSchema,
  liquidReservesUsd: ExactSchema,
  monthlySpendUsd: ExactSchema.optional(),
  runwayMonths: ExactSchema.optional(),
  exposure: z.array(ExposureLineSchema),
  concentration: z.array(z.object({ asset: z.string(), sharePct: ExactSchema })),
  leverage: ExactSchema,
  marginUsePct: ExactSchema,
  heldAtVenuesUsd: ExactSchema,
  stress: z.array(StressRowSchema),
  observedAt: UnixMsSchema,
});
export const SquadronListItemSchema = z.object({
  multisig: AddressSchema,
  name: z.string().optional(),
  threshold: z.int().min(1).max(65535),
  memberCount: Count,
  navUsd: ExactSchema.optional(),
  pendingCount: Count,
  health: z.union([z.literal("ok"), SeveritySchema]),
});
export const SessionRequestSchema = z.object({ address: AddressSchema, message: z.string().min(1), signature: SigSchema });
export const SessionResponseSchema = z.object({ token: z.string().min(1), address: AddressSchema, expiresAt: UnixMsSchema });
export const DeviceRegistrationSchema = z.object({
  multisig: AddressSchema,
  channel: NotificationChannelSchema,
  target: z.string().min(1),
  events: z.array(PushTypeSchema),
});
export const DeviceRegisteredSchema = z.object({ id: z.string().min(1) });
export const ApiErrorSchema = z.object({ error: z.object({ code: z.string(), message: z.string() }) });
