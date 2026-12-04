/**
 * The rule table of `@opensquadron/contracts/agentic` (`POLICY_RULES`), carried as a value because `policy`
 * takes only types from `contracts`. The type annotation makes any drift from the contract a type error;
 * `test/parity.test.ts` also compares the values.
 */
import type { POLICY_RULES as ContractRules, PolicyRuleId } from "@opensquadron/contracts/agentic";

export const RULES: typeof ContractRules = {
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
};

/** Rule ids in table order; evaluations come out in this order. */
export const RULE_ORDER = Object.keys(RULES) as PolicyRuleId[];

/** Squads member permission bits (`PERMISSION_MASK` in contracts). */
export const PERMISSION = { initiate: 1, vote: 2, execute: 4 } as const;

const SUBJECT = /^[A-Za-z0-9._-]{1,64}$/;

/** `<id>` or `<id>:<subject>`, refusing a subject the rule pattern would not accept. */
export function ruleName(id: PolicyRuleId, subject?: string): string {
  if (subject === undefined) return id;
  if (!SUBJECT.test(subject)) throw new RangeError(`Rule subject ${JSON.stringify(subject)} is not 1 to 64 of [A-Za-z0-9._-]`);
  return `${id}:${subject}`;
}
