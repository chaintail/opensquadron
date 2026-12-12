/**
 * The policy evaluator (PLAN section 3.7 step 3, S23).
 *
 * Advisory rules (the "Policy" tag) compare the treasury's figures with the member-signed policy. On-chain rules
 * (the "On-chain" tag) read the settings the Squads program enforces from the squadron snapshot, never from the
 * policy document. Every figure is an exact decimal string; ratios are compared exactly and rounded only for
 * display, in the direction that keeps the shown figure on the same side of the limit.
 *
 * A rule whose input is absent is left out rather than guessed.
 */
import type { Address, Exact, Member, RiskReport, SquadronSnapshot } from "@opensquadron/contracts";
import type { Policy, PolicyEvaluation, PolicyRuleId } from "@opensquadron/contracts/agentic";
import { Ratio, compare, isExact, negate, normalize, subtract } from "./exact.ts";
import { PERMISSION, RULES, RULE_ORDER, ruleName } from "./rules.ts";

/** Places shown for ratios (runway months, percentages). */
export const RATIO_PLACES = 2;

/** Assets that `singleAsset` does not cap: cash is what the treasury concentrates into on purpose. */
export const DEFAULT_STABLE_ASSETS: readonly string[] = ["USDC", "USDT", "PYUSD", "USDS", "USDG", "EURC"];

export interface PolicyInputs {
  /** The squadron as read from chain. On-chain rules read only this. */
  snapshot: SquadronSnapshot;
  /** Treasury figures from `@opensquadron/risk`. */
  risk: Pick<RiskReport, "liquidReservesUsd" | "exposure" | "concentration" | "leverage">;
  /** Assets left out of `singleAsset`; defaults to `DEFAULT_STABLE_ASSETS`. */
  stableAssets?: readonly string[];
  /** Widest spread between the two price providers, in bps. */
  providerSpreadBps?: Exact;
  /** Discount of execution value to mark value, in bps (liquidity-adjusted against mark, or a quote against mark). */
  executionDiscountBps?: Exact;
  /** Price impact of a planned trade on its pool, per asset, in bps. */
  poolImpactBps?: { asset: string; bps: Exact }[];
  /** Programs that a planned or pending transaction calls. */
  programs?: Address[];
  /** Proposals the agent key created in the current UTC day. */
  agentProposalsToday?: number;
  /**
   * Floors for on-chain settings. `threshold` defaults to two approvals (or every human voter when fewer):
   * below it one key approves alone. `timeLockSec` defaults to 0.
   */
  onChainFloors?: { threshold?: number; timeLockSec?: number };
}

type Bound = "min" | "max" | "equal";

function row(id: PolicyRuleId, subject: string | undefined, breach: boolean, current: Exact, limit: Exact): PolicyEvaluation {
  return { rule: ruleName(id, subject), state: breach ? "breach" : "pass", current: normalize(current), limit: normalize(limit), onChain: RULES[id].onChain };
}

/** A plain figure against a bound. */
function bounded(id: PolicyRuleId, subject: string | undefined, current: Exact, limit: Exact, bound: Bound): PolicyEvaluation {
  const c = compare(current, limit);
  const breach = bound === "min" ? c < 0 : bound === "max" ? c > 0 : c !== 0;
  return row(id, subject, breach, current, limit);
}

/** A ratio against a bound; the shown figure rounds away from the limit's pass side so it never contradicts the state. */
function boundedRatio(id: PolicyRuleId, subject: string | undefined, ratio: Ratio, limit: Exact, bound: "min" | "max"): PolicyEvaluation {
  const c = ratio.compare(limit);
  const breach = bound === "min" ? c < 0 : c > 0;
  const shown = ratio.toExact(RATIO_PLACES, bound === "min" ? "floor" : "ceil");
  return row(id, subject, breach, shown, limit);
}

function exactInt(n: number, name: string): Exact {
  if (!Number.isSafeInteger(n)) throw new TypeError(`${name} must be a safe integer`);
  return String(n);
}

function requireExact(v: Exact, name: string): Exact {
  if (!isExact(v)) throw new TypeError(`${name} must be an exact decimal string, got ${JSON.stringify(v)}`);
  return v;
}

export function permissionMask(m: Pick<Member, "initiate" | "vote" | "execute">): number {
  return (m.initiate ? PERMISSION.initiate : 0) | (m.vote ? PERMISSION.vote : 0) | (m.execute ? PERMISSION.execute : 0);
}

type Evaluator = (p: Policy, i: PolicyInputs) => PolicyEvaluation[];
type ChainRule = { [K in PolicyRuleId]: (typeof RULES)[K]["onChain"] extends true ? K : never }[PolicyRuleId];
type ChainInputs = Pick<PolicyInputs, "snapshot" | "onChainFloors">;

function onChain(id: PolicyRuleId): id is ChainRule {
  return RULES[id].onChain;
}

const EVALUATORS: Record<Exclude<PolicyRuleId, ChainRule>, Evaluator> = {
  runway(p, i) {
    // Liquid reserves over the policy's monthly spend. With no spend there is no runway to keep.
    const spend = requireExact(p.monthlySpendUsd, "monthlySpendUsd");
    if (compare(spend, "0") <= 0) return [];
    const ratio = new Ratio(requireExact(i.risk.liquidReservesUsd, "liquidReservesUsd"), spend);
    return [boundedRatio("runway", undefined, ratio, exactInt(p.minRunwayMonths, "minRunwayMonths"), "min")];
  },
  singleAsset(p, i) {
    const stable = new Set(i.stableAssets ?? DEFAULT_STABLE_ASSETS);
    const limit = exactInt(p.maxSingleAssetPct, "maxSingleAssetPct");
    return i.risk.concentration
      .filter((c) => !stable.has(c.asset))
      .map((c) => bounded("singleAsset", c.asset, requireExact(c.sharePct, `concentration ${c.asset}`), limit, "max"));
  },
  executionDiscount(p, i) {
    if (i.executionDiscountBps === undefined) return [];
    return [bounded("executionDiscount", undefined, requireExact(i.executionDiscountBps, "executionDiscountBps"), exactInt(p.maxExecutionDiscountBps, "maxExecutionDiscountBps"), "max")];
  },
  providerSpread(p, i) {
    if (i.providerSpreadBps === undefined) return [];
    return [bounded("providerSpread", undefined, requireExact(i.providerSpreadBps, "providerSpreadBps"), exactInt(p.maxProviderSpreadBps, "maxProviderSpreadBps"), "max")];
  },
  poolImpact(p, i) {
    const limit = exactInt(p.maxPoolImpactBps, "maxPoolImpactBps");
    return (i.poolImpactBps ?? []).map((x) => bounded("poolImpact", x.asset, requireExact(x.bps, `poolImpact ${x.asset}`), limit, "max"));
  },
  hedgeBand(p, i) {
    // Hedge share = short perp USD / spot USD, in percent. A long perp counts as a negative hedge.
    // No spot and no perp: nothing to hedge, inside the band at 0. Perp with no spot is not a hedge and is
    // left to `leverage`.
    const out: PolicyEvaluation[] = [];
    for (const band of p.hedgeBandPct) {
      const min = exactInt(band.min, "hedge band min");
      const max = exactInt(band.max, "hedge band max");
      const line = i.risk.exposure.find((e) => e.asset === band.symbol);
      const spot = line ? requireExact(line.spotUsd, `${band.symbol} spotUsd`) : "0";
      const perp = line ? requireExact(line.perpUsd, `${band.symbol} perpUsd`) : "0";
      if (compare(spot, "0") <= 0) {
        if (compare(perp, "0") === 0) out.push(row("hedgeBand", band.symbol, false, "0", min));
        continue;
      }
      const ratio = new Ratio(negate(perp), spot, "100");
      if (ratio.compare(min) < 0) out.push(row("hedgeBand", band.symbol, true, ratio.toExact(RATIO_PLACES, "floor"), min));
      else if (ratio.compare(max) > 0) out.push(row("hedgeBand", band.symbol, true, ratio.toExact(RATIO_PLACES, "ceil"), max));
      else {
        const shown = ratio.toExact(RATIO_PLACES, "halfEven");
        // Nearer bound; a tie goes to the upper bound.
        const nearer = compare(subtract(shown, min), subtract(max, shown)) < 0 ? min : max;
        out.push(row("hedgeBand", band.symbol, false, shown, nearer));
      }
    }
    return out;
  },
  leverage(p, i) {
    return [bounded("leverage", undefined, requireExact(i.risk.leverage, "leverage"), requireExact(p.maxLeverage, "maxLeverage"), "max")];
  },
  allowedPrograms(p, i) {
    // Count of distinct programs called outside the allow list; the limit is zero.
    if (p.allowedPrograms === undefined || i.programs === undefined) return [];
    const allowed = new Set(p.allowedPrograms);
    const outside = new Set(i.programs.filter((x) => !allowed.has(x)));
    return [bounded("allowedPrograms", undefined, exactInt(outside.size, "programs outside"), "0", "max")];
  },
  agentDailyProposals(p, i) {
    if (i.agentProposalsToday === undefined || !i.snapshot.members.some((m) => m.kind === "agent")) return [];
    const limit = p.agent.mayPropose ? p.agent.maxProposalsPerDay : 0;
    return [bounded("agentDailyProposals", undefined, exactInt(i.agentProposalsToday, "agentProposalsToday"), exactInt(limit, "maxProposalsPerDay"), "max")];
  },
};

const CHAIN: Record<ChainRule, (i: ChainInputs) => PolicyEvaluation[]> = {
  threshold(i) {
    const voters = i.snapshot.members.filter((m) => m.kind === "human" && m.vote).length;
    const floor = i.onChainFloors?.threshold ?? Math.min(2, voters);
    return [bounded("threshold", undefined, exactInt(i.snapshot.threshold, "threshold"), exactInt(floor, "threshold floor"), "min")];
  },
  timeLock(i) {
    const floor = i.onChainFloors?.timeLockSec ?? 0;
    return [bounded("timeLock", undefined, exactInt(i.snapshot.timeLockSec, "timeLockSec"), exactInt(floor, "time lock floor"), "min")];
  },
  agentPermission(i) {
    // An agent key holds Initiate only (mask 1): it proposes and never approves or executes.
    const agents = i.snapshot.members.filter((m) => m.kind === "agent");
    const several = agents.length > 1;
    return agents.map((m) => bounded("agentPermission", several ? m.key : undefined, exactInt(permissionMask(m), "mask"), exactInt(PERMISSION.initiate, "initiate"), "equal"));
  },
  spendingLimit(i) {
    // Spent in the period against the amount. A spending limit an agent key can use moves funds without a vote:
    // that is a breach with the whole amount against a limit of zero.
    const agentKeys = new Set(i.snapshot.members.filter((m) => m.kind === "agent").map((m) => m.key));
    return i.snapshot.spendingLimits.map((s) => {
      const amount = requireExact(s.amount, "spending limit amount");
      if (s.members.some((k) => agentKeys.has(k))) return row("spendingLimit", s.address, true, amount, "0");
      const spent = subtract(amount, requireExact(s.remaining, "spending limit remaining"));
      return bounded("spendingLimit", s.address, spent, amount, "max");
    });
  },
};

/** Evaluate the settings enforced by Squads, including when the squadron has no signed policy. */
export function evaluateOnChain(snapshot: SquadronSnapshot, onChainFloors?: PolicyInputs["onChainFloors"]): PolicyEvaluation[] {
  const inputs = { snapshot, ...(onChainFloors ? { onChainFloors } : {}) };
  return RULE_ORDER.filter(onChain).flatMap((id) => CHAIN[id](inputs));
}

/**
 * Evaluate a policy against the treasury and the squadron snapshot. Pass a policy that `checkPolicy` accepted.
 * Results come in rule-table order, advisory rules first, then on-chain rules.
 */
export function evaluate(policy: Policy, inputs: PolicyInputs): PolicyEvaluation[] {
  return RULE_ORDER.flatMap((id) => onChain(id) ? CHAIN[id](inputs) : EVALUATORS[id](policy, inputs));
}

/** The evaluations in breach. */
export function breaches(evaluations: readonly PolicyEvaluation[]): PolicyEvaluation[] {
  return evaluations.filter((e) => e.state === "breach");
}

/** Advisory evaluations (the "Policy" tag) and on-chain ones (the "On-chain" tag), for the two groups of S23. */
export function groupByTag(evaluations: readonly PolicyEvaluation[]): { policy: PolicyEvaluation[]; onChain: PolicyEvaluation[] } {
  return { policy: evaluations.filter((e) => !e.onChain), onChain: evaluations.filter((e) => e.onChain) };
}
