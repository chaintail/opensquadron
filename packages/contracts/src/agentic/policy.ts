/**
 * Treasury policy and its evaluation (PLAN section 4.2 "agentic", section 1.3 and S23).
 *
 * A policy is a member-signed document. Its `hash` is SHA-256 (lowercase hex) of
 * `canonicalJson(policyBody(policy))`; the member signs `policySigningMessage(multisig, policy)` with
 * the wallet's message signing (Ed25519) and `sig` is the base58 signature. The signing message names
 * the multisig, so a policy signed for one squadron cannot be replayed on another.
 */
import { z } from "zod";
import { AddressSchema, ExactSchema, SHA256_HEX_PATTERN, SigSchema } from "../core/index.ts";
import type { Address, Exact } from "../core/index.ts";
import { canonicalJson } from "./canonical.ts";

// ---- types ----

export type AgentAction = "swap" | "hedge" | "alert";
export interface HedgeBand {
  symbol: string;
  min: number;
  max: number;
}
export interface Policy {
  version: number;
  hash: string;
  monthlySpendUsd: Exact;
  minRunwayMonths: number;
  maxSingleAssetPct: number;
  maxExecutionDiscountBps: number;
  maxProviderSpreadBps: number;
  maxPoolImpactBps: number;
  hedgeBandPct: HedgeBand[];
  maxLeverage: Exact;
  allowedPrograms?: Address[];
  agent: { mayPropose: boolean; maxProposalsPerDay: number; actions: AgentAction[] };
  signedBy: Address;
  sig: string;
}
/** The part of a policy its hash covers: everything but `hash`, `signedBy` and `sig`. */
export type PolicyBody = Omit<Policy, "hash" | "signedBy" | "sig">;

export interface PolicyEvaluation {
  /** A rule id of `POLICY_RULES`, alone or as `<id>:<subject>` (for example `hedgeBand:SOL`, `singleAsset:JUP`). */
  rule: string;
  state: "pass" | "breach";
  /** Observed value, in the rule's unit. */
  current: Exact;
  /** The bound that applies, in the rule's unit: the one breached, otherwise the nearer one. */
  limit: Exact;
  /** True when the Squads program enforces the setting; false for advisory rules (the "Policy" tag). */
  onChain: boolean;
}

export type PolicyRuleId =
  | "runway"
  | "singleAsset"
  | "executionDiscount"
  | "providerSpread"
  | "poolImpact"
  | "hedgeBand"
  | "leverage"
  | "allowedPrograms"
  | "agentDailyProposals"
  | "threshold"
  | "timeLock"
  | "agentPermission"
  | "spendingLimit";
export type PolicyRuleUnit = "months" | "pct" | "bps" | "x" | "count" | "sec" | "mask" | "raw";

export interface PolicyRuleInfo {
  /** The policy field the rule reads, or the snapshot field for on-chain rules. */
  field: string;
  onChain: boolean;
  unit: PolicyRuleUnit;
  /** `min`: current must be at least limit; `max`: at most limit; `band`: inside [min, max]; `equal`: equal. */
  bound: "min" | "max" | "band" | "equal";
  /** The subject after the colon, when the rule is per asset, per symbol or per spending limit. */
  subject?: "asset" | "symbol" | "spendingLimit";
}

// ---- runtime constants ----

export const AGENT_ACTIONS = ["swap", "hedge", "alert"] as const satisfies readonly AgentAction[];
export const POLICY_EVALUATION_STATES = ["pass", "breach"] as const satisfies readonly PolicyEvaluation["state"][];

/**
 * Every rule id. Advisory rules carry the "Policy" tag; on-chain rules carry the "On-chain" tag and are read
 * from the squadron snapshot, never from the policy document alone.
 */
export const POLICY_RULES = {
  runway: { field: "minRunwayMonths", onChain: false, unit: "months", bound: "min" },
  singleAsset: { field: "maxSingleAssetPct", onChain: false, unit: "pct", bound: "max", subject: "asset" },
  executionDiscount: { field: "maxExecutionDiscountBps", onChain: false, unit: "bps", bound: "max" },
  providerSpread: { field: "maxProviderSpreadBps", onChain: false, unit: "bps", bound: "max" },
  poolImpact: { field: "maxPoolImpactBps", onChain: false, unit: "bps", bound: "max", subject: "asset" },
  hedgeBand: { field: "hedgeBandPct", onChain: false, unit: "pct", bound: "band", subject: "symbol" },
  leverage: { field: "maxLeverage", onChain: false, unit: "x", bound: "max" },
  allowedPrograms: { field: "allowedPrograms", onChain: false, unit: "count", bound: "max" },
  agentDailyProposals: { field: "agent.maxProposalsPerDay", onChain: false, unit: "count", bound: "max" },
  threshold: { field: "threshold", onChain: true, unit: "count", bound: "min" },
  timeLock: { field: "timeLockSec", onChain: true, unit: "sec", bound: "min" },
  agentPermission: { field: "members[kind=agent]", onChain: true, unit: "mask", bound: "equal" },
  spendingLimit: { field: "spendingLimits", onChain: true, unit: "raw", bound: "max", subject: "spendingLimit" },
} as const satisfies Record<PolicyRuleId, PolicyRuleInfo>;
export const POLICY_RULE_IDS = Object.keys(POLICY_RULES) as PolicyRuleId[];

/** `<id>` or `<id>:<subject>`; the subject is a symbol, an asset symbol or mint, or an address. */
export const POLICY_RULE_PATTERN = `^(${POLICY_RULE_IDS.join("|")})(:[A-Za-z0-9._-]{1,64})?$`;

/** Squads member permission bits, used by the `agentPermission` rule (Initiate only is `1`). */
export const PERMISSION_MASK = { initiate: 1, vote: 2, execute: 4 } as const;

// ---- functions ----

/** The fields the policy hash covers. */
export function policyBody(p: Policy | PolicyBody): PolicyBody {
  const { hash: _h, signedBy: _s, sig: _g, ...body } = p as Policy;
  return body;
}

/** The exact bytes (as text) that SHA-256 is taken over to give `Policy.hash`. */
export function policyHashInput(p: Policy | PolicyBody): string {
  return canonicalJson(policyBody(p));
}

/** The text a member signs with the wallet's message signing. UTF-8, lines joined by `\n`, no trailing newline. */
export function policySigningMessage(multisig: Address, p: Pick<Policy, "version" | "hash">): string {
  return ["OpenSquadron policy", `multisig: ${multisig}`, `version: ${p.version}`, `hash: ${p.hash}`].join("\n");
}

/** Splits `hedgeBand:SOL` into its id and subject; returns null for a string that is not a rule. */
export function parseRule(rule: string): { id: PolicyRuleId; subject?: string } | null {
  if (!new RegExp(POLICY_RULE_PATTERN).test(rule)) return null;
  const at = rule.indexOf(":");
  if (at < 0) return { id: rule as PolicyRuleId };
  return { id: rule.slice(0, at) as PolicyRuleId, subject: rule.slice(at + 1) };
}

// ---- schemas ----

const Pct = z.int().min(0).max(100);
const Bps = z.int().min(0).max(10000);

export const AgentActionSchema = z.enum(AGENT_ACTIONS);
export const HedgeBandSchema = z
  .object({ symbol: z.string().min(1).max(16), min: Pct, max: Pct })
  .refine((b) => b.min <= b.max, { message: "min above max" })
  .meta({ description: "Hedge band in whole percent of the symbol's spot exposure" });
export const PolicySchema = z.object({
  version: z.int().min(1),
  hash: z.string().regex(new RegExp(SHA256_HEX_PATTERN)).meta({ description: "SHA-256 of canonicalJson(policyBody), lowercase hex" }),
  monthlySpendUsd: ExactSchema,
  minRunwayMonths: z.int().min(0).max(120),
  maxSingleAssetPct: z.int().min(1).max(100),
  maxExecutionDiscountBps: Bps,
  maxProviderSpreadBps: Bps,
  maxPoolImpactBps: Bps,
  hedgeBandPct: z.array(HedgeBandSchema),
  maxLeverage: ExactSchema,
  allowedPrograms: z.array(AddressSchema).optional(),
  agent: z.object({
    mayPropose: z.boolean(),
    maxProposalsPerDay: z.int().min(0).max(100),
    actions: z.array(AgentActionSchema),
  }),
  signedBy: AddressSchema,
  sig: SigSchema,
});
export const PolicyEvaluationSchema = z.object({
  rule: z.string().regex(new RegExp(POLICY_RULE_PATTERN)),
  state: z.enum(POLICY_EVALUATION_STATES),
  current: ExactSchema,
  limit: ExactSchema,
  onChain: z.boolean(),
});
