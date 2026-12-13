/**
 * S16 and S17 as plain functions: which assets the strip shows, how a change, a price, a cap and a
 * peg read, and how the server's call list becomes provider groups with a status each.
 *
 * Money and prices stay exact decimal strings; arithmetic goes through @opensquadron/risk with its
 * rounding named at the call site. Nothing here imports React, so it runs under `node --test`.
 */
import type { Address, CallLogEntry, Exact, PricePoint, Reading, Source, UnixMs, ValuedBalance } from "@opensquadron/contracts";
import { compare, divide, multiply, subtract, sum } from "@opensquadron/risk";
import { NBSP, age, clock, decimalParts, percent } from "@opensquadron/ui-web";

import { LIQUID_STABLE_MINTS, verifiedSymbol } from "../../data/live/tokens.ts";
import { assetName, comparePriceExpiry, millis, outdated as isOld, positive, priceAge, priceKey } from "../../data/market/prices.ts";

export const ROUND = "halfEven" as const;

/** Wrapped SOL: the mint pool data is read under for the native asset. */
export const WRAPPED_SOL: Address = "So11111111111111111111111111111111111111112";

export { PRICE_FRESH_MS as FRESH_MS } from "../../data/market/prices.ts";
export { isOld };

/** Provider names as the chips write them (S16 README, "Reading chip"). */
export const PROVIDER_NAMES: Record<Source, string> = {
  cmc: "CMC",
  coingecko: "Coingecko",
  pyth: "Pyth",
  jupiter: "Jupiter",
  chain: "Chain",
  percolator: "Percolator",
  phoenix: "Phoenix",
};

// ---------- held assets ----------

export interface HeldAsset {
  mint: string;
  symbol: string;
  decimals: number;
  /** Total value over every vault and venue, when every balance of the asset is priced. */
  valueUsd?: Exact;
  /** What a sale of the holding would fetch through the pools, when the server computed it. */
  liquidityUsd?: Exact;
  stable: boolean;
}

/** Distinguish unknown tokens by full mint, even if two share the same shortened text. */
export function assetRoute(asset: HeldAsset): string {
  return verifiedSymbol(asset.mint, asset.decimals) ? asset.symbol : asset.mint;
}

/** One entry per mint. Never turn an unpriced or partly valued holding into a total. */
export function heldAssets(balances: readonly ValuedBalance[]): HeldAsset[] {
  interface Bucket { asset: ValuedBalance["asset"]; values: Exact[]; liquidity: Exact[]; count: number }
  const byMint = new Map<string, Bucket>();
  for (const b of balances) {
    if (!priceKey(b.asset.mint) || !positive(b.amount)) continue;
    const entry: Bucket = byMint.get(b.asset.mint) ?? { asset: b.asset, values: [], liquidity: [], count: 0 };
    entry.count++;
    if (entry.asset.decimals !== b.asset.decimals) entry.asset = { mint: b.asset.mint, decimals: -1 };
    if (b.valueUsd !== undefined) entry.values.push(b.valueUsd);
    if (b.liquidityAdjustedUsd !== undefined) entry.liquidity.push(b.liquidityAdjustedUsd);
    byMint.set(b.asset.mint, entry);
  }
  const rows: HeldAsset[] = [...byMint.values()].map(({ asset, count, values, liquidity }) => ({
    mint: asset.mint,
    symbol: assetName(asset),
    decimals: asset.decimals,
    ...(asset.decimals >= 0 && values.length === count ? { valueUsd: sum(values) } : {}),
    ...(asset.decimals >= 0 && liquidity.length === count ? { liquidityUsd: sum(liquidity) } : {}),
    stable: !!verifiedSymbol(asset.mint, asset.decimals) && LIQUID_STABLE_MINTS.includes(asset.mint),
  }));
  return rows.sort((a, b) => Number(b.valueUsd !== undefined) - Number(a.valueUsd !== undefined)
    || compare(b.valueUsd ?? "0", a.valueUsd ?? "0") || a.symbol.localeCompare(b.symbol) || a.mint.localeCompare(b.mint));
}

// ---------- prices and changes ----------

/** "$138.20", "$1.0001", "$0.000412": two places from a dollar up, more below it, so a small price keeps its digits. */
export function priceText(price: Exact): string {
  if (positive(price) && compare(price, "0.000001") < 0) return "<$0.000001";
  const places = compare(price, "1") >= 0 ? 2 : compare(price, "0.01") >= 0 ? 4 : 6;
  const p = decimalParts(price, places, ROUND);
  return `$${p.fraction ? `${p.whole}.${p.fraction}` : p.whole}`;
}

export interface Change {
  dir: -1 | 0 | 1;
  /** "+2.4%", "−0.8%", "0.0%". */
  text: string;
}

/** The day's move from the first and last point of a 1D series. Null when there is nothing to compare. */
export function dayChange(points: readonly PricePoint[], now?: number): Change | null {
  if (points.length < 2) return null;
  const sorted = [...points].sort((a, b) => a.t - b.t);
  const first = sorted[0]!.price;
  const last = sorted[sorted.length - 1]!.price;
  if (!positive(first) || !positive(last)) return null;
  if (now !== undefined) {
    const end = sorted[sorted.length - 1]!.t;
    const span = end - sorted[0]!.t;
    if (end > now || now - end > 3_600_000 || Math.abs(86_400_000 - span) > 3_600_000) return null;
  }
  const pct = divide(multiply(subtract(last, first), "100"), first, { places: 1, rounding: ROUND });
  return { dir: compare(pct, "0"), text: percent(pct, 1, ROUND, "always") };
}

/** "$2.41T", "$812.4M", "$3.2K": the short form of the market strip. Never for money a person signs over. */
export function shortMoney(value: Exact): string {
  const steps: { at: Exact; per: Exact; places: number; unit: string }[] = [
    { at: "1000000000000", per: "1000000000000", places: 2, unit: "T" },
    { at: "1000000000", per: "1000000000", places: 2, unit: "B" },
    { at: "1000000", per: "1000000", places: 1, unit: "M" },
    { at: "1000", per: "1000", places: 1, unit: "K" },
  ];
  for (const s of steps) {
    if (compare(value, s.at) >= 0) {
      const p = decimalParts(divide(value, s.per, { places: s.places + 2, rounding: ROUND }), s.places, ROUND);
      return `$${p.whole}.${p.fraction}${s.unit}`;
    }
  }
  const p = decimalParts(value, 2, ROUND);
  return `$${p.whole}.${p.fraction}`;
}

/** "$812,400,000.00": the full value behind a short form, for its definition. */
export function fullMoney(value: Exact): string {
  const p = decimalParts(value, 2, ROUND);
  return `$${p.whole}.${p.fraction}`;
}

/** "58.4%": a share of the market, one place. */
export function shareText(value: Exact): string {
  return percent(value, 1, ROUND);
}

// ---------- fear and greed ----------

export const FEAR_BANDS = ["Extreme fear", "Fear", "Neutral", "Greed", "Extreme greed"] as const;
export type FearBand = (typeof FEAR_BANDS)[number];

/** Zero to 24, 25 to 44, 45 to 55, 56 to 74, 75 to 100. */
export function fearStep(value: number): 0 | 1 | 2 | 3 | 4 {
  if (value < 25) return 0;
  if (value < 45) return 1;
  if (value <= 55) return 2;
  if (value < 75) return 3;
  return 4;
}

/** "62 Greed". */
export function fearText(value: number): string {
  return `${value}${NBSP}${FEAR_BANDS[fearStep(value)]}`;
}

// ---------- peg ----------

export const PEG_LOW: Exact = "0.995";
export const PEG_HIGH: Exact = "1.005";

export interface Peg {
  /** "$1.0001". */
  text: string;
  inside: boolean;
}

export function peg(price: Exact): Peg {
  const p = decimalParts(price, 4, ROUND);
  return {
    text: `$${p.whole}.${p.fraction}`,
    inside: compare(price, PEG_LOW) >= 0 && compare(price, PEG_HIGH) <= 0,
  };
}

// ---------- readings ----------

export function readingAt(r: Pick<Reading<unknown>, "observedAt" | "sourceAt">): UnixMs {
  return millis(r);
}

type QuoteTime = Pick<Reading<unknown>, "source" | "observedAt" | "sourceAt" | "stale">;

/** "CMC 8 s", and after the freshness limit "CMC 6 min old". */
export function chipText(r: QuoteTime, now: UnixMs): string {
  const { invalid, old, elapsedMs } = priceAge(r, now);
  if (invalid) return PROVIDER_NAMES[r.source] + NBSP + "time invalid";
  return `${PROVIDER_NAMES[r.source]}${NBSP}${age(elapsedMs)}${old ? `${NBSP}old` : ""}`;
}

/** Show the oldest value unless that would hide an expired quote or invalid timestamp. */
export function summaryReading<T extends QuoteTime>(readings: readonly T[], now: UnixMs): T | null {
  const warnings = readings.filter((r) => isOld(r, now));
  return warnings.length ? warnings.sort((a, b) => comparePriceExpiry(a, b, now))[0]! : oldest(readings);
}

/** The reading furthest in the past, which the section head's chip stands for. */
export function oldest<T extends Pick<Reading<unknown>, "observedAt" | "sourceAt">>(readings: readonly T[]): T | null {
  let found: T | null = null;
  for (const r of readings) if (found === null || readingAt(r) < readingAt(found)) found = r;
  return found;
}

/** Time with seconds in the viewer's zone: "14:02:11". */
export function clockSeconds(at: UnixMs): string {
  const f = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
  return f.format(new Date(at));
}

/** "14:01:58", with the day in front ("3 Dec 14:01:58") when the call was not today. */
export function callTime(at: UnixMs, now: UnixMs): string {
  const day = clock(at, now);
  const time = clockSeconds(at);
  return day.length > 5 ? `${day.slice(0, day.length - 5)}${time}` : time;
}

// ---------- S17: provider groups ----------

export type ProviderId = "cmc" | "coingecko" | "jupiter" | "pyth" | "rpc";
export const PROVIDER_ORDER: readonly ProviderId[] = ["cmc", "coingecko", "jupiter", "pyth", "rpc"];
export const GROUP_NAMES: Record<ProviderId, string> = {
  cmc: "CoinMarketCap",
  coingecko: "Coingecko",
  jupiter: "Jupiter",
  pyth: "Pyth",
  rpc: "Solana RPC",
};

/** A call slower than this marks its provider "Slow". */
export const SLOW_MS = 2_000;

export type RowState = "ok" | "limited" | "refused" | "error" | "cached" | "notInPlan";

export interface EndpointRow {
  key: string;
  provider: ProviderId;
  /** The path as called, or the host for a provider reached at its root. */
  path: string;
  /** When the last call went out. */
  at?: UnixMs;
  /** When the endpoint last answered with a success. Absent when it never has. */
  lastLiveAt?: UnixMs;
  state: RowState;
  /** "OK 200", "Refused 403", "Limited 429". */
  statusText: string;
  latencyMs?: number;
}

export type GroupStatus = "live" | "slow" | "cached" | "down";
export const STATUS_WORDS: Record<GroupStatus, string> = { live: "Live", slow: "Slow", cached: "Cached", down: "Down" };

export interface GroupModel {
  id: ProviderId;
  name: string;
  status: GroupStatus;
  /** Age of the newest live answer; set only while the group serves retained answers. */
  cacheMs?: number;
  rows: EndpointRow[];
}

const publicParts = new Set([
  "api", "v1", "v2", "v3", "v4", "cryptocurrency", "global-metrics", "fear-and-greed", "index", "info", "map",
  "coins", "markets", "simple", "token_price", "market_chart", "range", "global", "solana", "networks", "onchain",
  "contract", "tokens", "pools", "ohlcv", "day", "minute", "hour", "dex", "spot-pairs", "pairs", "token-liquidity",
  "query", "latest", "historical", "quotes", "price", "updates", "ohlcv", "exchange", "tickers", "list", "statistics",
]);
export function endpointPath(url: string): string {
  try {
    const u = new URL(url);
    // Keep documented path words. Never copy addresses, secrets, query strings or fragments.
    if (u.protocol !== "https:" && u.protocol !== "http:") return "Private endpoint";
    return u.pathname.split("/").map((part) => !part || publicParts.has(part) ? part : "…").join("/");
  } catch {
    return "Private endpoint";
  }
}

export function statusText(code: number): string {
  if (code >= 200 && code < 300) return `OK${NBSP}${code}`;
  if (code === 429) return `Limited${NBSP}429`;
  if (code >= 400 && code < 500) return `Refused${NBSP}${code}`;
  if (code === 0) return "No answer";
  return `Error${NBSP}${code}`;
}

function rowState(e: CallLogEntry): RowState {
  if (e.status >= 200 && e.status < 300) return "ok";
  if (e.status === 429) return "limited";
  if ((e.status === 402 || e.status === 403) && e.lastLiveAt === undefined) return "notInPlan";
  if (e.status >= 400 && e.status < 500) return "refused";
  return "error";
}

function fromCall(e: CallLogEntry): EndpointRow {
  const path = endpointPath(e.endpoint);
  return {
    key: `${e.provider}:${path}`,
    provider: e.provider,
    path,
    at: e.at,
    ...(e.lastLiveAt !== undefined ? { lastLiveAt: e.lastLiveAt } : e.status >= 200 && e.status < 300 ? { lastLiveAt: e.at } : {}),
    state: rowState(e),
    statusText: statusText(e.status),
    latencyMs: e.latencyMs,
  };
}

function groupStatus(rows: readonly EndpointRow[], now: UnixMs): { status: GroupStatus; cacheMs?: number } {
  const counted = rows.filter((r) => r.state !== "notInPlan");
  const live = counted.filter((r) => r.state === "ok" && r.at !== undefined && r.at <= now && now - r.at <= 120_000);
  if (live.length > 0) return { status: live.some((r) => (r.latencyMs ?? 0) >= SLOW_MS) ? "slow" : "live" };
  const answered = counted.flatMap((r) => (r.lastLiveAt === undefined ? [] : [r.lastLiveAt]));
  if (answered.length > 0) return { status: "cached", cacheMs: Math.max(0, now - Math.max(...answered)) };
  return { status: "down" };
}

export interface BrowserInputs {
  /** Price readings the page holds; their source and endpoint say which provider the browser reached. */
  readings: readonly Reading<unknown>[];
  /** The read endpoint and when the last squadron read through it landed; `failed` (429, or 0 for no answer) when none landed. */
  rpc?: { url: string; observedAt: UnixMs; failed?: number } | null;
}

/**
 * The groups of the drawer in the order of the spec. The server's call list fills CoinMarketCap and
 * Coingecko; the browser's own price readings fill Jupiter and Pyth; the last squadron read fills
 * Solana RPC. A group with no row is absent: with no server there is no CoinMarketCap group.
 */
export function groups(calls: readonly CallLogEntry[], browser: BrowserInputs, now: UnixMs): GroupModel[] {
  const rows: Record<ProviderId, EndpointRow[]> = { cmc: [], coingecko: [], jupiter: [], pyth: [], rpc: [] };
  for (const c of calls) rows[c.provider].push(fromCall(c));

  for (const provider of ["jupiter", "pyth"] as const) {
    const byPath = new Map<string, { at: UnixMs; stale: boolean }>();
    for (const r of browser.readings) {
      if (r.source !== provider || r.endpoint === undefined) continue;
      const path = endpointPath(r.endpoint);
      const seen = byPath.get(path);
      const at = r.observedAt;
      if (!seen || at > seen.at) byPath.set(path, { at, stale: isOld(r, now) });
    }
    for (const [path, v] of byPath) {
      rows[provider].push({
        key: `${provider}:${path}`,
        provider,
        path,
        at: v.at,
        lastLiveAt: v.at,
        state: v.stale ? "cached" : "ok",
        statusText: v.stale ? "Cached" : "OK",
      });
    }
  }

  if (browser.rpc) {
    let host = "Read endpoint";
    try {
      host = new URL(browser.rpc.url).host;
    } catch {
      /* Invalid addresses may contain secrets. */
    }
    const { observedAt: at, failed } = browser.rpc;
    rows.rpc.push(failed === undefined
      ? { key: `rpc:${host}`, provider: "rpc", path: host, at, lastLiveAt: at, state: "ok", statusText: "OK" }
      : { key: `rpc:${host}`, provider: "rpc", path: host, at, state: failed === 429 ? "limited" : "error", statusText: statusText(failed) });
  }

  const out: GroupModel[] = [];
  for (const id of PROVIDER_ORDER) {
    const list = rows[id].sort((a, b) => a.path.localeCompare(b.path));
    if (list.length === 0) continue;
    const s = groupStatus(list, now);
    out.push({ id, name: GROUP_NAMES[id], status: s.status, ...(s.cacheMs !== undefined ? { cacheMs: s.cacheMs } : {}), rows: list });
  }
  return out;
}

/** The call log, newest first. */
export function logRows(calls: readonly CallLogEntry[]): (CallLogEntry & { path: string })[] {
  return [...calls].sort((a, b) => b.at - a.at).map((c) => ({ ...c, path: endpointPath(c.endpoint) }));
}

/** The log as tab separated text for the copy button. */
export function logText(calls: readonly CallLogEntry[]): string {
  const head = ["Time", "Provider", "Endpoint", "Status", "Latency"].join("\t");
  const lines = logRows(calls).map((c) => [callTime(c.at, Date.now()), GROUP_NAMES[c.provider], c.path, statusText(c.status).replace(NBSP, " "), `${c.latencyMs} ms`].join("\t"));
  return [head, ...lines].join("\n");
}
