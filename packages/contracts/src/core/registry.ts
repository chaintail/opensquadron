/**
 * Every named schema of the core contracts. Generated JSON Schema files, the OpenAPI components and the
 * example-data manifest all read this one list, so a type has the same name in TypeScript, JSON Schema,
 * OpenAPI, Kotlin and Swift.
 */
import type { z } from "zod";
import * as api from "./api.ts";
import * as base from "./base.ts";
import * as briefing from "./briefing.ts";
import * as clients from "./clients.ts";
import * as builders from "./builders.ts";
import * as decode from "./decode.ts";
import * as market from "./market.ts";
import * as panels from "./panels.ts";
import * as rpc from "./rpc.ts";
import * as squads from "./squads.ts";
import * as txcheck from "./txcheck.ts";
import * as venues from "./venues.ts";
import * as wording from "./wording.ts";

export const CORE_SCHEMAS = {
  // base
  Address: base.AddressSchema,
  Sig: base.SigSchema,
  Exact: base.ExactSchema,
  U64: base.U64Schema,
  UnixMs: base.UnixMsSchema,
  Source: base.SourceSchema,
  VenueId: base.VenueIdSchema,
  ReadingExact: base.ReadingExactSchema,
  ReadingString: base.ReadingStringSchema,
  IxKey: base.IxKeySchema,
  Ix: base.IxSchema,
  VerifiedRead: base.VerifiedReadSchema,
  // decode
  AssetMint: decode.AssetMintSchema,
  AssetRef: decode.AssetRefSchema,
  Side: decode.SideSchema,
  SettleMode: decode.SettleModeSchema,
  ConfigOp: decode.ConfigOpSchema,
  DecodedAction: decode.DecodedActionSchema,
  RiskCode: decode.RiskCodeSchema,
  Severity: decode.SeveritySchema,
  RiskFlag: decode.RiskFlagSchema,
  // squads
  Member: squads.MemberSchema,
  MemberPermissions: squads.MemberPermissionsSchema,
  SpendingLimitPeriod: squads.SpendingLimitPeriodSchema,
  SpendingLimitView: squads.SpendingLimitViewSchema,
  SquadronSnapshot: squads.SquadronSnapshotSchema,
  ProposalStatus: squads.ProposalStatusSchema,
  SimReason: squads.SimReasonSchema,
  SimulationCheck: squads.SimulationCheckSchema,
  ProposalView: squads.ProposalViewSchema,
  ConfigAction: squads.ConfigActionSchema,
  PreparedTxPurpose: squads.PreparedTxPurposeSchema,
  PreparedTx: squads.PreparedTxSchema,
  // rpc
  Commitment: rpc.CommitmentSchema,
  AccountInfo: rpc.AccountInfoSchema,
  SimulationResult: rpc.SimulationResultSchema,
  SignatureStatus: rpc.SignatureStatusSchema,
  ReadVerifiedResult: rpc.ReadVerifiedResultSchema,
  // rpc helpers (v1.1)
  ReadingU64: rpc.ReadingU64Schema,
  TokenBalance: rpc.TokenBalanceSchema,
  LookupTable: rpc.LookupTableSchema,
  BalanceDiff: rpc.BalanceDiffSchema,
  SimulationWithDiffs: rpc.SimulationWithDiffsSchema,
  // venues
  PerpSymbol: venues.PerpSymbolSchema,
  BuildEnv: venues.BuildEnvSchema,
  InnerPlan: venues.InnerPlanSchema,
  OuterPrelude: venues.OuterPreludeSchema,
  VaultTxRef: venues.VaultTxRefSchema,
  VenueCapabilities: venues.VenueCapabilitiesSchema,
  PerpMarket: venues.PerpMarketSchema,
  PerpMinimum: venues.PerpMinimumSchema,
  PerpMarketSide: venues.PerpMarketSideSchema,
  HedgeRequest: venues.HedgeRequestSchema,
  PerpQuote: venues.PerpQuoteSchema,
  Settlement: venues.SettlementSchema,
  PerpPosition: venues.PerpPositionSchema,
  VenueStatus: venues.VenueStatusSchema,
  OnboardingBuild: venues.OnboardingBuildSchema,
  // transaction check (v1.1)
  TxRefusalCode: txcheck.TxRefusalCodeSchema,
  TxRefusal: txcheck.TxRefusalSchema,
  // transaction check (v1.2 names, registered in v1.3)
  SignAction: txcheck.SignActionSchema,
  SignIntent: txcheck.SignIntentSchema,
  // decode (v1.3)
  PerpTradeAction: decode.PerpTradeActionSchema,
  DecodedActionV13: decode.DecodedActionV13Schema,
  // briefing and paired clients (v1.3)
  BriefingLink: briefing.BriefingLinkSchema,
  BriefingNav: briefing.BriefingNavSchema,
  BriefingChange: briefing.BriefingChangeSchema,
  BriefingBreach: briefing.BriefingBreachSchema,
  BriefingPending: briefing.BriefingPendingSchema,
  BriefingAgentRow: briefing.BriefingAgentRowSchema,
  BriefingSummary: briefing.BriefingSummarySchema,
  Briefing: briefing.BriefingSchema,
  PairedClientScope: clients.PairedClientScopeSchema,
  PairedClient: clients.PairedClientSchema,
  // builders and compile
  CreateSquadronArgs: builders.CreateSquadronArgsSchema,
  CreateProposalArgs: builders.CreateProposalArgsSchema,
  CreateConfigProposalArgs: builders.CreateConfigProposalArgsSchema,
  VoteArgs: builders.VoteArgsSchema,
  ExecuteArgs: builders.ExecuteArgsSchema,
  CloseArgs: builders.CloseArgsSchema,
  CompileRequest: builders.CompileRequestSchema,
  // panels
  DetailPanelId: panels.DetailPanelIdSchema,
  DetailPanelInput: panels.DetailPanelInputSchema,
  // market, intel, notify
  HistoryRange: market.HistoryRangeSchema,
  PricePoint: market.PricePointSchema,
  GlobalMetrics: market.GlobalMetricsSchema,
  TokenInfo: market.TokenInfoSchema,
  PoolLiquidity: market.PoolLiquiditySchema,
  CallLogEntry: market.CallLogEntrySchema,
  FindingVerdict: market.FindingVerdictSchema,
  Finding: market.FindingSchema,
  PushType: market.PushTypeSchema,
  NotificationChannel: market.NotificationChannelSchema,
  Notification: market.NotificationSchema,
  PushPayload: market.PushPayloadSchema,
  // wording
  WordingEntry: wording.WordingEntrySchema,
  WordingTable: wording.WordingTableSchema,
  // HTTP bodies
  ProviderStatus: api.ProviderStatusSchema,
  HealthResponse: api.HealthResponseSchema,
  JsonRpcRequest: api.JsonRpcRequestSchema,
  JsonRpcResponse: api.JsonRpcResponseSchema,
  ValuedBalance: api.ValuedBalanceSchema,
  ExposureLine: api.ExposureLineSchema,
  SquadronOverview: api.SquadronOverviewSchema,
  StressRow: api.StressRowSchema,
  RiskReport: api.RiskReportSchema,
  SquadronListItem: api.SquadronListItemSchema,
  SessionRequest: api.SessionRequestSchema,
  SessionResponse: api.SessionResponseSchema,
  DeviceRegistration: api.DeviceRegistrationSchema,
  DeviceRegistered: api.DeviceRegisteredSchema,
  ApiError: api.ApiErrorSchema,
} as const satisfies Record<string, z.ZodType>;

export type CoreSchemaName = keyof typeof CORE_SCHEMAS;
export const CORE_SCHEMA_NAMES = Object.keys(CORE_SCHEMAS).sort() as CoreSchemaName[];
