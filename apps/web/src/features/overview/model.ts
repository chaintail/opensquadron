/**
 * S05 Overview: turns the read projections into the words and figures the screen shows.
 *
 * Pure functions, no React, so `node --test` runs them. Money stays an exact decimal string; sums
 * and shares go through the exact helpers of @opensquadron/risk with the rounding named here.
 */
import type {
  AssetRef,
  Exact,
  Finding,
  PerpPosition,
  ProposalView,
  Reading,
  Settlement,
  SquadronOverview,
  SquadronSnapshot,
  UnixMs,
  ValuedBalance,
  VenueId,
} from "@opensquadron/contracts";
import { describe } from "@opensquadron/decode";
import { compare, divide, multiply, normalize, sum } from "@opensquadron/risk";
import { NBSP, PATTERNS, age, decimalParts, percent, shortKey, tokenAmount, usd } from "@opensquadron/ui-web";
import type { FormationInput, Pattern, StripState } from "@opensquadron/ui-web";
import { isEndpointBehindError, isNotFoundError } from "../../data/live/index.ts";

/** Display rounding for every figure on this screen. */
export const ROUND = "halfEven" as const;

/** Strips shown before "All proposals": 4 in the desktop column, 3 on phones. */
export const STRIPS_DESKTOP = 4;
export const STRIPS_PHONE = 3;

// ---- routes this screen links to ----

export const links = {
  overview: (m: string) => `/s/${m}`,
  proposals: (m: string) => `/s/${m}/proposals`,
  proposal: (m: string, index: string) => `/s/${m}/proposals/${index}`,
  positions: (m: string) => `/s/${m}/positions`,
  risk: (m: string) => `/s/${m}/risk`,
  health: (m: string) => `/s/${m}/health`,
};

// ---- who is looking ----

/** The key the screen reads for, and whether it can sign. */
export interface Viewer {
  key: string | null;
  canSign: boolean;
}

// ---- hero ----

export interface AllocationItem {
  key: string;
  /** "SOL". The amount stays on Assets: a legend cell may cut its name, never money. */
  label: string;
  valueUsd: Exact;
  /** "81.3%". */
  share: string;
  pattern: Pattern;
}

export interface DayChange {
  dir: -1 | 0 | 1;
  /** "−0.15%". */
  pct: string;
  /** "−$0.47 today". */
  usd: string;
}

export interface HeroModel {
  navUsd: Exact;
  day: DayChange | null;
  /** "SOL $130.00". */
  solPrice: string | null;
  priceReading: Reading<Exact> | null;
  allocation: AllocationItem[];
  /** Read by screen readers: "Allocation: SOL 81.3%, USDC 18.7%". */
  allocationLabel: string;
}

/** The asset's symbol, or its short mint when the read has none. */
export function symbolOf(asset: AssetRef): string {
  return asset.symbol ?? shortKey(asset.mint);
}

/** A base size as written, at least two places and at most six: "1.00", "0.0025". */
export function baseSize(value: Exact): string {
  const digits = (normalize(value).split(".")[1] ?? "").length;
  const p = decimalParts(value, Math.min(6, Math.max(2, digits)), ROUND);
  return `${p.whole}.${p.fraction}`;
}

/** Holdings of one vault, or of every vault when `vaultIndex` is null. */
export function holdingsOf(balances: readonly ValuedBalance[], vaultIndex: number | null): ValuedBalance[] {
  return vaultIndex === null ? [...balances] : balances.filter((b) => b.vaultIndex === vaultIndex);
}

/** One bar segment per asset, largest first. Holdings without a value are left out of the bar. */
export function allocation(balances: readonly ValuedBalance[]): AllocationItem[] {
  const byAsset = new Map<string, { symbol: string; usd: Exact[] }>();
  for (const b of balances) {
    if (b.valueUsd === undefined) continue;
    const key = b.asset.mint;
    const entry = byAsset.get(key) ?? { symbol: symbolOf(b.asset), usd: [] as Exact[] };
    entry.usd.push(b.valueUsd);
    byAsset.set(key, entry);
  }
  const rows = [...byAsset.entries()].map(([key, e]) => ({ key, symbol: e.symbol, valueUsd: sum(e.usd) }));
  rows.sort((a, b) => compare(b.valueUsd, a.valueUsd) || a.symbol.localeCompare(b.symbol));
  const total = sum(rows.map((r) => r.valueUsd));
  return rows.map((r, i) => ({
    key: r.key,
    label: r.symbol,
    valueUsd: r.valueUsd,
    share: compare(total, "0") > 0 ? percent(divide(multiply(r.valueUsd, "100"), total, { places: 1, rounding: ROUND }), 1, ROUND) : "0.0%",
    pattern: PATTERNS[i % PATTERNS.length] ?? "solid",
  }));
}

export function hero(overview: SquadronOverview, solPrice: Reading<Exact> | null, vaultIndex: number | null): HeroModel {
  const held = holdingsOf(overview.balances, vaultIndex);
  const navUsd = vaultIndex === null ? overview.navUsd : sum(held.map((b) => b.valueUsd ?? "0"));
  // The day change is a squadron figure; a single vault shows none.
  const day: DayChange | null =
    vaultIndex === null && overview.dayChangeUsd !== undefined && overview.dayChangePct !== undefined
      ? {
          dir: compare(overview.dayChangeUsd, "0"),
          pct: percent(overview.dayChangePct, 2, ROUND, "always"),
          usd: `${usd(overview.dayChangeUsd, ROUND, "always")} today`,
        }
      : null;
  const alloc = allocation(held);
  return {
    navUsd,
    day,
    solPrice: solPrice ? `SOL ${usd(solPrice.value, ROUND)}` : null,
    priceReading: solPrice,
    allocation: alloc,
    allocationLabel: `Allocation: ${alloc.map((a) => `${a.label} ${a.share}`).join(", ")}`,
  };
}

// ---- metrics ----

export interface Metric {
  value: string;
  /** The exact figure behind the value, compared on update to pick the change tint. */
  exact?: Exact;
  caption: string;
  /** The value is an action ("Set spend") that opens another screen. */
  href?: string;
}

export interface MetricsModel {
  reserves: Metric;
  runway: Metric;
  netSol: Metric;
  threshold: Metric;
}

/** "8.0": one place, rounded down so the runway is never overstated. */
function oneDecimal(value: Exact): string {
  const p = decimalParts(value, 1, "floor");
  return `${p.negative && !p.zero ? "−" : ""}${p.whole}.${p.fraction}`;
}

function joinAnd(words: string[]): string {
  if (words.length <= 1) return words[0] ?? "";
  return `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}

/**
 * The assets that make up the liquid reserves, by name: the smallest set of vault-held assets whose
 * values add up to the reserve figure, or every vault-held asset when none matches exactly.
 */
export function reserveAssets(balances: readonly ValuedBalance[], reservesUsd: Exact): string[] {
  const byAsset = new Map<string, Exact[]>();
  for (const b of balances) {
    if (b.holder !== "vault" || b.valueUsd === undefined) continue;
    const symbol = symbolOf(b.asset);
    byAsset.set(symbol, [...(byAsset.get(symbol) ?? []), b.valueUsd]);
  }
  const assets = [...byAsset.entries()].map(([symbol, values]) => ({ symbol, value: sum(values) }));
  assets.sort((a, b) => compare(b.value, a.value) || a.symbol.localeCompare(b.symbol));
  const n = Math.min(assets.length, 8);
  let best: string[] | null = null;
  for (let mask = 1; mask < 1 << n; mask++) {
    const pick = assets.filter((_, i) => mask & (1 << i));
    if (compare(sum(pick.map((a) => a.value)), reservesUsd) === 0 && (best === null || pick.length < best.length)) best = pick.map((a) => a.symbol);
  }
  return best ?? assets.map((a) => a.symbol);
}

export function metrics(overview: SquadronOverview, snapshot: SquadronSnapshot, solPrice: Reading<Exact> | null, multisig: string): MetricsModel {
  const assets = reserveAssets(overview.balances, overview.liquidReservesUsd);
  const reserves: Metric = {
    value: usd(overview.liquidReservesUsd, ROUND),
    exact: overview.liquidReservesUsd,
    caption: assets.length > 0 ? `${joinAnd(assets)} in vaults` : "In vaults",
  };

  const runway: Metric =
    overview.runwayMonths !== undefined && overview.monthlySpendUsd !== undefined
      ? { value: `${oneDecimal(overview.runwayMonths)}${NBSP}months`, exact: overview.runwayMonths, caption: `at ${usd(overview.monthlySpendUsd, ROUND)} a month` }
      : { value: "Set spend", caption: "Add a monthly spend in Risk", href: links.risk(multisig) };

  const line = overview.exposure.find((e) => e.asset === "SOL");
  const netUsd = line?.netUsd ?? "0";
  const shareValue = line?.navSharePct ?? "0";
  const sharePlaces = compare(shareValue.replace("-", ""), "10") < 0 ? 1 : 0;
  const netSol: Metric = {
    value:
      solPrice && compare(solPrice.value, "0") > 0
        ? tokenAmount(divide(netUsd, solPrice.value, { places: 4, rounding: ROUND }), "SOL", 9, ROUND)
        : usd(netUsd, ROUND),
    exact: netUsd,
    caption: `${percent(shareValue, sharePlaces, ROUND)} of NAV`,
  };

  const voters = snapshot.members.filter((m) => m.vote).length;
  const threshold: Metric = {
    value: `${snapshot.threshold} of ${voters}`,
    caption: snapshot.timeLockSec > 0 ? `${age(snapshot.timeLockSec * 1000)} wait after approval` : `${voters} signers`,
  };
  return { reserves, runway, netSol, threshold };
}

// ---- needs you ----

export type StripEnd =
  | { type: "formation"; formation: FormationInput }
  | { type: "countdown"; executableAt: UnixMs }
  | { type: "text"; text: string };

export interface CheckModel {
  tone: "pass" | "review" | "stop" | "none";
  text: string;
}

export interface StripModel {
  key: string;
  state: StripState;
  /** "#3", or the check id of a health flag. */
  index: string;
  kind: string;
  vault?: string;
  agent?: string;
  age?: string;
  title: string;
  amount?: string;
  checks: CheckModel[];
  end?: StripEnd;
  href: string;
  /** Accessible name of the row. */
  label: string;
}

export interface NeedsModel {
  /** "you": your key's list; "watch": no wallet, the open proposals. */
  mode: "you" | "watch";
  strips: StripModel[];
  /** Proposals among the strips, for "1 in proposals". */
  proposalCount: number;
}

/** Kinds of helper steps a proposal carries around its main action. */
const HELPERS = new Set(["compute.budget", "memo", "token.account.create", "account.create"]);

/** The action a proposal is about: the first that is not a helper step, else the first. */
export function mainAction(p: ProposalView): ProposalView["actions"][number] | undefined {
  return p.actions.find((a) => !HELPERS.has(a.kind)) ?? p.actions.find((a) => a.kind !== "compute.budget") ?? p.actions[0];
}

const KIND_WORD: Partial<Record<string, string>> = {
  transfer: "Send",
  swap: "Swap",
  "perp.open": "Hedge",
  "perp.collateral": "Hedge",
  "perp.account": "Hedge",
  "perp.close": "Close",
  config: "Settings change",
};

const VENUE_WORD: Record<VenueId, string> = { jupiter: "Jupiter Perps", phoenix: "Phoenix", percolator: "Percolator" };

export function venueName(v: VenueId): string {
  return VENUE_WORD[v];
}

export function kindWord(p: ProposalView): string {
  if (p.kind === "config") return "Settings change";
  const a = mainAction(p);
  return (a && KIND_WORD[a.kind]) ?? "Unknown";
}

function baseOf(market: string): string {
  return market.split("-")[0] ?? market;
}

export function amountOf(p: ProposalView): string | undefined {
  const a = mainAction(p);
  if (!a) return undefined;
  switch (a.kind) {
    case "transfer":
      return tokenAmount(a.amount, symbolOf(a.asset), a.asset.decimals, ROUND);
    case "swap":
      return tokenAmount(a.sellAmount, symbolOf(a.sell), a.sell.decimals, ROUND);
    case "perp.collateral":
      return tokenAmount(a.amount, symbolOf(a.asset), a.asset.decimals, ROUND);
    case "perp.open":
    case "perp.close": {
      if (a.sizeBase !== undefined) return `${baseSize(a.sizeBase)}${NBSP}${baseOf(a.market)}`;
      return a.sizeUsd !== undefined ? usd(a.sizeUsd, ROUND) : undefined;
    }
    default:
      return undefined;
  }
}

function titleOf(p: ProposalView): string {
  const a = mainAction(p);
  return a ? describe(a).title : `Proposal ${p.index}`;
}

/** Up to three chips: the simulation verdict, then the flags that have a fixed word. */
export function checksOf(p: ProposalView): CheckModel[] {
  const out: CheckModel[] = [];
  const a = mainAction(p);
  const keeper = a !== undefined && (a.kind === "perp.open" || a.kind === "perp.close") && a.settle === "keeper";
  if (p.simulation?.verdict === "confirmed") {
    if (keeper) out.push({ tone: "pass", text: "Request simulated" }, { tone: "none", text: "Fill by keeper" });
    else out.push({ tone: "pass", text: "Simulated as vault" });
  } else if (p.simulation?.verdict === "contradicted") out.push({ tone: "stop", text: "Contradicted" });
  else out.push({ tone: "review", text: "Not simulated" });
  for (const f of p.flags) {
    if (f.code === "UNKNOWN_PROGRAM") out.push({ tone: "stop", text: "Unknown program" });
    if (f.code === "NEW_RECIPIENT") out.push({ tone: "review", text: "New recipient" });
  }
  if (p.stale) out.push({ tone: "none", text: "Stale" });
  return out.slice(0, 3);
}

function isFlagged(p: ProposalView): boolean {
  return p.flags.some((f) => f.severity === "danger") || p.simulation?.verdict === "contradicted";
}

function formationOf(p: ProposalView, snapshot: SquadronSnapshot, yourTurn: boolean): FormationInput {
  return {
    voters: snapshot.members.filter((m) => m.vote).length,
    threshold: p.threshold,
    approved: p.approved.length,
    rejected: p.rejected.length,
    yourTurn,
  };
}

function proposalStrip(p: ProposalView, snapshot: SquadronSnapshot, now: UnixMs, state: StripState, yourTurn: boolean): StripModel {
  const creator = snapshot.members.find((m) => m.key === p.creator);
  const index = `#${p.index}`;
  const title = titleOf(p);
  const end: StripEnd =
    p.status === "approved" ? { type: "countdown", executableAt: p.executableAt ?? now } : { type: "formation", formation: formationOf(p, snapshot, yourTurn) };
  return {
    key: `p${p.index}`,
    state,
    index,
    kind: kindWord(p),
    vault: p.vaultIndex !== undefined ? `Vault ${p.vaultIndex}` : undefined,
    agent: creator?.kind === "agent" ? (creator.label ?? "Agent") : undefined,
    age: age(Math.max(0, now - p.statusAt)),
    title,
    amount: amountOf(p),
    checks: checksOf(p),
    end,
    href: links.proposal(p.multisig, p.index),
    label: `Proposal ${p.index}: ${title}`,
  };
}

function healthStrip(f: Finding, multisig: string): StripModel {
  return {
    key: `h${f.check}`,
    state: "flagged",
    index: f.check,
    kind: "Health",
    title: f.title,
    checks: [],
    href: links.health(multisig),
    label: `Health: ${f.title}`,
  };
}

function byIndexDesc(a: ProposalView, b: ProposalView): number {
  const x = BigInt(a.index);
  const y = BigInt(b.index);
  return x === y ? 0 : x > y ? -1 : 1;
}

/**
 * With a wallet: health flags at stop, then proposals your key can vote on and has not and approved
 * proposals past their time lock that your key can execute, newest first. Without one: the open
 * proposals.
 */
export function needs(proposals: readonly ProposalView[], health: readonly Finding[], snapshot: SquadronSnapshot, viewer: Viewer, now: UnixMs): NeedsModel {
  const me = viewer.canSign && viewer.key !== null ? snapshot.members.find((m) => m.key === viewer.key && (m.vote || m.execute)) : undefined;
  const open = proposals.filter((p) => p.status === "active" || p.status === "approved").sort(byIndexDesc);
  // A key that is not a member (or no wallet at all) cannot vote: it sees what waits for votes.
  if (!me || viewer.key === null) {
    const strips = open.map((p) =>
      proposalStrip(p, snapshot, now, isFlagged(p) ? "flagged" : p.status === "approved" && (p.executableAt ?? now) <= now ? "ready" : "waiting", false),
    );
    return { mode: "watch", strips, proposalCount: strips.length };
  }
  const mine: StripModel[] = [];
  for (const p of open) {
    if (p.stale) continue;
    const voted = p.approved.includes(viewer.key) || p.rejected.includes(viewer.key);
    if (p.status === "active" && me?.vote && !voted) {
      mine.push(proposalStrip(p, snapshot, now, isFlagged(p) ? "flagged" : "you", true));
    } else if (p.status === "approved" && me?.execute && (p.executableAt ?? now) <= now) {
      mine.push(proposalStrip(p, snapshot, now, "ready", false));
    }
  }
  const flags = health.filter((f) => f.code === "HEALTH" && f.verdict === "stop").map((f) => healthStrip(f, snapshot.multisig));
  // A health flag at stop is about the whole squadron: it goes first.
  return { mode: "you", strips: [...flags, ...mine], proposalCount: mine.length };
}

// ---- positions (desktop) ----

export interface PositionRow {
  key: string;
  /** "Jupiter Perps". */
  venue: string;
  /** "Short 1.00 SOL". */
  size: string;
  /** "$130.00". */
  notional: string;
  settlement?: Settlement;
}

export function positionRows(positions: readonly PerpPosition[]): PositionRow[] {
  return positions.map((p) => {
    return {
      key: p.account,
      venue: VENUE_WORD[p.venue],
      size: `${p.side === "short" ? "Short" : "Long"} ${baseSize(p.sizeBase)}${NBSP}${p.symbol}`,
      notional: usd(p.notionalUsd, ROUND),
      settlement: p.pending && p.pending.state !== "filled" ? p.pending : undefined,
    };
  });
}

// ---- vaults ----

export interface VaultRow {
  index: number;
  /** "Vault 0". */
  label: string;
  name?: string;
  valueUsd: Exact;
}

export function vaultRows(overview: SquadronOverview): VaultRow[] {
  return overview.snapshot.vaults.map((v) => ({
    index: v.index,
    label: `Vault ${v.index}`,
    name: v.name,
    valueUsd: sum(holdingsOf(overview.balances, v.index).map((b) => b.valueUsd ?? "0")),
  }));
}

// ---- freshness ----

/** How long a reading of each source stays fresh before its chip says "old". */
export function freshMs(source: Reading<unknown>["source"]): number {
  return source === "pyth" ? 60_000 : 120_000;
}

// ---- read state classification ----

export interface OverviewQuerySnapshot {
  hasData: boolean;
  isError: boolean;
  error: unknown;
  isPending?: boolean;
}

export interface OverviewReadState {
  overviewBehind: boolean;
  proposalsBehind: boolean;
  healthBehind: boolean;
  positionsBehind: boolean;
  overviewError: boolean;
  proposalsError: boolean;
  needsLoading: boolean;
  positionsLoading: boolean;
  autoRecheck: boolean;
}

/**
 * Separates lagging-endpoint failures (and not-yet-propagated freshly created squadrons) from hard
 * read failures so S05 stays in its checking skeleton or stale cached view and re-checks automatically.
 */
export function classifyOverviewReads(input: {
  overview: OverviewQuerySnapshot;
  proposals: OverviewQuerySnapshot;
  health: OverviewQuerySnapshot;
  positions: OverviewQuerySnapshot;
  pendingCreated: boolean;
}): OverviewReadState {
  const isWaiting = (q: OverviewQuerySnapshot, allowPendingNotFound: boolean): boolean =>
    q.isError && (isEndpointBehindError(q.error) || (allowPendingNotFound && input.pendingCreated && !q.hasData && isNotFoundError(q.error)));

  const overviewBehind = isWaiting(input.overview, true);
  const proposalsBehind = isWaiting(input.proposals, true);
  const healthBehind = isWaiting(input.health, true);
  const positionsBehind = isWaiting(input.positions, true);

  const overviewError = input.overview.isError && !overviewBehind;
  const proposalsError = input.proposals.isError && !proposalsBehind;
  const needsLoading = (!input.overview.hasData || !input.proposals.hasData) && !overviewError && !proposalsError;
  const positionsLoading = !input.positions.hasData && (Boolean(input.positions.isPending) || positionsBehind);
  const autoRecheck = overviewBehind || proposalsBehind || healthBehind || positionsBehind;

  return {
    overviewBehind,
    proposalsBehind,
    healthBehind,
    positionsBehind,
    overviewError,
    proposalsError,
    needsLoading,
    positionsLoading,
    autoRecheck,
  };
}
