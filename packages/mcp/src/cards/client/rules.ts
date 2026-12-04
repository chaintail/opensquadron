/**
 * Policy rules as rows: the name, the current value and the limit in the words of S23 ("Runway", "8.0 months",
 * "min 6 months"). The unit and bound of each rule copy `POLICY_RULES` of the contracts, which pulls in zod;
 * a test holds this table to that one.
 */
import type { PolicyEvaluation } from "@opensquadron/contracts/agentic";
import { NBSP, compareExact, decimalParts, div100 } from "./exact.ts";
import type { Rounding } from "./exact.ts";
import { shortKey } from "./time.ts";

type Unit = "months" | "pct" | "bps" | "x" | "count" | "sec" | "mask" | "raw";
type Bound = "min" | "max" | "band" | "equal";
interface RuleDef {
  name: string;
  onChain: boolean;
  unit: Unit;
  bound: Bound;
  /** The subject after the colon is shown in the current value ("SOL 81%"). */
  subjectInCurrent?: boolean;
}

export const RULE_DEFS: Record<string, RuleDef> = {
  runway: { name: "Runway", onChain: false, unit: "months", bound: "min" },
  singleAsset: { name: "Single asset", onChain: false, unit: "pct", bound: "max", subjectInCurrent: true },
  executionDiscount: { name: "Price tolerance", onChain: false, unit: "bps", bound: "max" },
  providerSpread: { name: "Price sources apart", onChain: false, unit: "bps", bound: "max" },
  poolImpact: { name: "Pool impact", onChain: false, unit: "bps", bound: "max", subjectInCurrent: true },
  hedgeBand: { name: "Hedge band", onChain: false, unit: "pct", bound: "band", subjectInCurrent: true },
  leverage: { name: "Leverage", onChain: false, unit: "x", bound: "max" },
  allowedPrograms: { name: "Allowed programs", onChain: false, unit: "count", bound: "max" },
  agentDailyProposals: { name: "Proposals per day", onChain: false, unit: "count", bound: "max" },
  threshold: { name: "Threshold", onChain: true, unit: "count", bound: "min" },
  timeLock: { name: "Time lock", onChain: true, unit: "sec", bound: "min" },
  agentPermission: { name: "Agent permission", onChain: true, unit: "mask", bound: "equal" },
  spendingLimit: { name: "Spending limit", onChain: true, unit: "raw", bound: "max", subjectInCurrent: true },
};

export interface RuleView {
  /** The rule id and its subject, "hedgeBand:SOL". */
  rule: string;
  id: string;
  subject?: string;
  name: string;
  current: string;
  limit: string;
  breach: boolean;
  onChain: boolean;
}

export interface HedgeBandInput {
  symbol: string;
  min: number;
  max: number;
}

/** Up to one decimal, a trailing ".0" dropped; `rounding` is named by the caller so a breach never reads as a pass. */
function trimmed(value: string, rounding: Rounding): string {
  const p = decimalParts(value, 1, rounding);
  const whole = p.whole;
  return p.fraction === "0" || p.fraction === "" ? whole : `${whole}.${p.fraction}`;
}

function toPercentBps(bps: string, rounding: Rounding): string {
  const p = decimalParts(div100(bps), 2, rounding);
  return `${p.whole}.${p.fraction}%`;
}

function permission(mask: string): string {
  const n = Number(mask);
  if (!Number.isInteger(n) || n < 0) return mask;
  if ((n & 4) !== 0) return "Can execute";
  if ((n & 2) !== 0) return "Can vote";
  if ((n & 1) !== 0) return "Propose only";
  return "No access";
}

/** Rounds in the direction that keeps a breach visible: down for a minimum, up for a maximum. */
function direction(bound: Bound, current: string, limit: string): Rounding {
  if (bound === "min") return "floor";
  if (bound === "max") return "ceil";
  return compareExact(current, limit) < 0 ? "floor" : "ceil";
}

export function ruleView(e: PolicyEvaluation, band?: HedgeBandInput): RuleView {
  const at = e.rule.indexOf(":");
  const id = at < 0 ? e.rule : e.rule.slice(0, at);
  const subject = at < 0 ? undefined : e.rule.slice(at + 1);
  const def = RULE_DEFS[id];
  const breach = e.state === "breach";
  if (!def) return { rule: e.rule, id, subject, name: id, current: e.current, limit: e.limit, breach, onChain: e.onChain };
  const rounding = direction(def.bound, e.current, e.limit);
  const sub = def.subjectInCurrent && subject !== undefined ? `${id === "spendingLimit" ? shortKey(subject) : subject} ` : "";
  let current: string;
  let limit: string;
  switch (def.unit) {
    case "months":
      {
        const m = decimalParts(e.current, 1, rounding);
        current = `${m.whole}.${m.fraction}${NBSP}months`;
      }
      limit = `${def.bound} ${trimmed(e.limit, "halfEven")}${NBSP}months`;
      break;
    case "pct":
      current = id === "hedgeBand" ? `${sub}${trimmed(e.current, rounding)}%${NBSP}hedged` : `${sub}${trimmed(e.current, rounding)}%`;
      if (def.bound === "band") {
        const useBand = band && subject !== undefined && band.symbol === subject;
        limit = useBand ? `${band.min}% to ${band.max}%` : compareExact(e.current, e.limit) < 0 ? `min ${trimmed(e.limit, "halfEven")}%` : `max ${trimmed(e.limit, "halfEven")}%`;
      } else limit = `${def.bound} ${trimmed(e.limit, "halfEven")}%`;
      break;
    case "bps":
      current = `${sub}${toPercentBps(e.current, rounding)}`;
      limit = `${def.bound} ${toPercentBps(e.limit, "halfEven")}`;
      break;
    case "x": {
      const c = decimalParts(e.current, 2, rounding);
      const l = decimalParts(e.limit, 2, "halfEven");
      current = `${c.whole}.${c.fraction}x`;
      limit = `${def.bound} ${l.whole}.${l.fraction}x`;
      break;
    }
    case "sec":
      current = `${e.current}${NBSP}s`;
      limit = `${def.bound} ${e.limit}${NBSP}s`;
      break;
    case "mask":
      current = permission(e.current);
      limit = permission(e.limit);
      break;
    case "count":
      current = id === "agentDailyProposals" ? `${e.current}${NBSP}today` : e.current;
      limit = `${def.bound} ${e.limit}`;
      break;
    default:
      current = `${sub}${e.current}`;
      limit = `${def.bound} ${e.limit}`;
  }
  return { rule: e.rule, id, subject, name: def.name, current, limit, breach, onChain: def.onChain || e.onChain };
}

/** The short form of a breach for a pill: "Single asset SOL 81%", "Runway 5.2 months". */
export function pillText(v: RuleView): string {
  return `${v.name} ${v.current}`;
}

/** "1 breach", "2 breaches". */
export function breachCount(n: number): string {
  return `${n} ${n === 1 ? "breach" : "breaches"}`;
}
