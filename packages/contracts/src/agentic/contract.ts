/**
 * The MCP tool contract: the shape of `packages/contracts/mcp/opensquadron-tools.json` and the TypeScript
 * view of its 13 tools (PLAN section 3.8, tool names from section 2 "Layer 3").
 *
 * The JSON file is the one source. Each tool names its input and output by schema name; `compile.ts` turns
 * the file into self-contained JSON Schemas at start-up and refuses a contract whose schemas would accept a
 * JSON number with a fraction or a property the contract does not declare.
 */
import { z } from "zod";
import { CardIdSchema } from "./cards.ts";
import type { CardId, DraftCard, ProposalCard, RiskCard, TreasuryCard } from "./cards.ts";
import { McpScopeSchema } from "./oauth.ts";
import type { McpScope } from "./oauth.ts";
import type {
  AnalyzeProposalInput,
  DraftMeta,
  DraftPerpOrderInput,
  DraftSwapInput,
  DraftTransferInput,
  EmptyInput,
  ExposureResult,
  ListProposalsInput,
  ListSquadronsResult,
  MultisigInput,
  PoliciesResult,
  PositionsResult,
  ProposalListResult,
  SimulateHedgeInput,
  SubmitProposalInput,
  SubmitProposalResult,
} from "./tools.ts";

// ---- types ----

export type ToolName =
  | "list_squadrons"
  | "get_treasury"
  | "get_positions"
  | "get_exposure"
  | "list_proposals"
  | "analyze_proposal"
  | "get_policies"
  | "check_compliance"
  | "simulate_hedge"
  | "draft_transfer"
  | "draft_swap"
  | "draft_perp_order"
  | "submit_proposal";

/** Input, `structuredContent` and `_meta` per tool, for typed handlers. */
export interface ToolIO {
  list_squadrons: { input: EmptyInput; output: ListSquadronsResult };
  get_treasury: { input: MultisigInput; output: TreasuryCard };
  get_positions: { input: MultisigInput; output: PositionsResult };
  get_exposure: { input: MultisigInput; output: ExposureResult };
  list_proposals: { input: ListProposalsInput; output: ProposalListResult };
  analyze_proposal: { input: AnalyzeProposalInput; output: ProposalCard };
  get_policies: { input: MultisigInput; output: PoliciesResult };
  check_compliance: { input: MultisigInput; output: RiskCard };
  simulate_hedge: { input: SimulateHedgeInput; output: RiskCard };
  draft_transfer: { input: DraftTransferInput; output: DraftCard; meta: DraftMeta };
  draft_swap: { input: DraftSwapInput; output: DraftCard; meta: DraftMeta };
  draft_perp_order: { input: DraftPerpOrderInput; output: DraftCard; meta: DraftMeta };
  submit_proposal: { input: SubmitProposalInput; output: SubmitProposalResult };
}

export type ToolVisibility = "public" | "private";
export interface ToolEntry {
  name: ToolName;
  title: string;
  description: string;
  scope: McpScope;
  /** `private`: hidden from the model (`openai/visibility`); only a card can call it. */
  visibility: ToolVisibility;
  readOnly: boolean;
  idempotent: boolean;
  /** Schema names (core or agentic). */
  input: string;
  output: string;
  /** Schema name of the result's `_meta`, when it carries one. */
  resultMeta?: string;
  card?: CardId;
  /** Status lines a client shows while the tool runs and after it returns. */
  invoking: string;
  invoked: string;
}
export interface ToolContract {
  contract: "opensquadron-tools";
  version: string;
  scopes: { id: McpScope; description: string }[];
  cards: { id: CardId; title: string; template: string; data: string }[];
  tools: ToolEntry[];
}

// ---- runtime constants ----

/** The 13 tools in contract order: nine read tools, three drafts, then `submit_proposal`. */
export const TOOL_NAMES = [
  "list_squadrons",
  "get_treasury",
  "get_positions",
  "get_exposure",
  "list_proposals",
  "analyze_proposal",
  "get_policies",
  "check_compliance",
  "simulate_hedge",
  "draft_transfer",
  "draft_swap",
  "draft_perp_order",
  "submit_proposal",
] as const satisfies readonly ToolName[];

/** Schema names per tool; the JSON contract must agree (checked by the compiler and the tests). */
export const TOOL_SCHEMAS = {
  list_squadrons: { input: "EmptyInput", output: "ListSquadronsResult" },
  get_treasury: { input: "MultisigInput", output: "TreasuryCard" },
  get_positions: { input: "MultisigInput", output: "PositionsResult" },
  get_exposure: { input: "MultisigInput", output: "ExposureResult" },
  list_proposals: { input: "ListProposalsInput", output: "ProposalListResult" },
  analyze_proposal: { input: "AnalyzeProposalInput", output: "ProposalCard" },
  get_policies: { input: "MultisigInput", output: "PoliciesResult" },
  check_compliance: { input: "MultisigInput", output: "RiskCard" },
  simulate_hedge: { input: "SimulateHedgeInput", output: "RiskCard" },
  draft_transfer: { input: "DraftTransferInput", output: "DraftCard", resultMeta: "DraftMeta" },
  draft_swap: { input: "DraftSwapInput", output: "DraftCard", resultMeta: "DraftMeta" },
  draft_perp_order: { input: "DraftPerpOrderInput", output: "DraftCard", resultMeta: "DraftMeta" },
  submit_proposal: { input: "SubmitProposalInput", output: "SubmitProposalResult" },
} as const satisfies Record<ToolName, { input: string; output: string; resultMeta?: string }>;

// ---- schemas ----

export const ToolNameSchema = z.enum(TOOL_NAMES);
export const ToolEntrySchema = z.strictObject({
  name: ToolNameSchema,
  title: z.string().min(1).max(64),
  description: z.string().min(1).max(1024),
  scope: McpScopeSchema,
  visibility: z.enum(["public", "private"]),
  readOnly: z.boolean(),
  idempotent: z.boolean(),
  input: z.string().regex(/^[A-Z][A-Za-z0-9]*$/),
  output: z.string().regex(/^[A-Z][A-Za-z0-9]*$/),
  resultMeta: z.string().regex(/^[A-Z][A-Za-z0-9]*$/).optional(),
  card: CardIdSchema.optional(),
  invoking: z.string().min(1).max(64),
  invoked: z.string().min(1).max(64),
});
export const ToolContractSchema = z.strictObject({
  contract: z.literal("opensquadron-tools"),
  version: z.string().regex(/^[0-9]+\.[0-9]+\.[0-9]+$/),
  scopes: z.array(z.strictObject({ id: McpScopeSchema, description: z.string().min(1) })),
  cards: z.array(
    z.strictObject({
      id: CardIdSchema,
      title: z.string().min(1),
      template: z.string().regex(/^ui:\/\/opensquadron\/[a-z]+\.html$/),
      data: z.string().regex(/^[A-Z][A-Za-z0-9]*$/),
    }),
  ),
  tools: z.array(ToolEntrySchema),
});
