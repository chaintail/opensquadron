/**
 * S23 Policy: what the rows say, what the form accepts, and what the wallet signs.
 *
 * Pure functions over the contract types; no React, no DOM, no clock. Money and percentages stay
 * exact decimal strings. Whole-number fields (months, percent, counts) are the contract's `int`s.
 */
import type { Address, Exact, Member, PoolLiquidity, SquadronSnapshot } from "@opensquadron/contracts";
import type { Policy, PolicyBody, PolicyEvaluation } from "@opensquadron/contracts/agentic";
import { calculateLiquidityAdjustedUsd, divide, multiply, subtract } from "@opensquadron/risk";
import { MINUS, compareExact, decimalParts, keepUnits, leverage, percent, tokenFromRaw, usd } from "@opensquadron/ui-web";
import type { Rounding } from "@opensquadron/ui-web";
import { W } from "./words.ts";

// ---------- rule names ----------

/** `hedgeBand:SOL` into its id and subject. Evaluations arrive in this form already checked by the evaluator. */
export function splitRule(rule: string): { id: string; subject?: string } {
  const at = rule.indexOf(":");
  return at < 0 ? { id: rule } : { id: rule.slice(0, at), subject: rule.slice(at + 1) };
}

// ---------- number text ----------

/** An exact decimal at fixed places in the named rounding, "8.0". True minus. */
export function fixed(value: Exact, places: number, rounding: Rounding): string {
  const p = decimalParts(value, places, rounding);
  const body = p.fraction ? `${p.whole}.${p.fraction}` : p.whole;
  return p.negative && !p.zero ? `${MINUS}${body}` : body;
}

/** Basis points as percent with two places: 50 reads "0.50%". */
export function bpsPercent(bps: number): string {
  return `${bpsToPercentText(String(bps))}%`;
}

function bpsToPercentText(bps: string): string {
  const n = BigInt(bps);
  const whole = n / 100n;
  const rest = (n % 100n).toString().padStart(2, "0");
  return `${whole}.${rest}`;
}

/** A price: two places from $1, four below $1, six below $0.01, so a small token never reads "$0.00". */
export function priceText(value: Exact): string {
  const v = compareExact(value, "1") >= 0 ? 2 : compareExact(value, "0.01") >= 0 ? 4 : 6;
  const p = decimalParts(value, v, "halfEven");
  if (p.zero && compareExact(value, "0") > 0) return "<$0.000001";
  return `$${p.whole}.${p.fraction}`;
}

/** Whole dollars, grouped: "$4,210,000". For pool depth, which no one signs over. */
export function wholeUsd(value: Exact): string {
  return `$${decimalParts(value, 0, "halfEven").whole}`;
}

/** "9f2c41ab…7e10": the first 8 and last 4 characters. */
export function shortHash(hash: string): string {
  return hash.length <= 13 ? hash : `${hash.slice(0, 8)}…${hash.slice(-4)}`;
}

// ---------- rows ----------

export type RuleState = "pass" | "breach" | "none";
export type RuleTag = "policy" | "onChain";

export interface RuleRow {
  /** The test id tail: `runway`, `singleAsset-SOL`. */
  key: string;
  /** The rule group the row belongs to (one of the ten fields, or an on-chain setting). */
  group: string;
  name: string;
  current?: string;
  limit?: string;
  state: RuleState;
  tag: RuleTag;
}

function find(evals: readonly PolicyEvaluation[], id: string): PolicyEvaluation[] {
  return evals.filter((e) => splitRule(e.rule).id === id);
}

function stateOf(e: PolicyEvaluation | undefined): RuleState {
  return e === undefined ? "none" : e.state;
}

/** Breaches first, otherwise the order the evaluator gave. */
function breachesFirst<T extends { state: RuleState }>(rows: T[]): T[] {
  return [...rows.filter((r) => r.state === "breach"), ...rows.filter((r) => r.state !== "breach")];
}

/**
 * The figure at `places`, rounded to nearest unless that puts it on the other side of the bound than
 * its state says (60.2 against a cap of 60 must not read "60"); then it rounds the way the state points.
 */
export function shown(current: Exact, places: number, state: RuleState, bound: "min" | "max", limit: Exact): string {
  const nearest = fixed(current, places, "halfEven");
  if (state === "none") return nearest;
  const c = compareExact(nearest.replace(MINUS, "-").replace(/,/g, ""), limit);
  const holds = bound === "min" ? c >= 0 : c <= 0;
  if (holds === (state === "pass")) return nearest;
  return fixed(current, places, (bound === "min") === (state === "pass") ? "ceil" : "floor");
}

const pct0 = (v: Exact, state: RuleState, bound: "min" | "max", limit: Exact) => `${shown(v, 0, state, bound, limit)}%`;

/** The ten fields of the "Policy" group, in the spec's order. `evals` may be empty while a read is pending or failed. */
export function policyRows(policy: Policy, evals: readonly PolicyEvaluation[]): RuleRow[] {
  const rows: RuleRow[] = [];
  const row = (group: string, name: string, extra: Partial<RuleRow> & { subject?: string }): void => {
    const { subject, ...rest } = extra;
    rows.push({ key: subject ? `${group}-${subject}` : group, group, name, state: "none", tag: "policy", ...rest });
  };

  row("monthlySpend", W.rule.monthlySpend, { current: usd(policy.monthlySpendUsd, "halfEven") });

  const runway = find(evals, "runway")[0];
  row("runway", W.rule.runway, {
    ...(runway ? { current: W.months(shown(runway.current, 1, stateOf(runway), "min", String(policy.minRunwayMonths))) } : {}),
    limit: W.min(W.months(String(policy.minRunwayMonths))),
    state: stateOf(runway),
  });

  const single = breachesFirst(
    find(evals, "singleAsset").map((e) => ({
      e,
      subject: splitRule(e.rule).subject ?? "",
      state: stateOf(e),
    })),
  );
  if (single.length === 0) row("singleAsset", W.rule.singleAsset, { limit: W.max(`${policy.maxSingleAssetPct}%`) });
  for (const s of single) {
    row("singleAsset", W.rule.singleAsset, {
      subject: s.subject,
      current: `${s.subject} ${pct0(s.e.current, s.state, "max", String(policy.maxSingleAssetPct))}`,
      limit: W.max(`${policy.maxSingleAssetPct}%`),
      state: s.state,
    });
  }

  row("executionDiscount", W.rule.executionDiscount, { limit: W.max(bpsPercent(policy.maxExecutionDiscountBps)) });
  row("providerSpread", W.rule.providerSpread, { limit: W.max(bpsPercent(policy.maxProviderSpreadBps)) });
  row("poolImpact", W.rule.poolImpact, { limit: W.max(bpsPercent(policy.maxPoolImpactBps)) });

  const bands = policy.hedgeBandPct.map((b) => {
    const e = find(evals, "hedgeBand").find((x) => splitRule(x.rule).subject === b.symbol);
    return { b, e, state: stateOf(e) };
  });
  for (const x of breachesFirst(bands)) {
    // Round so the shown figure never lands on the wrong side of its band: against the bound it breaks, or the nearer one.
    const below = x.e !== undefined && compareExact(x.e.current, String(x.b.min)) < 0;
    const bound = below ? "min" : "max";
    const limit = String(below ? x.b.min : x.b.max);
    const text = x.e ? shown(x.e.current, 0, x.state, bound, limit) : "";
    row("hedgeBand", W.rule.hedgeBand, {
      subject: x.b.symbol,
      ...(x.e ? { current: W.hedged(x.b.symbol, `${text}%`) } : {}),
      limit: W.band(x.b.min, x.b.max),
      state: x.state,
    });
  }
  if (bands.length === 0) row("hedgeBand", W.rule.hedgeBand, {});

  const lev = find(evals, "leverage")[0];
  row("leverage", W.rule.leverage, {
    ...(lev ? { current: leverage(lev.current, "halfEven") } : {}),
    limit: W.max(leverage(policy.maxLeverage, "halfEven")),
    state: stateOf(lev),
  });

  row("agentMayPropose", W.rule.agentMayPropose, { current: policy.agent.mayPropose ? W.yes : W.no });
  row("agentDailyProposals", W.rule.agentDailyProposals, { limit: W.max(String(policy.agent.maxProposalsPerDay)) });
  return rows;
}

/** A spending limit's token amount: raw units to the mint's decimals, in its symbol. */
export interface AssetInfo {
  symbol: string;
  decimals: number;
}

/** The four settings the Squads program enforces, read from the snapshot; evaluations give the state. */
export function onChainRows(snapshot: SquadronSnapshot, evals: readonly PolicyEvaluation[], assets: Readonly<Record<string, AssetInfo>>): RuleRow[] {
  const rows: RuleRow[] = [];
  const voters = snapshot.members.filter((m) => m.vote).length;
  const threshold = find(evals, "threshold")[0];
  rows.push({ key: "threshold", group: "threshold", name: W.rule.threshold, current: W.ofCount(snapshot.threshold, voters), state: stateOf(threshold), tag: "onChain" });
  const lock = find(evals, "timeLock")[0];
  rows.push({ key: "timeLock", group: "timeLock", name: W.rule.timeLock, current: W.seconds(String(snapshot.timeLockSec)), state: stateOf(lock), tag: "onChain" });

  const agents = snapshot.members.filter((m) => m.kind === "agent");
  if (agents.length === 0) {
    rows.push({ key: "agentPermission", group: "agentPermission", name: W.rule.agentPermission, current: W.none, state: "none", tag: "onChain" });
  }
  for (const m of agents) {
    const e = find(evals, "agentPermission").find((x) => (splitRule(x.rule).subject ?? m.key) === m.key);
    rows.push({
      key: agents.length > 1 ? `agentPermission-${m.key}` : "agentPermission",
      group: "agentPermission",
      name: W.rule.agentPermission,
      current: permissionWords(m),
      state: stateOf(e),
      tag: "onChain",
    });
  }

  if (snapshot.spendingLimits.length === 0) {
    rows.push({ key: "spendingLimit", group: "spendingLimit", name: W.rule.spendingLimit, current: W.none, state: "none", tag: "onChain" });
  }
  for (const s of snapshot.spendingLimits) {
    const e = find(evals, "spendingLimit").find((x) => splitRule(x.rule).subject === s.address);
    const a = assets[s.mint] ?? (s.mint === "SOL" ? { symbol: "SOL", decimals: 9 } : undefined);
    const text = (raw: string) => (a ? tokenFromRaw(raw, a.decimals, a.symbol, "halfEven") : raw);
    const spent = (BigInt(s.amount) - BigInt(s.remaining)).toString();
    rows.push({
      key: `spendingLimit-${s.address}`,
      group: "spendingLimit",
      name: W.rule.spendingLimit,
      current: keepUnits(text(spent)),
      limit: W.max(keepUnits(text(s.amount))),
      state: stateOf(e),
      tag: "onChain",
    });
  }
  return rows;
}

/** What an agent key may do, in words: "Propose only", otherwise what it can also do. */
export function permissionWords(m: Pick<Member, "vote" | "execute">): string {
  if (m.execute) return W.canExecute;
  if (m.vote) return W.canVote;
  return W.proposeOnly;
}

/** Evaluations in breach, across both groups. */
export function breachCount(evals: readonly PolicyEvaluation[]): number {
  return evals.filter((e) => e.state === "breach").length;
}

/** The name a member goes by on the version card, when the squadron gave one. */
export function memberLabel(snapshot: SquadronSnapshot | undefined, key: Address): string | null {
  return snapshot?.members.find((m) => m.key === key)?.label ?? null;
}

// ---------- the form ----------

export interface HedgeDraft {
  symbol: string;
  min: string;
  max: string;
}

/** Text the person typed, one string per field; percent fields hold percent ("0.50"), not basis points. */
export interface Draft {
  monthlySpendUsd: string;
  minRunwayMonths: string;
  maxSingleAssetPct: string;
  maxExecutionDiscountPct: string;
  maxProviderSpreadPct: string;
  maxPoolImpactPct: string;
  hedge: HedgeDraft[];
  maxLeverage: string;
  mayPropose: boolean;
  maxProposalsPerDay: string;
}

/** What a new policy starts from, and what the form shows for the rules a policy lacks. */
export const DEFAULT_POLICY: PolicyBody = {
  version: 1,
  monthlySpendUsd: "0",
  minRunwayMonths: 6,
  maxSingleAssetPct: 60,
  maxExecutionDiscountBps: 50,
  maxProviderSpreadBps: 100,
  maxPoolImpactBps: 100,
  hedgeBandPct: [{ symbol: "SOL", min: 50, max: 65 }],
  maxLeverage: "2",
  agent: { mayPropose: false, maxProposalsPerDay: 3, actions: ["swap", "hedge", "alert"] },
};

export function draftFrom(p: PolicyBody): Draft {
  return {
    monthlySpendUsd: p.monthlySpendUsd,
    minRunwayMonths: String(p.minRunwayMonths),
    maxSingleAssetPct: String(p.maxSingleAssetPct),
    maxExecutionDiscountPct: bpsToPercentText(String(p.maxExecutionDiscountBps)),
    maxProviderSpreadPct: bpsToPercentText(String(p.maxProviderSpreadBps)),
    maxPoolImpactPct: bpsToPercentText(String(p.maxPoolImpactBps)),
    hedge: p.hedgeBandPct.map((b) => ({ symbol: b.symbol, min: String(b.min), max: String(b.max) })),
    maxLeverage: p.maxLeverage,
    mayPropose: p.agent.mayPropose,
    maxProposalsPerDay: String(p.agent.maxProposalsPerDay),
  };
}

/** Field ids, which are also the tails of the test ids `s23-field-<id>`. */
export type FieldId = string;

const WHOLE = /^[0-9]{1,6}$/;
const MONEY = /^(0|[1-9][0-9]{0,11})(\.[0-9]{1,2})?$/;
const PERCENT = /^(0|[1-9][0-9]{0,2})(\.[0-9]{1,2})?$/;
const LEVERAGE = /^(0|[1-9][0-9]{0,2})(\.[0-9]{1,2})?$/;

function whole(text: string, min: number, max: number): number | null {
  const t = text.trim();
  if (!WHOLE.test(t)) return null;
  const n = Number(t);
  return n >= min && n <= max ? n : null;
}

/** "0.5" into 50 basis points, exactly; null outside 0 to 100 percent or past two places. */
export function percentToBps(text: string): number | null {
  const t = text.trim();
  if (!PERCENT.test(t)) return null;
  const [w = "0", f = ""] = t.split(".");
  const bps = Number(w) * 100 + Number(f.padEnd(2, "0"));
  return bps <= 10_000 ? bps : null;
}

function trimExact(text: string): string {
  return text.includes(".") ? text.replace(/0+$/, "").replace(/\.$/, "") : text;
}

export interface Validation {
  errors: Record<FieldId, string>;
  body: PolicyBody | null;
}

/**
 * Checks every field and, when all hold, builds the body of the next version: the numbers the person
 * typed, everything else (allowed programs, the agent's actions) carried over from `previous`.
 */
export function validateDraft(d: Draft, previous: PolicyBody | null): Validation {
  const errors: Record<FieldId, string> = {};
  const base = previous ?? DEFAULT_POLICY;

  const spend = d.monthlySpendUsd.trim();
  if (spend !== previous?.monthlySpendUsd && !MONEY.test(spend)) errors.monthlySpendUsd = W.numberFromOnly(0);
  const runway = whole(d.minRunwayMonths, 0, 120);
  if (runway === null) errors.minRunwayMonths = W.numberFrom(0, 120);
  const single = whole(d.maxSingleAssetPct, 1, 100);
  if (single === null) errors.maxSingleAssetPct = W.numberFrom(1, 100);
  const discount = percentToBps(d.maxExecutionDiscountPct);
  if (discount === null) errors.maxExecutionDiscountBps = W.numberFrom(0, 100);
  const spread = percentToBps(d.maxProviderSpreadPct);
  if (spread === null) errors.maxProviderSpreadBps = W.numberFrom(0, 100);
  const impact = percentToBps(d.maxPoolImpactPct);
  if (impact === null) errors.maxPoolImpactBps = W.numberFrom(0, 100);
  const lev = d.maxLeverage.trim();
  if (lev !== previous?.maxLeverage && !LEVERAGE.test(lev)) errors.maxLeverage = W.numberFrom(0, 999.99);
  const perDay = whole(d.maxProposalsPerDay, 0, 100);
  if (perDay === null) errors.agentDailyProposals = W.numberFrom(0, 100);

  const bands = d.hedge.map((h) => {
    const min = whole(h.min, 0, 100);
    const max = whole(h.max, 0, 100);
    if (min === null) errors[`hedgeBand-${h.symbol}-min`] = W.numberFrom(0, 100);
    if (max === null) errors[`hedgeBand-${h.symbol}-max`] = W.numberFrom(0, 100);
    if (min !== null && max !== null && min > max) errors[`hedgeBand-${h.symbol}-min`] = W.minAboveMax;
    return { symbol: h.symbol, min: min ?? 0, max: max ?? 0 };
  });

  if (Object.keys(errors).length > 0) return { errors, body: null };
  const body: PolicyBody = {
    ...base,
    version: (previous?.version ?? 0) + 1,
    monthlySpendUsd: spend === previous?.monthlySpendUsd ? spend : trimExact(spend),
    minRunwayMonths: runway ?? 0,
    maxSingleAssetPct: single ?? 0,
    maxExecutionDiscountBps: discount ?? 0,
    maxProviderSpreadBps: spread ?? 0,
    maxPoolImpactBps: impact ?? 0,
    hedgeBandPct: bands,
    maxLeverage: lev === previous?.maxLeverage ? lev : trimExact(lev),
    agent: { ...base.agent, mayPropose: d.mayPropose, maxProposalsPerDay: perDay ?? 0 },
  };
  return { errors, body };
}

/** The body of a stored policy: the part its hash covers. */
export function bodyOf(p: Policy): PolicyBody {
  const { hash: _h, signedBy: _s, sig: _g, ...body } = p;
  return body;
}

// ---------- signing ----------

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** Bytes to base58 (Bitcoin alphabet), the form a signature takes in `Policy.sig`. */
export function base58Encode(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = "";
  while (n > 0n) {
    out = ALPHABET[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = `1${out}`;
  }
  return out;
}

/** The signed policy, ready to store: the body, its hash, who signed and the signature. */
export function signedPolicy(body: PolicyBody, hash: string, signedBy: Address, signature: Uint8Array): Policy {
  return { ...body, hash, signedBy, sig: base58Encode(signature) };
}

/** True when this key has a human vote in this squadron. */
export function isHumanMember(snapshot: SquadronSnapshot | undefined, key: string | null): boolean {
  return key !== null && (snapshot?.members.some((m) => m.key === key && m.kind === "human" && m.vote) ?? false);
}

/** The file a person takes away: the stored policy as written, indented. */
export function exportText(p: Policy): string {
  return `${JSON.stringify(p, null, 2)}\n`;
}

export function exportName(p: Policy): string {
  return `policy-v${p.version}-${p.hash.slice(0, 8)}.json`;
}

// ---------- prices used ----------


/** The deepest pool's reserve in USD; null when no pool is known. */
export function deepestPoolUsd(pools: readonly PoolLiquidity[]): Exact | null {
  let best: Exact | null = null;
  for (const p of pools) if (best === null || compareExact(p.reserveUsd, best) > 0) best = p.reserveUsd;
  return best;
}

/**
 * A holding at mark beside what selling it into the known pools would realise, and the gap in percent
 * of mark ("−18.4%"). Null with no pool: unknown is not shown as equal to mark.
 */
export function tailValue(mark: Exact, pools: readonly PoolLiquidity[], mint: string): { mark: Exact; liquidity: Exact; gap: string } | null {
  if (pools.length === 0 || compareExact(mark, "0") <= 0) return null;
  const liquidity = calculateLiquidityAdjustedUsd(mark, pools, mint);
  const gap = divide(multiply(subtract(liquidity, mark), "100"), mark, { places: 4, rounding: "halfEven" });
  return { mark, liquidity, gap: percent(gap, 1, "halfEven") };
}
