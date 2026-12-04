/**
 * Inputs and plain outputs of the 13 MCP tools (PLAN section 2 "Layer 3", section 3.8). Card outputs
 * are in `cards.ts`. Every input is a closed object; amounts are exact decimal strings, counts and basis
 * points are bounded integers, and no input or output carries a JSON `number` that could hold a fraction.
 *
 * The three `draft_*` tools create nothing: they return a decoded draft (a `DraftCard`) and put a
 * single-use confirm code in the result's `_meta` only (`DraftMeta`), bound on the server to the SHA-256 of
 * `canonicalJson(DraftRequest)`. `submit_proposal` is hidden from the model and is called by the draft
 * card's press-and-hold with that code.
 */
import { z } from "zod";
import {
  AddressSchema,
  AssetMintSchema,
  ExactSchema,
  ExposureLineSchema,
  PerpPositionSchema,
  PerpSymbolSchema,
  ProposalStatusSchema,
  RiskCodeSchema,
  SideSchema,
  SigSchema,
  SquadronListItemSchema,
  U64Schema,
  UnixMsSchema,
  VenueIdSchema,
} from "../core/index.ts";
import type {
  Address,
  Exact,
  ExposureLine,
  PerpPosition,
  PerpSymbol,
  ProposalStatus,
  ProposalView,
  RiskCode,
  Sig,
  SquadronListItem,
  U64,
  UnixMs,
  VenueId,
} from "../core/index.ts";
import { PolicyEvaluationSchema, PolicySchema } from "./policy.ts";
import type { Policy, PolicyEvaluation } from "./policy.ts";

// ---- types: inputs ----

export type EmptyInput = Record<string, never>;
export interface MultisigInput {
  multisig: Address;
}
export interface ListProposalsInput {
  multisig: Address;
  status?: ProposalStatus;
  limit?: number;
}
export interface AnalyzeProposalInput {
  multisig: Address;
  index: U64;
}
export interface SimulateHedgeInput {
  multisig: Address;
  symbol: PerpSymbol;
  /** Share of the symbol's spot exposure to hold hedged after the change, in percent. */
  targetHedgePct: Exact;
  venue?: VenueId;
}
export interface DraftTransferInput {
  multisig: Address;
  vaultIndex?: number;
  mint: Address | "SOL";
  to: Address;
  /** In token units (not raw), for example `5` for 5 USDC. */
  amount: Exact;
  memo?: string;
}
export interface DraftSwapInput {
  multisig: Address;
  vaultIndex?: number;
  sellMint: Address | "SOL";
  buyMint: Address | "SOL";
  /** In token units of the sold asset. */
  sellAmount: Exact;
  maxSlippageBps?: number;
}
export type PerpOrderOp = "open" | "close";
export interface DraftPerpOrderInput {
  multisig: Address;
  vaultIndex?: number;
  venue?: VenueId;
  symbol: PerpSymbol;
  side: "long" | "short";
  op: PerpOrderOp;
  notionalUsd: Exact;
  collateralUsd?: Exact;
  maxSlippageBps?: number;
}
export interface SubmitProposalInput {
  multisig: Address;
  draftId: string;
  confirmCode: string;
}

/** What a draft was made from. Its canonical JSON is what the confirm code is bound to and what a web link carries. */
export type DraftRequest =
  | { tool: "draft_transfer"; args: DraftTransferInput }
  | { tool: "draft_swap"; args: DraftSwapInput }
  | { tool: "draft_perp_order"; args: DraftPerpOrderInput };

// ---- types: plain outputs ----

export interface ListSquadronsResult {
  squadrons: SquadronListItem[];
}
export interface PositionsResult {
  multisig: Address;
  positions: PerpPosition[];
  observedAt: UnixMs;
}
export interface ExposureResult {
  multisig: Address;
  navUsd: Exact;
  exposure: ExposureLine[];
  observedAt: UnixMs;
}
export interface ProposalListItem {
  index: U64;
  status: ProposalStatus;
  kind: ProposalView["kind"];
  /** Wording-table title of the first action. */
  title: string;
  creator: Address;
  byAgent: boolean;
  approvals: number;
  threshold: number;
  flags: RiskCode[];
  statusAt: UnixMs;
}
export interface ProposalListResult {
  multisig: Address;
  proposals: ProposalListItem[];
}
export interface PoliciesResult {
  multisig: Address;
  /** Absent when the squadron has no signed policy yet. */
  policy?: Policy;
  evaluations: PolicyEvaluation[];
  observedAt: UnixMs;
}
/**
 * `proposed`: the server created the proposal through the squadron's agent key.
 * `openInApp`: the squadron has no active agent member; `link` opens the web app with the draft loaded and a
 * member proposes with their own wallet.
 */
export interface SubmitProposalResult {
  outcome: "proposed" | "openInApp";
  multisig: Address;
  link: string;
  index?: U64;
  sig?: Sig;
  reason?: string;
}
/** `_meta` of a `draft_*` result. Never in `content` or `structuredContent`, so the model never sees it. */
export interface DraftMeta {
  "opensquadron/confirmCode": string;
  "opensquadron/draftId": string;
  "opensquadron/expiresAt": UnixMs;
}

// ---- runtime constants ----

export const PERP_ORDER_OPS = ["open", "close"] as const satisfies readonly PerpOrderOp[];
export const DRAFT_TOOLS = ["draft_transfer", "draft_swap", "draft_perp_order"] as const satisfies readonly DraftRequest["tool"][];
/** Base64url of at least 16 random bytes. */
export const CONFIRM_CODE_PATTERN = "^[A-Za-z0-9_-]{22,128}$";
export const DRAFT_ID_PATTERN = "^[A-Za-z0-9_-]{8,64}$";
export const SUBMIT_OUTCOMES = ["proposed", "openInApp"] as const satisfies readonly SubmitProposalResult["outcome"][];

// ---- schemas: named field types ----

export const VaultIndexSchema = z.int().min(0).max(255).meta({ description: "Vault index; 0 when absent" });
export const BpsSchema = z.int().min(0).max(10000).meta({ description: "Basis points" });
export const PageLimitSchema = z.int().min(1).max(100).meta({ description: "Most items to return" });
export const MemoSchema = z.string().min(1).max(200);
export const DraftIdSchema = z.string().regex(new RegExp(DRAFT_ID_PATTERN));
export const ConfirmCodeSchema = z.string().regex(new RegExp(CONFIRM_CODE_PATTERN));
export const PerpOrderOpSchema = z.enum(PERP_ORDER_OPS);

// ---- schemas: inputs ----

export const EmptyInputSchema = z.strictObject({});
export const MultisigInputSchema = z.strictObject({ multisig: AddressSchema });
export const ListProposalsInputSchema = z.strictObject({
  multisig: AddressSchema,
  status: ProposalStatusSchema.optional(),
  limit: PageLimitSchema.optional(),
});
export const AnalyzeProposalInputSchema = z.strictObject({ multisig: AddressSchema, index: U64Schema });
export const SimulateHedgeInputSchema = z.strictObject({
  multisig: AddressSchema,
  symbol: PerpSymbolSchema,
  targetHedgePct: ExactSchema,
  venue: VenueIdSchema.optional(),
});
export const DraftTransferInputSchema = z.strictObject({
  multisig: AddressSchema,
  vaultIndex: VaultIndexSchema.optional(),
  mint: AssetMintSchema,
  to: AddressSchema,
  amount: ExactSchema,
  memo: MemoSchema.optional(),
});
export const DraftSwapInputSchema = z.strictObject({
  multisig: AddressSchema,
  vaultIndex: VaultIndexSchema.optional(),
  sellMint: AssetMintSchema,
  buyMint: AssetMintSchema,
  sellAmount: ExactSchema,
  maxSlippageBps: BpsSchema.optional(),
});
export const DraftPerpOrderInputSchema = z.strictObject({
  multisig: AddressSchema,
  vaultIndex: VaultIndexSchema.optional(),
  venue: VenueIdSchema.optional(),
  symbol: PerpSymbolSchema,
  side: SideSchema,
  op: PerpOrderOpSchema,
  notionalUsd: ExactSchema,
  collateralUsd: ExactSchema.optional(),
  maxSlippageBps: BpsSchema.optional(),
});
export const SubmitProposalInputSchema = z.strictObject({
  multisig: AddressSchema,
  draftId: DraftIdSchema,
  confirmCode: ConfirmCodeSchema,
});
export const DraftRequestSchema = z.discriminatedUnion("tool", [
  z.object({ tool: z.literal("draft_transfer"), args: DraftTransferInputSchema }),
  z.object({ tool: z.literal("draft_swap"), args: DraftSwapInputSchema }),
  z.object({ tool: z.literal("draft_perp_order"), args: DraftPerpOrderInputSchema }),
]);

// ---- schemas: plain outputs ----

export const ListSquadronsResultSchema = z.object({ squadrons: z.array(SquadronListItemSchema) });
export const PositionsResultSchema = z.object({ multisig: AddressSchema, positions: z.array(PerpPositionSchema), observedAt: UnixMsSchema });
export const ExposureResultSchema = z.object({
  multisig: AddressSchema,
  navUsd: ExactSchema,
  exposure: z.array(ExposureLineSchema),
  observedAt: UnixMsSchema,
});
export const ProposalListItemSchema = z.object({
  index: U64Schema,
  status: ProposalStatusSchema,
  kind: z.enum(["vault", "config", "batch"]),
  title: z.string(),
  creator: AddressSchema,
  byAgent: z.boolean(),
  approvals: z.int().nonnegative(),
  threshold: z.int().min(1).max(65535),
  flags: z.array(RiskCodeSchema),
  statusAt: UnixMsSchema,
});
export const ProposalListResultSchema = z.object({ multisig: AddressSchema, proposals: z.array(ProposalListItemSchema) });
export const PoliciesResultSchema = z.object({
  multisig: AddressSchema,
  policy: PolicySchema.optional(),
  evaluations: z.array(PolicyEvaluationSchema),
  observedAt: UnixMsSchema,
});
export const SubmitProposalResultSchema = z.object({
  outcome: z.enum(SUBMIT_OUTCOMES),
  multisig: AddressSchema,
  link: z.url(),
  index: U64Schema.optional(),
  sig: SigSchema.optional(),
  reason: z.string().optional(),
});
export const DraftMetaSchema = z.object({
  "opensquadron/confirmCode": ConfirmCodeSchema,
  "opensquadron/draftId": DraftIdSchema,
  "opensquadron/expiresAt": UnixMsSchema,
});
