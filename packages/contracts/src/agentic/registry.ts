/**
 * Every named schema of the agentic contracts. JSON Schema files, the OpenAPI components, the recorded
 * example manifest and the tool contract all read this list together with the core list, so a name means the same
 * shape everywhere. No name here repeats a core name.
 */
import type { z } from "zod";
import * as agent from "./agent.ts";
import * as cards from "./cards.ts";
import * as contract from "./contract.ts";
import * as oauth from "./oauth.ts";
import * as panels from "./panels.ts";
import * as policy from "./policy.ts";
import * as run from "./run.ts";
import * as tools from "./tools.ts";

export const AGENTIC_SCHEMAS = {
  // policy
  AgentAction: policy.AgentActionSchema,
  HedgeBand: policy.HedgeBandSchema,
  Policy: policy.PolicySchema,
  PolicyEvaluation: policy.PolicyEvaluationSchema,
  // runs and the model
  NamedReading: run.NamedReadingSchema,
  AgentRunOption: run.AgentRunOptionSchema,
  AgentRunStatus: run.AgentRunStatusSchema,
  AgentRunChoice: run.AgentRunChoiceSchema,
  AgentRunRecord: run.AgentRunRecordSchema,
  LlmChoiceInput: run.LlmChoiceInputSchema,
  LlmChoice: run.LlmChoiceSchema,
  LlmWriteKind: run.LlmWriteKindSchema,
  LlmProviderId: run.LlmProviderIdSchema,
  // agent member and routes
  AgentDuty: agent.AgentDutySchema,
  AgentState: agent.AgentStateSchema,
  AgentMode: agent.AgentModeSchema,
  AgentView: agent.AgentViewSchema,
  AgentCreateRequest: agent.AgentCreateRequestSchema,
  AgentCreated: agent.AgentCreatedSchema,
  AgentPatch: agent.AgentPatchSchema,
  // detail panel
  WhyPanelInput: panels.WhyPanelInputSchema,
  // tool field types
  VaultIndex: tools.VaultIndexSchema,
  Bps: tools.BpsSchema,
  PageLimit: tools.PageLimitSchema,
  Memo: tools.MemoSchema,
  DraftId: tools.DraftIdSchema,
  ConfirmCode: tools.ConfirmCodeSchema,
  PerpOrderOp: tools.PerpOrderOpSchema,
  // tool inputs
  EmptyInput: tools.EmptyInputSchema,
  MultisigInput: tools.MultisigInputSchema,
  ListProposalsInput: tools.ListProposalsInputSchema,
  AnalyzeProposalInput: tools.AnalyzeProposalInputSchema,
  SimulateHedgeInput: tools.SimulateHedgeInputSchema,
  DraftTransferInput: tools.DraftTransferInputSchema,
  DraftSwapInput: tools.DraftSwapInputSchema,
  DraftPerpOrderInput: tools.DraftPerpOrderInputSchema,
  SubmitProposalInput: tools.SubmitProposalInputSchema,
  DraftRequest: tools.DraftRequestSchema,
  // tool outputs
  ListSquadronsResult: tools.ListSquadronsResultSchema,
  PositionsResult: tools.PositionsResultSchema,
  ExposureResult: tools.ExposureResultSchema,
  ProposalListItem: tools.ProposalListItemSchema,
  ProposalListResult: tools.ProposalListResultSchema,
  PoliciesResult: tools.PoliciesResultSchema,
  SubmitProposalResult: tools.SubmitProposalResultSchema,
  DraftMeta: tools.DraftMetaSchema,
  // cards
  CardId: cards.CardIdSchema,
  Attribution: cards.AttributionSchema,
  AllocationLine: cards.AllocationLineSchema,
  TreasuryCard: cards.TreasuryCardSchema,
  ProposalCard: cards.ProposalCardSchema,
  HedgePoint: cards.HedgePointSchema,
  HedgeSimulation: cards.HedgeSimulationSchema,
  RiskCard: cards.RiskCardSchema,
  DraftCard: cards.DraftCardSchema,
  CardData: cards.CardDataSchema,
  // tool contract file
  ToolName: contract.ToolNameSchema,
  ToolEntry: contract.ToolEntrySchema,
  ToolContract: contract.ToolContractSchema,
  // MCP auth
  McpScope: oauth.McpScopeSchema,
  McpPrincipal: oauth.McpPrincipalSchema,
  OAuthProtectedResourceMetadata: oauth.OAuthProtectedResourceMetadataSchema,
  OAuthAuthorizationServerMetadata: oauth.OAuthAuthorizationServerMetadataSchema,
  OAuthClientRegistrationRequest: oauth.OAuthClientRegistrationRequestSchema,
  OAuthClientRegistration: oauth.OAuthClientRegistrationSchema,
  OAuthTokenResponse: oauth.OAuthTokenResponseSchema,
  OAuthError: oauth.OAuthErrorSchema,
} as const satisfies Record<string, z.ZodType>;

export type AgenticSchemaName = keyof typeof AGENTIC_SCHEMAS;
export const AGENTIC_SCHEMA_NAMES = Object.keys(AGENTIC_SCHEMAS).sort() as AgenticSchemaName[];
