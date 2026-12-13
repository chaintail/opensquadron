/**
 * What the intelligence panel (S10) and S18 show, as plain data: one `CheckView` per `Finding`,
 * the verdict row, the rows the panel keeps and the numbers in the words. Pure; tested under
 * `node --test`. Percentages and amounts stay exact decimal strings; nothing here uses a float.
 */
import type { DecodedAction, Finding, FindingVerdict, Reading, Source, UnixMs } from "@opensquadron/contracts";
import { compareExact, percent, shortKey, tokenAmount, usd, age } from "@opensquadron/ui-web";
import { assetName, millis } from "../../data/market/prices.ts";
import { TITLES, W } from "./words.ts";

export type Section = "market" | "proposal" | "data";
export const SECTIONS: readonly Section[] = ["market", "proposal", "data"];

/** A reading older than this reads as old. Also the limit handed to the market checks. */
export const FRESH_MS = 60_000;

/** Price tolerance presets in basis points, and the default (INT-02's `TOLERANCE_PRESETS_BPS`). */
export const TOLERANCES = [25, 50, 100, 200] as const;
export const DEFAULT_TOLERANCE = 50;

export const PROVIDER: Record<Source, string> = {
  cmc: "CMC",
  coingecko: "Coingecko",
  pyth: "Pyth",
  jupiter: "Jupiter",
  chain: "Chain",
  percolator: "Percolator",
  phoenix: "Phoenix",
};

export interface InputRow {
  label: string;
  value: string;
  /** The reading this value came from. */
  reading?: Reading<string>;
  /** A fixed word in place of a source, "decoded" for what the proposal itself says. */
  tag?: string;
}

export interface CheckView {
  /** Unique within a list; equals `check` for the first finding of that check. */
  key: string;
  check: string;
  section: Section;
  title: string;
  verdict: FindingVerdict;
  words: string;
  /** The one number that decided it, as shown on the trailing edge ("−1.9%"). */
  figure: string | undefined;
  rule: string | undefined;
  inputs: InputRow[];
  sources: Reading<string>[];
  market: boolean;
}

export interface Context {
  actions: readonly DecodedAction[];
  now: UnixMs;
}

// ---- exact decimal text ----

const DECIMAL = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?$/;
export const isDecimal = (x: string | undefined): x is string => x !== undefined && DECIMAL.test(x);

export function negate(x: string): string {
  if (x.startsWith("-")) return x.slice(1);
  return compareExact(x, "0") === 0 ? "0" : `-${x}`;
}
const abs = (x: string): string => (x.startsWith("-") ? x.slice(1) : x);

/** "1.9%", "0.04%", "2%": two places at most, rounded away from zero so a gap is never understated. */
export function pct(x: string): string {
  return percent(x, 2, "awayFromZero").replace(/(\.[0-9]*?)0+%$/, "$1%").replace(/\.%$/, "%");
}

/** "−1.9%" or "+0.5%". */
export function signedPct(x: string): string {
  return percent(x, 2, "awayFromZero", "always").replace(/(\.[0-9]*?)0+%$/, "$1%").replace(/\.%$/, "%");
}

/** Whole basis points as percent text with two places: 50 gives "0.50%". */
export function bpsText(bps: number): string {
  const whole = Math.trunc(bps / 100);
  const frac = String(bps % 100).padStart(2, "0");
  return `${whole}.${frac}%`;
}

function bpsExact(bps: string): string | undefined {
  if (!/^[0-9]+$/.test(bps)) return undefined;
  const n = BigInt(bps);
  const frac = (n % 100n).toString().padStart(2, "0");
  return `${n / 100n}.${frac}`;
}

function first(inputs: Record<string, string>, ...keys: string[]): string | undefined {
  for (const k of keys) {
    const v = inputs[k];
    if (v !== undefined && v !== "") return v;
  }
  return undefined;
}

function list(text: string | undefined): string[] {
  if (!text) return [];
  try {
    const v: unknown = JSON.parse(text);
    return Array.isArray(v) ? v.map((x) => (typeof x === "string" ? x : JSON.stringify(x))) : [];
  } catch {
    return [];
  }
}

function price(value: string): string {
  if (!isDecimal(value)) return value;
  const frac = (value.split(".")[1] ?? "").replace(/0+$/, "");
  if (frac.length <= 2) return usd(value, "towardZero");
  const whole = value.split(".")[0] ?? "0";
  return `$${whole}.${frac}`;
}

/** The tolerance a set of findings was judged against, as text ("0.50%"), when they say. */
export function appliedTolerance(findings: readonly Finding[]): string | undefined {
  for (const f of findings) {
    const bps = f.inputs.toleranceBps;
    if (bps !== undefined && /^[0-9]+$/.test(bps)) return bpsText(Number(bps));
    const p = f.inputs.tolerancePct;
    if (isDecimal(p)) return percent(p, 2, "halfEven");
  }
  return undefined;
}

// ---- per check ----

interface Part {
  words: string;
  figure?: string;
  rule?: string;
  inputs: InputRow[];
}

const UNAVAILABLE: Record<string, string> = {
  missing: "No price",
  invalid: "Price not readable",
  zero: "Price is 0",
  stale: "Price is old",
  noPool: "No pool known",
};

const providers = (sources: readonly Reading<string>[]): string[] => [...new Set(sources.map((s) => PROVIDER[s.source]))];
const sinceOf = (r: Pick<Reading<unknown>, "observedAt" | "sourceAt">, now: UnixMs): number => Math.max(0, now - millis(r));

function actionAt(f: Finding, ctx: Context): DecodedAction | undefined {
  const n = Number(f.inputs.action ?? "");
  return Number.isInteger(n) ? ctx.actions[n] : undefined;
}

/** Source counts belong to this exact action. Never guess from the number or order of providers. */
function priceRows(f: Finding, ctx: Context): InputRow[] {
  const action = actionAt(f, ctx);
  const all = f.sources.filter((s) => isDecimal(s.value));
  const split = Number(f.inputs.sellCount);
  const partitioned = Number.isSafeInteger(split) && split >= 0 && split + Number(f.inputs.buyCount) === all.length;
  return all.map((s, index) => {
    const sym = partitioned && action?.kind === "swap" ? assetName(index < split ? action.sell : action.buy) : undefined;
    return { label: `${PROVIDER[s.source]}${sym ? ` ${sym}` : ""} price`, value: price(s.value), reading: s };
  });
}

function unavailable(f: Finding): Part | undefined {
  const reason = f.inputs.reason;
  if (reason === undefined) return undefined;
  return { words: UNAVAILABLE[reason] ?? f.title, inputs: [{ label: W.reason, value: UNAVAILABLE[reason] ?? reason }] };
}

function swapPart(f: Finding, ctx: Context): Part {
  const u = unavailable(f);
  if (u) return { ...u, inputs: [...priceRows(f, ctx), ...u.inputs] };
  const g = first(f.inputs, "underReferencePct", "shortfallPct");
  const tol = appliedTolerance([f]);
  const a = actionAt(f, ctx);
  const buy = a?.kind === "swap" ? a.buy : undefined;
  const amount = (v: string | undefined): string =>
    v === undefined ? "" : buy && isDecimal(v) ? tokenAmount(v, assetName(buy), buy.decimals, "towardZero") : v;
  const inputs: InputRow[] = [...priceRows(f, ctx)];
  const min = first(f.inputs, "minBuyAmount");
  if (min !== undefined) inputs.push({ label: "Minimum received", value: amount(min), tag: W.decoded });
  const ref = first(f.inputs, "referenceMinBuyAmount", "referenceAmount");
  if (ref !== undefined) inputs.push({ label: "Reference minimum", value: amount(ref) });
  if (!isDecimal(g)) return { words: f.title, inputs };
  const under = compareExact(g, "0") > 0;
  const words = compareExact(g, "0") === 0 ? "At market" : under ? `${pct(g)} ${W.under}` : `${pct(abs(g))} ${W.above}`;
  inputs.push({ label: W.gap, value: compareExact(g, "0") === 0 ? "0%" : under ? `${pct(g)} under` : `${pct(abs(g))} above` });
  if (tol) inputs.push({ label: "Tolerance", value: tol });
  return { words, figure: signedPct(negate(g)), ...(tol ? { rule: W.appliedStop(tol) } : {}), inputs };
}

function perpPart(f: Finding, ctx: Context): Part {
  const u = unavailable(f);
  if (u) return { ...u, inputs: [...priceRows(f, ctx), ...u.inputs] };
  const g = f.inputs.adversePct;
  const tol = appliedTolerance([f]);
  const inputs: InputRow[] = [...priceRows(f, ctx)];
  if (f.inputs.limitPrice !== undefined) inputs.push({ label: "Limit price", value: price(f.inputs.limitPrice), tag: W.decoded });
  if (!isDecimal(g)) return { words: f.title, inputs };
  const past = compareExact(g, "0") > 0;
  inputs.push({ label: W.gap, value: `${pct(abs(g))} ${past ? "past" : "inside"}` });
  if (tol) inputs.push({ label: "Tolerance", value: tol });
  return { words: `${pct(abs(g))} ${W.fromMarket}`, figure: signedPct(negate(g)), ...(tol ? { rule: W.appliedStop(tol) } : {}), inputs };
}

function poolPart(f: Finding, ctx: Context): Part {
  const inputs: InputRow[] = [];
  const prices = priceRows(f, ctx);
  const action = f.inputs.action === undefined ? undefined : actionAt(f, ctx);
  if (action?.kind === "swap") {
    const { sell, sellAmount } = action;
    inputs.push({ label: "Sell amount", value: tokenAmount(sellAmount, assetName(sell), sell.decimals, "towardZero"), tag: W.decoded });
  }
  const u = unavailable(f);
  if (u) return { ...u, inputs: [...inputs, ...prices, ...u.inputs] };

  const share = f.inputs.tradeSharePct;
  const limit = bpsExact(f.inputs.maxPoolImpactBps ?? "");
  const { dex, pool, tradeUsd, reserveUsd } = f.inputs;
  if (tradeUsd) inputs.push({ label: "Trade at reference price", value: usd(tradeUsd, "towardZero") });
  if (reserveUsd) {
    // The market check supplies the selected identity separately from its evidence.
    const identity = dex && pool ? `${dex} pool ${pool}` : undefined;
    const matches = identity ? f.sources.filter(s => s.value === identity) : [];
    const [match] = matches;
    const reading = matches.length === 1 && match && !match.stale ? match : undefined;
    inputs.push({ label: "Reference pool reserve", value: usd(reserveUsd, "towardZero"), ...(reading ? { reading } : {}) });
    if (identity) inputs.push({ label: "Reference pool", value: identity });
    if (!reading) inputs.push({ label: "Pool evidence", value: matches.length > 1 ? "Ambiguous source" : "Source unavailable" });
  }
  inputs.push(...prices);
  if (!isDecimal(share)) return { words: f.title, inputs };
  inputs.push({ label: "Share", value: pct(share) });
  if (limit) inputs.push({ label: W.limit, value: pct(limit) });
  return { words: W.sharePool(pct(share)), figure: pct(share), ...(limit ? { rule: W.appliedReview(pct(limit)) } : {}), inputs };
}

function spreadPart(f: Finding, ctx: Context): Part {
  const widest = bpsExact(f.inputs.widestBps ?? "");
  const limit = bpsExact(f.inputs.maxProviderSpreadBps ?? "");
  const names = providers(f.sources);
  const inputs: InputRow[] = priceRows(f, ctx);
  if (f.inputs.reason || f.inputs.uncompared || names.length < 2 || widest === undefined) {
    return { words: names.length === 1 ? "One source only" : "Could not compare all prices", inputs };
  }
  inputs.push({ label: "Widest gap", value: pct(widest) });
  if (limit) inputs.push({ label: W.limit, value: pct(limit) });
  return { words: `Widest price gap ${pct(widest)}`, figure: pct(widest), ...(limit ? { rule: `Review above ${pct(limit)}` } : {}), inputs };
}

function humanize(key: string): string {
  const spaced = key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function plainValue(v: string): string {
  if (v.startsWith("[") || v.startsWith("{")) {
    try {
      const x: unknown = JSON.parse(v);
      if (Array.isArray(x)) return x.length === 0 ? "None" : x.length === 1 ? shortText(typeof x[0] === "string" ? x[0] : "1 item") : `${x.length} items`;
      return "Details on chain";
    } catch {
      return v;
    }
  }
  return shortText(v);
}
const shortText = (v: string): string => (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(v) ? shortKey(v) : v);

const IGNORE = new Set(["action", "now", "maxAgeMs", "agesMs", "staleReadings", "independentHosts", "complete", "acknowledgeable", "history", "requiredScope", "scope", "creatorKind", "configuration", "error"]);
const yesNo = (v: string): string => (v === "true" ? "Yes" : v === "false" ? "No" : v);
const LABELS: Record<string, [string, (v: string) => string]> = {
  recipients: ["Recipients", plainValue],
  recipient: ["Recipient", plainValue],
  priorPayments: ["Prior payments", (v) => v],
  lookbackDays: ["Look back", (v) => `${v} days`],
  priorProposals: ["Proposals read", (v) => v],
  programs: ["Programs", plainValue],
  programId: ["Program", plainValue],
  proposal: ["Proposal", (v) => `#${v}`],
  changes: ["Changes", plainValue],
  sharePct: ["Share", (v) => (isDecimal(v) ? pct(v) : v)],
  thresholdPct: ["Limit", (v) => (isDecimal(v) ? pct(v) : v)],
  matchingProposals: ["Same as", plainValue],
  repeatedTransfers: ["Repeats", plainValue],
  verdict: ["Result", humanizeWord],
  creator: ["Proposed by", plainValue],
  endpoints: ["Endpoints", plainValue],
  accounts: ["Accounts", plainValue],
  match: ["Match", yesNo],
  ageSec: ["Age", (v) => `${v} s`],
  limitSec: ["Limit", (v) => `${v} s`],
};

function humanizeWord(v: string): string {
  const w = humanize(v);
  return w;
}

function genericInputs(f: Finding, ctx: Context): InputRow[] {
  const rows: InputRow[] = [];
  for (const [k, v] of Object.entries(f.inputs)) {
    if (v === "" || IGNORE.has(k)) continue;
    const known = LABELS[k];
    rows.push({ label: known ? known[0] : humanize(k), value: known ? known[1](v) : plainValue(v) });
  }
  const seen = new Set<string>();
  for (const s of f.sources) {
    if (seen.has(s.source)) continue;
    seen.add(s.source);
    const value = s.slot !== undefined ? `slot ${s.slot}` : s.value.length <= 24 ? s.value : "Read";
    rows.push({ label: `${PROVIDER[s.source]} read`, value, reading: s });
  }
  void ctx;
  return rows;
}

function plainPart(f: Finding, words: string, figure: string | undefined, ctx: Context): Part {
  return { words, ...(figure === undefined ? {} : { figure }), inputs: genericInputs(f, ctx) };
}

function partOf(f: Finding, ctx: Context): Part {
  const v = f.verdict;
  switch (f.check) {
    case "market.swapMinimum":
    case "market.minReceived":
      return swapPart(f, ctx);
    case "market.perpLimit":
      return perpPart(f, ctx);
    case "market.poolDepth":
      return poolPart(f, ctx);
    case "market.providerSpread":
      return spreadPart(f, ctx);
    case "recipient.novelty": {
      const words = f.inputs.reason ? "History old" : v === "pass" ? (f.inputs.recipients === undefined && f.inputs.recipient === undefined ? "No payment" : "Paid before") : "New recipient";
      return plainPart(f, words, undefined, ctx);
    }
    case "program.unknown": {
      const n = list(f.inputs.programs).length || (f.inputs.programId ? 1 : 0);
      return plainPart(f, v === "pass" ? "All known" : "Unknown program", v === "pass" ? undefined : String(n), ctx);
    }
    case "authority.change":
      return plainPart(f, v === "pass" ? "No change" : v === "review" ? "Settings change" : "Authority change", undefined, ctx);
    case "treasury.share": {
      const s = f.inputs.sharePct;
      return plainPart(f, isDecimal(s) ? W.shareNav(pct(s)) : "Share not known", isDecimal(s) ? pct(s) : undefined, ctx);
    }
    case "payment.duplicate": {
      const same = list(f.inputs.matchingProposals)[0];
      const words = v === "pass" ? "No repeat" : same !== undefined ? `Same as #${same}` : list(f.inputs.repeatedTransfers).length ? "Repeated here" : "History old";
      return plainPart(f, words, undefined, ctx);
    }
    case "data.stale": {
      if (v === "pass") {
        const limitMs = Number(f.inputs.maxAgeMs ?? FRESH_MS);
        const limit = Number.isFinite(limitMs) && limitMs > 0 ? limitMs : FRESH_MS;
        return plainPart(f, `All under ${age(limit)}`, undefined, ctx);
      }
      const oldest = [...f.sources].sort((a, b) => sinceOf(b, ctx.now) - sinceOf(a, ctx.now))[0];
      if (!oldest) return plainPart(f, "No data", undefined, ctx);
      const t = age(sinceOf(oldest, ctx.now));
      return plainPart(f, `${PROVIDER[oldest.source]} ${t} old`, t, ctx);
    }
    case "simulation.verdict":
      return plainPart(f, v === "pass" ? (f.inputs.requiredScope === "execute" ? "Execute check passed" : "Simulated as vault") : v === "review" ? "Not simulated" : "Contradicted", undefined, ctx);
    case "agent.configProposal":
      return plainPart(f, v === "pass" ? "No" : v === "review" ? "Proposer role unknown" : "Agent wants a settings change", undefined, ctx);
    case "endpoint.mismatch":
      return plainPart(f, v === "pass" ? "Match" : "Disagree", undefined, ctx);
    default:
      return plainPart(f, f.title, undefined, ctx);
  }
}

export function sectionOf(check: string): Section {
  if (check.startsWith("market.")) return "market";
  if (check === "data.stale" || check === "endpoint.mismatch") return "data";
  return "proposal";
}

const CANON = Object.keys(TITLES);
const rank = (check: string): number => {
  const i = CANON.indexOf(check);
  return i < 0 ? CANON.length : i;
};

/** One view per finding: market first, then proposal, then data, each in the spec's order. */
export function viewsOf(findings: readonly Finding[], ctx: Context): CheckView[] {
  const seen = new Map<string, number>();
  const out = findings.map((f, order) => {
    const n = seen.get(f.check) ?? 0;
    seen.set(f.check, n + 1);
    const part = partOf(f, ctx);
    const view: CheckView = {
      key: n === 0 ? f.check : `${f.check}-${n}`,
      check: f.check,
      section: sectionOf(f.check),
      title: f.check === "agent.configProposal" && f.verdict === "review" ? "Settings change" : TITLES[f.check] ?? f.title,
      verdict: f.verdict,
      words: part.words,
      figure: part.figure,
      rule: part.rule,
      inputs: part.inputs,
      sources: f.sources,
      market: f.check.startsWith("market."),
    };
    return { view, order };
  });
  return out
    .sort((a, b) => SECTIONS.indexOf(a.view.section) - SECTIONS.indexOf(b.view.section) || (a.view.market ? a.order - b.order : rank(a.view.check) - rank(b.view.check) || a.order - b.order))
    .map((x) => x.view);
}

// ---- the verdict row and the panel's rows ----

const WORST: Record<FindingVerdict, number> = { pass: 0, review: 1, stop: 2 };

export function worst(views: readonly Pick<CheckView, "verdict">[]): FindingVerdict {
  return views.reduce<FindingVerdict>((w, v) => (WORST[v.verdict] > WORST[w] ? v.verdict : w), "pass");
}

export interface Summary {
  verdict: FindingVerdict;
  /** "1.9% under market", or "11 of 12 passed" when no price check decided. */
  headline: string;
  total: number;
  passed: number;
}

export function summarize(views: readonly CheckView[]): Summary {
  const verdict = worst(views);
  const passed = views.filter((v) => v.verdict === "pass").length;
  const decider = verdict === "pass" ? views.find((v) => v.market && v.figure !== undefined) : views.find((v) => v.verdict === verdict && (v.market || !views.some((o) => o.market && o.verdict === verdict)));
  const headline = decider ? decider.words : W.passed(passed, views.length);
  return { verdict, headline, total: views.length, passed };
}

/** Market rows, then every Review or Stop row, at most `max`; Stop rows keep their place before Review ones. */
export function panelRows(views: readonly CheckView[], max = 5): CheckView[] {
  const market = views.filter((v) => v.market);
  const rest = views.filter((v) => !v.market && v.verdict !== "pass").sort((a, b) => WORST[b.verdict] - WORST[a.verdict]);
  return [...market, ...rest].sort((a, b) => Number(b.verdict === "stop") - Number(a.verdict === "stop")).slice(0, max);
}

/** Readings behind the price checks, one per provider, for the chips beside the panel title. */
export function priceSources(views: readonly CheckView[]): Reading<string>[] {
  const out = new Map<string, Reading<string>>();
  for (const v of views) {
    if (!v.market) continue;
    for (const s of v.sources) {
      const prior = out.get(s.source);
      if (isDecimal(s.value) && (!prior || (s.stale && !prior.stale) || millis(s) < millis(prior))) out.set(s.source, s);
    }
  }
  return [...out.values()].slice(0, 2);
}

/** Distinct provider readings of one check, at most three, for its chips. */
export function chipSources(v: Pick<CheckView, "check" | "inputs" | "sources">): Reading<string>[] {
  const sources = v.check === "market.poolDepth" ? v.inputs.flatMap(row => row.reading ? [row.reading] : []) : v.sources;
  const out = new Map<string, Reading<string>>();
  for (const s of sources) if (!out.has(s.source)) out.set(s.source, s);
  return [...out.values()].slice(0, 3);
}

export const usesCoingecko = (views: readonly Pick<CheckView, "sources">[]): boolean => views.some((v) => v.sources.some((s) => s.source === "coingecko"));

export function checksHref(multisig: string, index: string): string {
  return `/s/${multisig}/proposals/${index}/checks`;
}
export function proposalHref(multisig: string, index: string): string {
  return `/s/${multisig}/proposals/${index}`;
}
