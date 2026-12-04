/**
 * v1.3. The briefing (screen S25): five blocks a signer reads to catch up, each row linked to where its
 * figures came from. A projection on the read path; nothing here decides what a signature authorises.
 */
import { z } from "zod";
import { AddressSchema, ExactSchema, SourceSchema, U64Schema, UnixMsSchema, VenueIdSchema } from "./base.ts";
import type { Address, Exact, Source, U64, UnixMs, VenueId } from "./base.ts";
import { AssetMintSchema, AssetRefSchema, SideSchema } from "./decode.ts";
import type { AssetRef } from "./decode.ts";
import { FindingVerdictSchema } from "./market.ts";
import type { FindingVerdict } from "./market.ts";
import { ProposalStatusSchema } from "./squads.ts";
import type { ProposalStatus } from "./squads.ts";

// ---- types ----

/** Where a briefing row leads. `rule` is a policy rule id, alone or as `<id>:<subject>`; `runId` an agent run. */
export type BriefingLink =
  | { to: "asset"; mint: Address | "SOL" }
  | { to: "vault"; vaultIndex: number }
  | { to: "proposal"; transactionIndex: U64 }
  | { to: "position"; venue: VenueId; account: Address }
  | { to: "policy"; rule: string }
  | { to: "run"; runId: string };

export interface BriefingNav {
  /** NAV at the briefing's time, the same figure S05 shows. */
  navUsd: Exact;
  /** Signed change since the previous briefing; `null` on the first briefing. */
  changeUsd: Exact | null;
  runwayMonths?: Exact;
  /** Sources of the prices the NAV used; `coingecko` here puts the attribution row under the block. */
  priceSources: Source[];
}

/** One row of the Changes block. Amounts and percentages are signed. */
export type BriefingChange =
  | { kind: "price"; asset: AssetRef; changePct: Exact; link: BriefingLink }
  | { kind: "balance"; vaultIndex: number; asset: AssetRef; amount: Exact; link: BriefingLink }
  | {
      kind: "position";
      venue: VenueId;
      symbol: string;
      side: "long" | "short";
      event: "opened" | "increased" | "reduced" | "closed" | "liquidated";
      link: BriefingLink;
    }
  | { kind: "proposal"; transactionIndex: U64; status: ProposalStatus; link: BriefingLink };

/** One breached policy rule, in the units of the rule (as a breaching `PolicyEvaluation` of the agentic contracts). */
export interface BriefingBreach {
  rule: string;
  current: Exact;
  limit: Exact;
  onChain: boolean;
  link: BriefingLink;
}

/** A proposal waiting on votes or execution; the screen draws its S09 strip from the `ProposalView`. */
export interface BriefingPending {
  transactionIndex: U64;
  status: "active" | "approved";
  link: BriefingLink;
}

/**
 * One agent run since the previous briefing. `status` is the run's `AgentRunStatus` (agentic contracts),
 * or `checked` for a run that checked a proposal, with its `verdict`.
 */
export interface BriefingAgentRow {
  runId: string;
  at: UnixMs;
  status: "advised" | "proposed" | "refused-by-guard" | "error" | "checked";
  transactionIndex?: U64;
  verdict?: FindingVerdict;
  link: BriefingLink;
}

/** The agent's written summary: `template` in rule mode, `model` when an `LlmProvider` wrote it. */
export interface BriefingSummary {
  text: string;
  writer: "template" | "model";
}

export interface Briefing {
  id: string;
  multisig: Address;
  at: UnixMs;
  /** Time of the previous briefing; `null` for the first. */
  previousAt: UnixMs | null;
  /** The scheduled agent run that wrote it. */
  runId?: string;
  nav: BriefingNav;
  changes: BriefingChange[];
  breaches: BriefingBreach[];
  pending: BriefingPending[];
  agent: BriefingAgentRow[];
  summary: BriefingSummary | null;
}

// ---- runtime constants ----

/** The five blocks in screen order. */
export const BRIEFING_BLOCKS = ["nav", "changes", "breaches", "pending", "agent"] as const satisfies readonly (keyof Briefing)[];
export const BRIEFING_POSITION_EVENTS = ["opened", "increased", "reduced", "closed", "liquidated"] as const;
export const BRIEFING_AGENT_STATUSES = ["advised", "proposed", "refused-by-guard", "error", "checked"] as const satisfies readonly BriefingAgentRow["status"][];

// ---- schemas ----

const VaultIndex = z.int().min(0).max(255);

export const BriefingLinkSchema = z.discriminatedUnion("to", [
  z.object({ to: z.literal("asset"), mint: AssetMintSchema }),
  z.object({ to: z.literal("vault"), vaultIndex: VaultIndex }),
  z.object({ to: z.literal("proposal"), transactionIndex: U64Schema }),
  z.object({ to: z.literal("position"), venue: VenueIdSchema, account: AddressSchema }),
  z.object({ to: z.literal("policy"), rule: z.string().min(1) }),
  z.object({ to: z.literal("run"), runId: z.string().min(1) }),
]);
export const BriefingNavSchema = z.object({
  navUsd: ExactSchema,
  changeUsd: ExactSchema.nullable(),
  runwayMonths: ExactSchema.optional(),
  priceSources: z.array(SourceSchema),
});
export const BriefingChangeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("price"), asset: AssetRefSchema, changePct: ExactSchema, link: BriefingLinkSchema }),
  z.object({ kind: z.literal("balance"), vaultIndex: VaultIndex, asset: AssetRefSchema, amount: ExactSchema, link: BriefingLinkSchema }),
  z.object({
    kind: z.literal("position"),
    venue: VenueIdSchema,
    symbol: z.string(),
    side: SideSchema,
    event: z.enum(BRIEFING_POSITION_EVENTS),
    link: BriefingLinkSchema,
  }),
  z.object({ kind: z.literal("proposal"), transactionIndex: U64Schema, status: ProposalStatusSchema, link: BriefingLinkSchema }),
]);
export const BriefingBreachSchema = z.object({
  rule: z.string().min(1),
  current: ExactSchema,
  limit: ExactSchema,
  onChain: z.boolean(),
  link: BriefingLinkSchema,
});
export const BriefingPendingSchema = z.object({
  transactionIndex: U64Schema,
  status: z.enum(["active", "approved"]),
  link: BriefingLinkSchema,
});
export const BriefingAgentRowSchema = z.object({
  runId: z.string().min(1),
  at: UnixMsSchema,
  status: z.enum(BRIEFING_AGENT_STATUSES),
  transactionIndex: U64Schema.optional(),
  verdict: FindingVerdictSchema.optional(),
  link: BriefingLinkSchema,
});
export const BriefingSummarySchema = z.object({ text: z.string(), writer: z.enum(["template", "model"]) });
export const BriefingSchema = z.object({
  id: z.string().min(1),
  multisig: AddressSchema,
  at: UnixMsSchema,
  previousAt: UnixMsSchema.nullable(),
  runId: z.string().min(1).optional(),
  nav: BriefingNavSchema,
  changes: z.array(BriefingChangeSchema),
  breaches: z.array(BriefingBreachSchema),
  pending: z.array(BriefingPendingSchema),
  agent: z.array(BriefingAgentRowSchema),
  summary: BriefingSummarySchema.nullable(),
});
