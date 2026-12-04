/**
 * Agent runs and the model interface (PLAN section 3.7 and section 4.2 "agentic").
 *
 * One run: snapshot, readings, `policy.evaluate`, deterministic options per breach, a choice by rule
 * order or by the model, then at most one proposal with memo `agent:<runId>`. The model sees options by
 * id and returns an id and a reason; it never returns an amount.
 */
import { z } from "zod";
import { AddressSchema, ExactSchema, InnerPlanSchema, SHA256_HEX_PATTERN, SigSchema, U64Schema, UnixMsSchema, readingOf } from "../core/index.ts";
import type { Address, Exact, InnerPlan, Reading, Sig, U64, UnixMs } from "../core/index.ts";
import { PolicyEvaluationSchema } from "./policy.ts";
import type { PolicyEvaluation } from "./policy.ts";

// ---- types ----

/**
 * A run input with its provenance. `name` says what the reading is, for example `price.SOL`,
 * `pool.<address>.reserveUsd` or `vault.0.USDC.amount`; `value` is an exact decimal or an address.
 */
export interface NamedReading extends Reading<string> {
  name: string;
}
export interface AgentRunOption {
  id: string;
  /** One line a signer and the model read; the model is given `id` and `summary` only. */
  summary: string;
  plan: InnerPlan;
  /** Value after the option, keyed by rule (`hedgeBand:SOL`) or by a figure of the option (`closeUsd`). */
  effect: Record<string, Exact>;
}
export type AgentRunStatus = "advised" | "proposed" | "refused-by-guard" | "error";
export interface AgentRunChoice {
  id: string;
  by: "rule" | "model";
  reason: string;
  model?: string;
}
export interface AgentRunRecord {
  runId: string;
  multisig: Address;
  /** What started the run: one of `AGENT_TRIGGERS`, or `<trigger>:<detail>`. */
  trigger: string;
  at: UnixMs;
  policyHash: string;
  /** SHA-256 (lowercase hex) of `canonicalJson(inputs)`. */
  inputsHash: string;
  inputs: NamedReading[];
  evaluations: PolicyEvaluation[];
  options: AgentRunOption[];
  chosen?: AgentRunChoice;
  proposal?: { index: U64; sig: Sig };
  status: AgentRunStatus;
  error?: string;
}

/** The model interface. `none` chooses by rule order and writes from templates. */
export interface LlmProvider {
  choose(input: LlmChoiceInput): Promise<LlmChoice>;
  write(kind: LlmWriteKind, facts: unknown): Promise<string>;
}
export interface LlmChoiceInput {
  facts: unknown;
  options: { id: string; summary: string }[];
}
export interface LlmChoice {
  id: string;
  reason: string;
}
export type LlmWriteKind = "briefing" | "audit";
export type LlmProviderId = "none" | "openai-compatible" | "anthropic";

// ---- runtime constants ----

export const AGENT_RUN_STATUSES = ["advised", "proposed", "refused-by-guard", "error"] as const satisfies readonly AgentRunStatus[];
export const AGENT_TRIGGERS = ["schedule", "watcher.balance", "watcher.position", "watcher.proposal", "runNow"] as const;
export const LLM_WRITE_KINDS = ["briefing", "audit"] as const satisfies readonly LlmWriteKind[];
export const LLM_PROVIDER_IDS = ["none", "openai-compatible", "anthropic"] as const satisfies readonly LlmProviderId[];

export const RUN_ID_PATTERN = "^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$";
export const OPTION_ID_PATTERN = "^[a-z0-9][a-z0-9._-]{0,63}$";
/** The memo every agent proposal carries. */
export const AGENT_MEMO_PREFIX = "agent:";
export function agentMemo(runId: string): string {
  return `${AGENT_MEMO_PREFIX}${runId}`;
}
/** The run id named by a proposal memo, or null when the memo is not an agent memo. */
export function runIdFromMemo(memo: string | undefined): string | null {
  if (!memo?.startsWith(AGENT_MEMO_PREFIX)) return null;
  const id = memo.slice(AGENT_MEMO_PREFIX.length);
  return new RegExp(RUN_ID_PATTERN).test(id) ? id : null;
}

/**
 * Picks the model's choice when it names an offered option; otherwise null, and the runner applies
 * rule order. A reply carrying anything but an offered id is ignored.
 */
export function acceptChoice(options: readonly { id: string }[], reply: unknown): LlmChoice | null {
  const r = LlmChoiceSchema.safeParse(reply);
  if (!r.success) return null;
  return options.some((o) => o.id === r.data.id) ? r.data : null;
}

// ---- schemas ----

const Sha256Hex = z.string().regex(new RegExp(SHA256_HEX_PATTERN));
const RunId = z.string().regex(new RegExp(RUN_ID_PATTERN));
const OptionId = z.string().regex(new RegExp(OPTION_ID_PATTERN));

export const NamedReadingSchema = readingOf(z.string()).extend({ name: z.string().min(1).max(128) });
export const AgentRunOptionSchema = z.object({
  id: OptionId,
  summary: z.string().min(1).max(280),
  plan: InnerPlanSchema,
  effect: z.record(z.string().min(1), ExactSchema),
});
export const AgentRunStatusSchema = z.enum(AGENT_RUN_STATUSES);
export const AgentRunChoiceSchema = z.object({
  id: OptionId,
  by: z.enum(["rule", "model"]),
  reason: z.string().min(1).max(1000),
  model: z.string().min(1).optional(),
});
export const AgentRunRecordSchema = z.object({
  runId: RunId,
  multisig: AddressSchema,
  trigger: z.string().min(1).max(128),
  at: UnixMsSchema,
  policyHash: Sha256Hex,
  inputsHash: Sha256Hex,
  inputs: z.array(NamedReadingSchema),
  evaluations: z.array(PolicyEvaluationSchema),
  options: z.array(AgentRunOptionSchema),
  chosen: AgentRunChoiceSchema.optional(),
  proposal: z.object({ index: U64Schema, sig: SigSchema }).optional(),
  status: AgentRunStatusSchema,
  error: z.string().optional(),
});
export const LlmChoiceInputSchema = z.object({
  facts: z.unknown(),
  options: z.array(z.object({ id: OptionId, summary: z.string() })),
});
export const LlmChoiceSchema = z.object({ id: z.string().min(1), reason: z.string().min(1).max(1000) });
export const LlmWriteKindSchema = z.enum(LLM_WRITE_KINDS);
export const LlmProviderIdSchema = z.enum(LLM_PROVIDER_IDS);
