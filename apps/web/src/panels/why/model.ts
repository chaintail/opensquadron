/**
 * What the "Why" panel shows, worked out from one agent run record: the rule that fired with its
 * numbers, the figures after the chosen option, the agent's reason and the readings behind them.
 * Pure functions on exact decimal strings; nothing here touches React.
 */
import { POLICY_RULES, runIdFromMemo } from "@opensquadron/contracts/agentic";
import type { AgentRunRecord, NamedReading, PolicyEvaluation, PolicyRuleId } from "@opensquadron/contracts/agentic";
import type { Exact } from "@opensquadron/contracts";
import { divide } from "@opensquadron/risk";
import { MINUS, NBSP, percent, readingAge } from "@opensquadron/ui-web";
import type { Rounding } from "@opensquadron/ui-web";
import { WORDS } from "./words.ts";

type Unit = (typeof POLICY_RULES)[PolicyRuleId]["unit"];
type Bound = "min" | "max" | "is";

export const SOURCE_AGE_MS = 60_000;

export interface WhyRule {
  /** The evaluation key: `hedgeBand:SOL`. */
  key: string;
  label: string;
  subject?: string;
  current: string;
  limit: string;
  bound: Bound;
  onChain: boolean;
  /** "Hedge band SOL 71.4%, max 50%". */
  text: string;
}

export interface WhyRow {
  key: "before" | "after" | "impact";
  label: string;
  value: string;
  /** "max 1.00%", where the row has a limit. */
  limit?: string;
  readings: NamedReading[];
}

export interface WhyModel {
  runId: string;
  at: number;
  rule?: WhyRule;
  rows: WhyRow[];
  reason?: { text: string; by: "rule" | "model" };
  /** Every reading a chip is drawn from. */
  shown: NamedReading[];
}

const ROUNDING: Rounding = "halfEven";
const CHIPS_PER_ROW = 2;
const RULE_IDS = Object.keys(POLICY_RULES) as PolicyRuleId[];

/** The run id a proposal names in its memo, or null for a proposal no agent made. */
export function runIdOf(memo: string | undefined): string | null {
  return runIdFromMemo(memo);
}

export function splitRule(rule: string): { id: PolicyRuleId; subject?: string } | null {
  const [head = "", ...rest] = rule.split(":");
  const id = RULE_IDS.find((r) => r === head);
  if (!id) return null;
  return rest.length > 0 ? { id, subject: rest.join(":") } : { id };
}

function fixed(value: Exact, places: number): string {
  // Fixed places through the kit's percent formatter, minus its sign glyph.
  return percent(value, places, ROUNDING).replace("%", "");
}

function hasFraction(value: Exact): boolean {
  const [, fraction = ""] = value.split(".");
  return /[1-9]/.test(fraction);
}

/** A value in the unit of its rule: "71.4%", "0.98%", "8.0 months", "2.01x", "600 s". */
export function formatUnit(unit: Unit, value: Exact): string {
  switch (unit) {
    case "pct":
      return percent(value, hasFraction(value) ? 1 : 0, ROUNDING);
    case "bps":
      return percent(divide(value, "100", { places: 4, rounding: ROUNDING }), 2, ROUNDING);
    case "months":
      return `${fixed(value, 1)}${NBSP}${WORDS.months}`;
    case "x":
      return `${fixed(value, 2)}x`;
    case "sec":
      return `${fixed(value, 0)}${NBSP}${WORDS.seconds}`;
    case "count":
      return fixed(value, 0);
    default:
      return value.startsWith("-") ? `${MINUS}${value.slice(1)}` : value;
  }
}

function compareExact(a: Exact, b: Exact): number {
  const [aw = "0", af = ""] = a.replace("-", "").split(".");
  const [bw = "0", bf = ""] = b.replace("-", "").split(".");
  const n = Math.max(af.length, bf.length);
  const x = BigInt(`${aw}${af.padEnd(n, "0")}`) * (a.startsWith("-") ? -1n : 1n);
  const y = BigInt(`${bw}${bf.padEnd(n, "0")}`) * (b.startsWith("-") ? -1n : 1n);
  return x < y ? -1 : x > y ? 1 : 0;
}

function boundOf(bound: (typeof POLICY_RULES)[PolicyRuleId]["bound"], e: PolicyEvaluation): Bound {
  if (bound === "equal") return "is";
  if (bound === "band") return compareExact(e.current, e.limit) >= 0 ? "max" : "min";
  return bound;
}

/** The evaluation that fired: the breach the chosen option answers, else the first breach. */
export function firedEvaluation(run: AgentRunRecord): PolicyEvaluation | undefined {
  const breaches = run.evaluations.filter((e) => e.state === "breach");
  const chosen = run.options.find((o) => o.id === run.chosen?.id);
  return breaches.find((e) => chosen && Object.hasOwn(chosen.effect, e.rule)) ?? breaches[0];
}

function ruleOf(e: PolicyEvaluation): WhyRule | undefined {
  const parts = splitRule(e.rule);
  if (!parts) return undefined;
  const info = POLICY_RULES[parts.id];
  const label = WORDS.rules[parts.id];
  const current = formatUnit(info.unit, e.current);
  const limit = formatUnit(info.unit, e.limit);
  const bound = boundOf(info.bound, e);
  const name = parts.subject ? `${label} ${parts.subject}` : label;
  return { key: e.rule, label, subject: parts.subject, current, limit, bound, onChain: e.onChain, text: `${name} ${current}, ${WORDS[bound]} ${limit}` };
}

/** Distinct sources among the readings that mention the subject, first seen first. */
export function readingsFor(inputs: readonly NamedReading[], subject: string | undefined, prefix?: string): NamedReading[] {
  const mentions = (r: NamedReading) => (subject ? r.name.split(/[.-]/).some((t) => t.toLowerCase() === subject.toLowerCase()) : true);
  const named = prefix ? inputs.filter((r) => r.name.startsWith(prefix)) : [...inputs];
  // Never borrow an unrelated price or a different pool to fill an empty source line.
  const pool = named.filter(mentions);
  const seen = new Set<string>();
  const out: NamedReading[] = [];
  for (const r of pool) {
    if (seen.has(r.source)) continue;
    seen.add(r.source);
    out.push(r);
    if (out.length === CHIPS_PER_ROW) break;
  }
  return out;
}

/** Everything the panel draws, or null when the run holds nothing to show. */
export function buildWhy(run: AgentRunRecord): WhyModel | null {
  const fired = firedEvaluation(run);
  const rule = fired ? ruleOf(fired) : undefined;
  const parts = fired ? splitRule(fired.rule) : null;
  const chosen = run.options.find((o) => o.id === run.chosen?.id);
  const rows: WhyRow[] = [];
  if (fired && rule && parts) {
    const unit = POLICY_RULES[parts.id].unit;
    const base = readingsFor(run.inputs, parts.subject);
    rows.push({ key: "before", label: WORDS.before, value: rule.current, readings: base });
    const after = chosen?.effect[fired.rule];
    if (after !== undefined) rows.push({ key: "after", label: WORDS.after, value: formatUnit(unit, after), readings: base });
  }
  const impact = chosen?.effect.poolImpactBps;
  if (impact !== undefined) {
    const caps = run.evaluations.filter(e => splitRule(e.rule)?.id === "poolImpact");
    const cap = (parts?.subject ? caps.find(e => splitRule(e.rule)?.subject === parts.subject) : undefined)
      ?? caps.find(e => !splitRule(e.rule)?.subject)
      ?? (!parts?.subject && caps.length === 1 ? caps[0] : undefined);
    const subject = cap ? splitRule(cap.rule)?.subject : parts?.subject;
    rows.push({
      key: "impact",
      label: WORDS.poolImpact,
      value: formatUnit("bps", impact),
      limit: cap ? `${WORDS.max}${NBSP}${formatUnit("bps", cap.limit)}` : undefined,
      readings: readingsFor(run.inputs, subject, "pool."),
    });
  }
  const reason = run.chosen ? { text: run.chosen.reason, by: run.chosen.by } : undefined;
  if (!rule && rows.length === 0 && !reason) return null;
  const shown = [...new Map(rows.flatMap((r) => r.readings).map((r) => [r.name, r])).values()];
  return { runId: run.runId, at: run.at, rule, rows, reason, shown };
}

export const hasCoingecko = (m: WhyModel): boolean => m.shown.some((r) => r.source === "coingecko");
export const hasStale = (m: WhyModel, now = Date.now()): boolean =>
  m.shown.some(r => readingAge(r, Math.min(now, r.observedAt), SOURCE_AGE_MS).old);

/** True when two rows were read from the same readings, so one chip line can serve both. */
export const sameReadings = (a: WhyRow, b: WhyRow): boolean => a.readings.length === b.readings.length && a.readings.every((r, i) => r.name === b.readings[i]?.name);
