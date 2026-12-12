/**
 * S21 Risk: turns a `RiskReport` into the words and figures the screen shows.
 *
 * Pure functions, no React, so `node --test` runs them. Money stays an exact decimal string; sums,
 * shares and runway go through the exact helpers of @opensquadron/risk with the rounding named here.
 * The stress table is the report's own `stress` rows: this file formats them and never recomputes one.
 */
import type { Exact, ExposureLine, RiskReport, StressRow, UnixMs, ValuedBalance } from "@opensquadron/contracts";
import { abs, add, calculateRunwayMonths, compare, divide, multiply, normalize } from "@opensquadron/risk";
import { MINUS, NBSP, decimalParts, leverage, percent, shortKey, tokenAmount, usd } from "@opensquadron/ui-web";
import { balanceReadings, outdated, positive, quote } from "../../data/market/prices.ts";
import type { PriceCheck, Quote } from "../../data/market/prices.ts";
import { heldAssets } from "../market/model.ts";

/** Display rounding for money and shares on this screen. */
export const ROUND = "halfEven" as const;

/** A read older than this is marked old; the poll interval of the data layer is far below it. */
export const STALE_MS = 120_000;

/** Concentration rows are listed for assets over this share of NAV, in percent. */
export const CONCENTRATION_MIN: Exact = "1";
/** A hedgeable asset over this share of NAV takes the review line, in percent. */
export const CONCENTRATION_REVIEW: Exact = "50";

export const links = {
  hedge: (multisig: string, asset: string) => `/s/${multisig}/hedge?asset=${encodeURIComponent(asset)}`,
  positions: (multisig: string) => `/s/${multisig}/positions`,
};

// ---- monthly spend ----

const SPEND = /^(0|[1-9][0-9]{0,11})(\.[0-9]{1,2})?$/;

/** The typed spend as an exact decimal, or null when it is not a plain amount of dollars and cents. */
export function parseSpend(text: string): Exact | null {
  const raw = text.trim().replace(/^\$/, "");
  if (raw.includes(",") && !/^[1-9]\d{0,2}(,\d{3})+(\.\d{1,2})?$/.test(raw)) return null;
  const t = raw.replace(/,/g, "");
  return SPEND.test(t) ? normalize(t) : null;
}

/** Months the liquid reserves cover. A spend of nothing has no runway. */
export function runwayMonths(reservesUsd: Exact, spendUsd: Exact | undefined): Exact | undefined {
  if (spendUsd === undefined || compare(spendUsd, "0") <= 0) return undefined;
  if (compare(reservesUsd, "0") < 0) return undefined;
  return calculateRunwayMonths(reservesUsd, spendUsd, { places: 4, rounding: "floor" });
}

/** "8.0": one place, rounded down so the runway is never overstated. */
export function oneDecimal(value: Exact): string {
  const p = decimalParts(value, 1, "floor");
  return `${p.negative && !p.zero ? MINUS : ""}${p.whole}.${p.fraction}`;
}

/** Balance coverage can differ from comparison coverage. A fallback quote cannot repair a missing valuation. */
export function valuationCoverage(balances: readonly ValuedBalance[], now: number) {
  const held = balances.filter(b => positive(b.amount));
  const assets = heldAssets(held);
  const observed = balanceReadings(held);
  const symbols = new Map(assets.map(a => [a.mint, a.symbol]));
  const missing = new Set<string>();
  const old = new Set<string>();
  let valued = false;
  for (const b of held) {
    const price = quote(b.price);
    if (b.valueUsd === undefined) missing.add(b.asset.mint);
    else {
      valued = true;
      if (!price || outdated(price, now)) old.add(b.asset.mint);
    }
  }
  const prices: Record<string, Quote | undefined> = Object.fromEntries(assets.map(a => [a.mint, observed[a.mint]?.[0]]));
  return { assets, observed, prices, symbols, missing, old, valued };
}

/** Never turn an alternate price, a disputed price, or an old report into an apparent SOL holding. */
export function solRate(input: unknown, check: PriceCheck | undefined, now: number): Exact | null {
  const price = quote(input);
  return price && check && !check.invalid && !check.referenceIsFallback &&
      (check.status === "single" || check.status === "compared") && !outdated(price, now)
    ? price.value : null;
}

// ---- metric row ----

export interface Metric {
  value: string;
  caption?: string;
  exact?: Exact;
}

export interface MetricsModel {
  nav: Metric;
  reserves: Metric;
  runway: Metric & { set: boolean; spend?: Exact };
  leverage: Metric;
  venues: Metric;
}

export function metrics(report: RiskReport, spendUsd: Exact | undefined): MetricsModel {
  const months = runwayMonths(report.liquidReservesUsd, spendUsd);
  const set = spendUsd !== undefined && compare(spendUsd, "0") > 0;
  return {
    nav: { value: usd(report.navUsd, ROUND), exact: report.navUsd },
    reserves: { value: usd(report.liquidReservesUsd, ROUND), exact: report.liquidReservesUsd },
    runway:
      set && months !== undefined && spendUsd !== undefined
        ? { value: `${oneDecimal(months)}${NBSP}months`, exact: months, caption: `at ${usd(spendUsd, ROUND)} a month`, set, spend: spendUsd }
        : { value: "—", set: false },
    leverage: { value: leverage(report.leverage, ROUND), exact: report.leverage },
    venues: { value: usd(report.heldAtVenuesUsd, ROUND), exact: report.heldAtVenuesUsd },
  };
}

// ---- exposure ----

export interface BarGeometry {
  /** Percent of the track, from its left edge. */
  spot: { left: string; width: string };
  perp: { left: string; width: string };
  net: string;
}

export interface ExposureRow {
  asset: string;
  gross: string;
  /** "+$474.03". */
  net: string;
  netExact: Exact;
  /** "3.4301 SOL", present for SOL when its price is known. */
  units?: string;
  /** "2.9%". */
  share: string;
  /** Absolute net share of NAV (0..100), for the graduated exposure Gauge. */
  netSharePct: Exact;
  /** Absolute spot share of NAV before the perp hedge, when a perp leg is open. */
  spotSharePct?: Exact;
  /** Tone of the exposure Gauge: review once net share reaches the concentration review limit. */
  gaugeTone: "ink" | "review";
  spot: string;
  perp: string;
  bar: BarGeometry;
  /** Spot is held and a perpetual market exists for the asset. */
  canHedge: boolean;
  /** Read by screen readers. */
  label: string;
}

const HALF: Exact = "50";

function pos(value: Exact, scale: Exact): string {
  return add(HALF, divide(multiply(value, HALF), scale, { places: 2, rounding: ROUND }));
}

/** The largest distance from the centre any mark of any row reaches: one scale for every asset. */
export function barScale(lines: readonly ExposureLine[]): Exact {
  let widest: Exact = "0";
  for (const l of lines) {
    for (const v of [l.spotUsd, l.perpUsd, l.netUsd, endOfPerp(l)]) if (compare(abs(v), widest) > 0) widest = abs(v);
  }
  return compare(widest, "0") === 0 ? "1" : widest;
}

/** The perp leg starts where the spot leg ends when both point the same way, else at the centre. */
function endOfPerp(l: ExposureLine): Exact {
  return compare(l.spotUsd, "0") * compare(l.perpUsd, "0") > 0 ? add(l.spotUsd, l.perpUsd) : l.perpUsd;
}

function segment(from: Exact, to: Exact, scale: Exact): { left: string; width: string } {
  const a = pos(from, scale);
  const b = pos(to, scale);
  return compare(a, b) <= 0 ? { left: a, width: add(b, negateStr(a)) } : { left: b, width: add(a, negateStr(b)) };
}

function negateStr(v: Exact): Exact {
  return multiply(v, "-1");
}

export function geometry(l: ExposureLine, scale: Exact): BarGeometry {
  const sameWay = compare(l.spotUsd, "0") * compare(l.perpUsd, "0") > 0;
  return {
    spot: segment("0", l.spotUsd, scale),
    perp: segment(sameWay ? l.spotUsd : "0", endOfPerp(l), scale),
    net: pos(l.netUsd, scale),
  };
}

export function exposureRows(
  lines: readonly ExposureLine[],
  hedgeable: ReadonlySet<string>,
  solPriceUsd: Exact | null,
  navUsd?: Exact | null,
): ExposureRow[] {
  const scale = barScale(lines);
  return lines.map((l) => {
    const share = compare(abs(l.navSharePct), "10") < 0 ? 1 : 0;
    const netSharePct = abs(l.navSharePct);
    const hasPerp = compare(l.perpUsd, "0") !== 0;
    const spotSharePct = hasPerp
      ? navUsd && compare(navUsd, "0") > 0
        ? divide(multiply(abs(l.spotUsd), "100"), navUsd, { places: 2, rounding: ROUND })
        : compare(abs(l.netUsd), "0") > 0
          ? divide(multiply(abs(l.spotUsd), netSharePct), abs(l.netUsd), { places: 2, rounding: ROUND })
          : undefined
      : undefined;
    const units =
      l.asset === "SOL" && solPriceUsd !== null && compare(solPriceUsd, "0") > 0
        ? tokenAmount(divide(l.netUsd, solPriceUsd, { places: 4, rounding: ROUND }), "SOL", 9, ROUND)
        : undefined;
    const net = usd(l.netUsd, ROUND, "always");
    return {
      asset: l.asset,
      gross: usd(l.grossUsd, ROUND),
      net,
      netExact: l.netUsd,
      units,
      share: percent(l.navSharePct, share, ROUND),
      netSharePct,
      spotSharePct,
      gaugeTone: compare(netSharePct, CONCENTRATION_REVIEW) >= 0 ? "review" : "ink",
      spot: usd(l.spotUsd, ROUND),
      perp: usd(l.perpUsd, ROUND),
      bar: geometry(l, scale),
      canHedge: hedgeable.has(l.asset) && compare(l.spotUsd, "0") > 0,
      label: `${l.asset}: gross ${usd(l.grossUsd, ROUND)}, net ${net}, spot ${usd(l.spotUsd, ROUND)}, perp ${usd(l.perpUsd, ROUND)}`,
    };
  });
}

// ---- concentration ----

export interface ConcentrationRow {
  key: string;
  label: string;
  share: Exact;
  text: string;
}

/** Only a symbol verified against the mint and decimals belongs in this map. */
export function assetName(asset: string, symbols: ReadonlyMap<string, string>): string {
  return symbols.get(asset) ?? (asset.length > 12 ? shortKey(asset) : asset);
}

export function concentrationRows(report: RiskReport, symbols: ReadonlyMap<string, string>): ConcentrationRow[] {
  return report.concentration
    .filter((c) => compare(c.sharePct, CONCENTRATION_MIN) > 0)
    .map((c) => ({ key: c.asset, label: assetName(c.asset, symbols), share: c.sharePct, text: percent(c.sharePct, 1, ROUND) }));
}

/** The assets that take the review line: hedgeable and over the review share of NAV. */
export function highConcentration(report: RiskReport, hedgeable: ReadonlySet<string>, symbols: ReadonlyMap<string, string>): string[] {
  return report.concentration
    .filter((c) => compare(c.sharePct, CONCENTRATION_REVIEW) >= 0 && hedgeable.has(assetName(c.asset, symbols)))
    .map((c) => assetName(c.asset, symbols));
}

// ---- stress ----

/** "SOL −10%": one move reads as the asset and its change; several moves keep the report's own name. */
export function scenarioLabel(row: StressRow): string {
  const moves = Object.entries(row.moves);
  if (moves.length !== 1) return row.scenario;
  const [asset, move] = moves[0] as [string, Exact];
  const p = decimalParts(move, 0, ROUND);
  return `${asset}${NBSP}${p.zero ? "" : p.negative ? MINUS : "+"}${p.whole}%`;
}

/** The stable part of a test id: "sol-falls-10". */
export function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

export interface StressLine {
  key: string;
  id: string;
  label: string;
  /** "−10%", "—" when the scenario does not move SOL. */
  solMove: string;
  navAfter: string;
  changeUsd: Exact;
  change: string;
  changePct: string;
}

export function stressRows(report: RiskReport): StressLine[] {
  return report.stress.map((s) => {
    const sol = s.moves.SOL;
    const p = sol === undefined ? null : decimalParts(sol, 0, ROUND);
    return {
      key: s.scenario,
      id: slug(s.scenario),
      label: scenarioLabel(s),
      solMove: p === null ? "—" : `${p.zero ? "" : p.negative ? MINUS : "+"}${p.whole}%`,
      navAfter: usd(s.navUsd, ROUND),
      changeUsd: s.changeUsd,
      change: usd(s.changeUsd, ROUND, "always"),
      changePct: percent(s.changePct, 2, ROUND, "always"),
    };
  });
}

// ---- freshness ----

export function isOld(observedAt: UnixMs, now: UnixMs): boolean {
  return observedAt > now || now - observedAt > STALE_MS;
}
