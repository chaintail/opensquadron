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
} from "@opensquadron/contracts";
import { isConfigRecord } from "@opensquadron/decode";
import { compare, divide, multiply, normalize, sum } from "@opensquadron/risk";
import { NBSP, PATTERNS, age, decimalParts, percent, tokenAmount, usd } from "@opensquadron/ui-web";
import type { FormationInput, Pattern, StripState } from "@opensquadron/ui-web";
import { isEndpointBehindError, isNotFoundError } from "../../data/live/index.ts";
import { LIQUID_STABLE_MINTS, verifiedSymbol, WRAPPED_SOL_MINT } from "../../data/live/tokens.ts";
import { assetName, balanceReadings, millis, outdated, priceAge, priceKey, quote } from "../../data/market/prices.ts";
import type { PriceCheck, Quote } from "../../data/market/prices.ts";
import { heldAssets } from "../market/model.ts";
import {
  actionHeading, byIndexDesc, chainLocked, executionBlock, hasUnknownInstruction, hasVoted, isOpen, kindWord, leadAction,
  needsYou, stripAge, stripAmount, stripState, unlocked, unverifiedMints, warningFlag,
} from "../proposals/model.ts";
import { paymentReview } from "../proposals/payments.ts";
import { unlockTime } from "../proposals/timing.ts";
import { FLAG_TITLES, VENUE_WORDS } from "../proposals/words.ts";
import { oneDecimal, runwayMonths } from "../risk/model.ts";

export { kindWord, stripAmount as amountOf };

/** Display rounding for every figure on this screen. */
export const ROUND = "halfEven" as const;

/** Strips shown before "All proposals": 4 in the desktop column, 3 on phones. */
export const STRIPS_DESKTOP = 4;
export const STRIPS_PHONE = 3;

// ---- routes this screen links to ----

export const links = {
  overview: (m: string) => `/s/${m}`,
  findVault: (m: string) => `/s/${m}/assets?findVault=1`,
  assets: (m: string, vault: number | null) => `/s/${m}/assets?vault=${vault ?? "all"}`,
  transfer: (m: string, vault: number | null) => `/s/${m}/send${vault === null ? "" : `?vault=${vault}`}`,
  swap: (m: string, vault: number | null) => `/s/${m}/swap${vault === null ? "" : `?vault=${vault}`}`,
  members: (m: string) => `/s/${m}/members`,
  proposals: (m: string) => `/s/${m}/proposals?tab=active`,
  history: (m: string) => `/s/${m}/proposals?tab=history`,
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
  readings: Reading<unknown>[];
  missingSource: boolean;
  unpriced: number;
  empty: boolean;
  priced: boolean;
  venueUsd: Exact;
  allocation: AllocationItem[];
  /** Read by screen readers: "Allocation: SOL 81.3%, USDC 18.7%". */
  allocationLabel: string;
}

/** A ticker alone cannot identify an unlisted mint. */
export function symbolOf(asset: AssetRef): string {
  return assetName(asset);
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

/** Do not draw positive shares for negative venue equity. Bound the legend for many mints. */
export function allocation(balances: readonly ValuedBalance[]): AllocationItem[] {
  const byAsset = new Map<string, { symbol: string; usd: Exact[] }>();
  for (const b of balances) {
    if (b.valueUsd === undefined || compare(b.valueUsd, "0") === 0) continue;
    if (compare(b.valueUsd, "0") < 0) return [];
    const key = b.asset.mint;
    const entry = byAsset.get(key) ?? { symbol: symbolOf(b.asset), usd: [] as Exact[] };
    entry.usd.push(b.valueUsd);
    byAsset.set(key, entry);
  }
  const rows = [...byAsset.entries()].map(([key, e]) => ({ key, symbol: e.symbol, valueUsd: sum(e.usd) }));
  rows.sort((a, b) => compare(b.valueUsd, a.valueUsd) || a.symbol.localeCompare(b.symbol));
  if (rows.length > 4) {
    const rest = rows.splice(3);
    rows.push({ key: "other", symbol: "Other", valueUsd: sum(rest.map((r) => r.valueUsd)) });
  }
  const total = sum(rows.map((r) => r.valueUsd));
  return rows.map((r, i) => ({
    key: r.key,
    label: r.symbol,
    valueUsd: r.valueUsd,
    share: compare(total, "0") > 0 ? percent(divide(multiply(r.valueUsd, "100"), total, { places: 1, rounding: ROUND }), 1, ROUND) : "0.0%",
    pattern: PATTERNS[i % PATTERNS.length] ?? "solid",
  }));
}

/** One chip per provider. Keep bad clocks visible, then the oldest contributing price. */
export function sources(balances: readonly ValuedBalance[], now?: number): Reading<unknown>[] {
  const prices = new Map<string, Reading<Exact>>();
  for (const { price, valueUsd } of balances) {
    if (!price || valueUsd === undefined || compare(valueUsd, "0") === 0) continue;
    const prev = prices.get(price.source);
    const oldest = prev && millis(prev) <= millis(price) ? prev : price;
    let selected = oldest;
    if (now !== undefined) {
      if (prev && priceAge(prev, now).invalid) selected = prev;
      else if (priceAge(price, now).invalid) selected = price;
    }
    prices.set(price.source, price.stale || prev?.stale ? { ...selected, stale: true } : selected);
  }
  return [...prices.values()];
}

function isHolding(b: ValuedBalance): boolean {
  return BigInt(b.amount) !== 0n || (b.valueUsd !== undefined && compare(b.valueUsd, "0") !== 0);
}

/** A single request for this treasury. The warning follows the vault currently being valued. */
export function comparisonInputs(balances: readonly ValuedBalance[], vaultIndex: number | null) {
  const valued = balances.filter(b => b.valueUsd !== undefined && b.price && priceKey(b.asset.mint) && isHolding(b));
  const visible = holdingsOf(valued, vaultIndex);
  const assets = heldAssets(visible);
  const observed = balanceReadings(valued);
  const local = vaultIndex === null ? observed : balanceReadings(visible);
  const mints = Object.keys(observed);
  const prices: Record<string, Quote | undefined> = Object.fromEntries(mints.map(m => [m, (local[m] ?? observed[m])?.[0]]));
  // A WSOL price is only a substitute for estimating SOL exposure when the verified wrapped mint
  // is the balance underlying that exposure. Never join SOL and WSOL quotes in a comparison.
  const sol = ["SOL", WRAPPED_SOL_MINT].map(m => valued.find(b => b.asset.mint === m && b.asset.decimals === 9)).find(Boolean);
  return { assets, mints, observed, prices, sol };
}

export function exposurePrice(balance: ValuedBalance | undefined, check: PriceCheck | undefined, now: number) {
  const price = quote(balance?.price);
  return price && !outdated(price, now) && check && !check.invalid && !check.referenceIsFallback &&
    (check.status === "single" || check.status === "compared") ? price : null;
}

export function hero(overview: SquadronOverview, vaultIndex: number | null, now?: number): HeroModel {
  const held = holdingsOf(overview.balances, vaultIndex);
  const navUsd = vaultIndex === null ? overview.navUsd : sum(held.map((b) => b.valueUsd ?? "0"));
  const nonzero = held.filter(isHolding);
  const priced = nonzero.some((b) => b.valueUsd !== undefined);
  const unpriced = new Set(nonzero.filter((b) => b.valueUsd === undefined).map((b) => b.asset.mint)).size;
  // The day change is a squadron figure; a single vault shows none.
  const day: DayChange | null =
    vaultIndex === null && priced && !unpriced && overview.dayChangeUsd !== undefined && overview.dayChangePct !== undefined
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
    readings: sources(held, now),
    missingSource: nonzero.some((b) => b.valueUsd !== undefined && !b.price),
    priced,
    unpriced,
    empty: nonzero.length === 0 && compare(navUsd, "0") === 0,
    venueUsd: sum(held.filter((b) => b.holder !== "vault").map((b) => b.valueUsd ?? "0")),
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

/** Only name verified stablecoin holdings when they match the reserve projection. */
export function reserveAssets(balances: readonly ValuedBalance[], reservesUsd: Exact): string[] {
  const stable = balances.filter((b) =>
    b.holder === "vault" && b.valueUsd !== undefined && compare(b.valueUsd, "0") > 0 &&
    LIQUID_STABLE_MINTS.includes(b.asset.mint) && verifiedSymbol(b.asset.mint, b.asset.decimals) !== undefined,
  );
  if (compare(sum(stable.map((b) => b.valueUsd!)), reservesUsd) !== 0) return [];
  return [...new Set(stable.map((b) => symbolOf(b.asset)))];
}

export function metrics(overview: SquadronOverview, snapshot: SquadronSnapshot, solPrice: Reading<Exact> | null, multisig: string, spend = overview.monthlySpendUsd): MetricsModel {
  const assets = reserveAssets(overview.balances, overview.liquidReservesUsd);
  const reserves: Metric = {
    value: usd(overview.liquidReservesUsd, ROUND),
    exact: overview.liquidReservesUsd,
    caption: assets.length > 0 ? `${assets.join(" and ")} in vaults` : "",
  };

  // Risk stores a monthly spend locally, independently of the remote projection.
  const months = spend === overview.monthlySpendUsd && overview.runwayMonths !== undefined
    ? overview.runwayMonths : runwayMonths(overview.liquidReservesUsd, spend);
  const runway: Metric =
    months !== undefined && spend !== undefined && compare(spend, "0") > 0
      ? { value: `${oneDecimal(months)}${NBSP}months`, exact: months, caption: `at ${usd(spend, ROUND)} a month` }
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
    caption: snapshot.timeLockSec > 0 ? `${age(snapshot.timeLockSec * 1000)} wait after approval` : "No time lock",
  };
  return { reserves, runway, netSol, threshold };
}

// ---- needs you ----

export type StripEnd =
  | { type: "formation"; formation: FormationInput }
  | { type: "countdown"; executableAt: UnixMs }
  | { type: "text"; text: string; tone: CheckModel["tone"] };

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
  action?: string;
}

export interface NeedsModel {
  /** "you": your key's list; "watch": no wallet, the open proposals. */
  mode: "you" | "watch";
  strips: StripModel[];
  proposalCount: number;
  /** Matches the inbox badge. Health and blocked reviews are separate. */
  actionableCount: number;
  openCount: number;
  isMember: boolean;
}

/** The row has three chip slots. Give endpoint disagreement and other stops priority. */
export function checksOf(p: ProposalView): CheckModel[] {
  const out: CheckModel[] = [];
  if (!p.read.match) out.push({ tone: "stop", text: "Endpoints disagree" });
  const flag = warningFlag(p);
  if (flag && (flag.code !== "ENDPOINT_MISMATCH" || p.read.match)) {
    out.push({ tone: flag.severity === "danger" ? "stop" : "review", text: FLAG_TITLES[flag.code] });
  }
  if (hasUnknownInstruction(p) && flag?.code !== "UNKNOWN_PROGRAM") out.push({ tone: "stop", text: "Unknown program" });
  if (paymentReview(p.actions)?.repeated) out.push({ tone: "review", text: "Repeated destination" });
  if (p.stale && p.status === "approved" && p.kind === "vault") out.push({ tone: "review", text: "Stale" });
  if (p.actions.some((a) => unverifiedMints(a).length)) out.push({ tone: "review", text: "Unverified token" });
  if (p.simulation?.verdict === "contradicted") out.push({ tone: "stop", text: "Contradicted" });
  else if (p.simulation?.scope !== "innerAsVault" || p.simulation.verdict !== "confirmed") out.push({ tone: "review", text: "Not simulated" });
  else if (!p.read.match || p.stale) out.push({ tone: "review", text: "Earlier simulation" });
  else if (!hasUnknownInstruction(p)) {
    const keeper = p.actions.some((a) => (a.kind === "perp.open" || a.kind === "perp.close") && a.settle === "keeper");
    if (keeper) out.push({ tone: "pass", text: "Request simulated" }, { tone: "none", text: "Fill by keeper" });
    else out.push({ tone: "pass", text: "Simulated as vault" });
  }
  // Preserve every hard stop before filling the remaining chip slots with cautions.
  // The blocked card can present more than three reasons as a single text line.
  const stops = out.filter(c => c.tone === "stop");
  return stops.length >= 3 ? stops : [...stops, ...out.filter(c => c.tone !== "stop")].slice(0, 3);
}

/** Keep one clear blocked state and spell out the reasons beneath it. */
export function blockedReasons(s: StripModel): string | undefined {
  const end = s.end;
  if (end?.type !== "text" || end.tone !== "stop") return;
  const reasons = new Set<string>();
  for (const check of s.checks) {
    if (check.tone === "none" || check.tone === "pass" || check.text === end.text) continue;
    const text = check.text === "Contradicted" || check.text === FLAG_TITLES.SIMULATION_CONTRADICTED
      ? "Simulation mismatch" : check.text;
    reasons.add(text);
  }
  return [...reasons].join(" · ");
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

function proposalStrip(p: ProposalView, snapshot: SquadronSnapshot, now: UnixMs, mine: boolean, actionable: boolean): StripModel {
  const creator = isConfigRecord(p) ? undefined : snapshot.members.find((m) => m.key === p.creator);
  const index = `#${p.index}`;
  const lead = leadAction(p);
  const title = lead ? actionHeading(p) : `Proposal ${p.index}`;
  const approved = p.status === "approved";
  const state = stripState(p, actionable, now, snapshot);
  let end: StripEnd;
  if (approved) {
    const block = executionBlock(p, snapshot);
    const at = unlockTime(p, snapshot);
    if (block || at === undefined) end = { type: "text", text: p.read.match ? block ?? "Unlock time unverified" : "Execution blocked", tone: "stop" };
    else if (at > now) end = { type: "countdown", executableAt: at };
    else if (chainLocked(p)) end = { type: "text", text: "Check unlock", tone: "review" };
    else end = { type: "text", text: "Approved", tone: "none" };
  } else if (p.stale) end = { type: "text", text: "Voting closed", tone: "none" };
  else if (!p.read.match || p.kind === "batch" || hasUnknownInstruction(p)) end = { type: "text", text: "Approval blocked", tone: "stop" };
  else end = { type: "formation", formation: formationOf(p, snapshot, actionable) };
  const action = !mine ? undefined : !actionable || state === "flagged" ? "Review" : approved ? "Review to execute" : "Review & vote";
  return {
    key: `p${p.index}`,
    state,
    index,
    kind: kindWord(p),
    vault: p.vaultIndex !== undefined ? `Vault ${p.vaultIndex}` : undefined,
    agent: creator?.kind === "agent" ? (creator.label ?? "Agent") : undefined,
    age: stripAge(p.statusAt, now),
    title,
    amount: (lead?.kind === "transfer" && !paymentReview(p.actions)?.heading) || lead?.kind === "swap" ? undefined : stripAmount(p),
    checks: checksOf(p),
    end,
    href: links.proposal(p.multisig, p.index) + (actionable ? "" : "?tab=active"),
    action,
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
    action: "Review health",
  };
}

/** The proposal list and home use the same permissions, votes and time-lock rules. */
export function needs(proposals: readonly ProposalView[], health: readonly Finding[], snapshot: SquadronSnapshot, viewer: Viewer, now: UnixMs): NeedsModel {
  const me = viewer.canSign ? snapshot.members.find((m) => m.key === viewer.key) : undefined;
  const mine = Boolean(me?.vote || me?.execute);
  const open = proposals.filter(isOpen).sort(byIndexDesc);
  const rows: StripModel[] = [];
  let actionableCount = 0;
  for (const p of open) {
    const actionable = needsYou(p, snapshot, viewer, now);
    // Keep an affected member’s blocked reviews visible without adding them
    // to the number of proposals that actually need their signature.
    if (mine && me && !actionable) {
      const review = p.status === "active"
        ? me.vote && !p.stale && !hasVoted(p, me.key) && (!p.read.match || p.kind === "batch")
        : me.execute && (executionBlock(p, snapshot) || (chainLocked(p) && unlocked(p, now)));
      if (!review) continue;
    }
    if (actionable) actionableCount++;
    rows.push(proposalStrip(p, snapshot, now, mine, actionable));
  }
  const flags = health.filter((f) => f.code === "HEALTH" && f.verdict === "stop").map((f) => healthStrip(f, snapshot.multisig));
  return {
    mode: mine ? "you" : "watch",
    strips: [...flags, ...rows],
    actionableCount,
    proposalCount: rows.length,
    openCount: open.length,
    isMember: Boolean(me),
  };
}

// ---- open positions ----

export interface PositionRow {
  key: string;
  /** "Jupiter Perps". */
  venue: string;
  /** "Short 1.00 SOL". */
  size: string;
  notional: string;
  collateral: string;
  settlement?: Settlement;
}

export function positionRows(positions: readonly PerpPosition[]): PositionRow[] {
  return positions.map((p) => {
    return {
      key: p.account,
      venue: VENUE_WORDS[p.venue],
      size: `${p.side === "short" ? "Short" : "Long"} ${baseSize(p.sizeBase)}${NBSP}${p.symbol}`,
      notional: usd(p.notionalUsd, ROUND),
      collateral: usd(p.collateralUsd, ROUND),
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
  address: string;
  unpriced: number;
  priced: boolean;
  valueUsd?: Exact;
}

export function vaultRows(overview?: SquadronOverview, snapshot = overview?.snapshot): VaultRow[] {
  return [...(snapshot?.vaults ?? [])].sort((a, b) => a.index - b.index).map((v) => {
    const held = holdingsOf(overview?.balances ?? [], v.index).filter(isHolding);
    return {
      index: v.index,
      label: `Vault ${v.index}`,
      name: v.name?.trim(),
      address: v.address,
      unpriced: new Set(held.filter((b) => b.valueUsd === undefined).map((b) => b.asset.mint)).size,
      priced: held.some((b) => b.valueUsd !== undefined),
      valueUsd: overview ? sum(held.map((b) => b.valueUsd ?? "0")) : undefined,
    };
  });
}

// ---- read state classification ----

export interface OverviewQuerySnapshot {
  hasData: boolean;
  isError: boolean;
  error: unknown;
  isPending?: boolean;
}

export interface OverviewReadState {
  squadronBehind: boolean;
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
  squadron?: OverviewQuerySnapshot;
  overview: OverviewQuerySnapshot;
  proposals: OverviewQuerySnapshot;
  health: OverviewQuerySnapshot;
  positions: OverviewQuerySnapshot;
  pendingCreated: boolean;
}): OverviewReadState {
  const isWaiting = (q: OverviewQuerySnapshot, allowPendingNotFound: boolean): boolean =>
    q.isError && (isEndpointBehindError(q.error) || (allowPendingNotFound && input.pendingCreated && !q.hasData && isNotFoundError(q.error)));

  const overviewBehind = isWaiting(input.overview, true);
  const squadronBehind = input.squadron ? isWaiting(input.squadron, true) : false;
  const proposalsBehind = isWaiting(input.proposals, true);
  const healthBehind = isWaiting(input.health, true);
  const positionsBehind = isWaiting(input.positions, true);

  const overviewError = input.overview.isError && !overviewBehind;
  const proposalsError = input.proposals.isError && !proposalsBehind;
  const needsLoading = (!input.overview.hasData || !input.proposals.hasData) && !overviewError && !proposalsError;
  const positionsLoading = !input.positions.hasData && (Boolean(input.positions.isPending) || positionsBehind);
  const autoRecheck = overviewBehind || proposalsBehind || healthBehind || positionsBehind || squadronBehind;

  return {
    squadronBehind,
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
