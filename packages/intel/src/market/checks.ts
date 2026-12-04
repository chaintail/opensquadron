import type { AssetRef, DecodedAction, Exact, Finding, FindingVerdict, PoolLiquidity, Reading, RiskCode, UnixMs } from "@opensquadron/contracts";
import type { CompositeReading } from "@opensquadron/market";
import { cmp, fromInt, isZero, mul, parseDec, ratio, render, align } from "./decimal.ts";
import type { Dec } from "./decimal.ts";

type Swap = Extract<DecodedAction, { kind: "swap" }>;
type Perp = Extract<DecodedAction, { kind: "perp.open" | "perp.close" }>;

/** A reference price: a plain reading, or the composite reading that also carries provider disagreement. */
export type PriceReading = Reading<Exact> | CompositeReading;

/** The squadron tolerance presets, in basis points (0.25%, 0.50%, 1.00%, 2.00%). */
export const TOLERANCE_PRESETS_BPS = [25, 50, 100, 200] as const;
export const DEFAULT_TOLERANCE_BPS = 50;
/** A trade above this share of the pool, in basis points, is a Review (1%). */
export const DEFAULT_MAX_POOL_IMPACT_BPS = 100;
/** Providers further apart than this, in basis points, are a Review (1%, the composite default). */
export const DEFAULT_MAX_PROVIDER_SPREAD_BPS = 100;

export interface MarketCheckOptions {
  now: UnixMs;
  maxAgeMs: number;
  /** Squadron price tolerance in whole basis points. Default 50. */
  toleranceBps?: number;
  maxPoolImpactBps?: number;
  maxProviderSpreadBps?: number;
}

const WRAPPED_SOL = "So11111111111111111111111111111111111111112";
const mintKey = (mint: string): string => (mint === "SOL" ? WRAPPED_SOL : mint);

function bps(value: number | undefined, fallback: number, name: string): number {
  const v = value ?? fallback;
  if (!Number.isSafeInteger(v) || v < 0 || v > 10_000) throw new RangeError(`${name} must be a whole number of basis points from 0 to 10000`);
  return v;
}

function validOptions(o: MarketCheckOptions) {
  const ok = (t: number) => Number.isSafeInteger(t) && t >= 0;
  if (!ok(o.now) || !ok(o.maxAgeMs)) throw new RangeError("Freshness requires nonnegative integer timestamps and age limits");
  return {
    now: o.now, maxAgeMs: o.maxAgeMs,
    toleranceBps: bps(o.toleranceBps, DEFAULT_TOLERANCE_BPS, "toleranceBps"),
    maxPoolImpactBps: bps(o.maxPoolImpactBps, DEFAULT_MAX_POOL_IMPACT_BPS, "maxPoolImpactBps"),
    maxProviderSpreadBps: bps(o.maxProviderSpreadBps, DEFAULT_MAX_PROVIDER_SPREAD_BPS, "maxProviderSpreadBps"),
  };
}
type Resolved = ReturnType<typeof validOptions>;

function finding(check: string, verdict: FindingVerdict, title: string, inputs: Record<string, string>,
  sources: readonly Reading<string>[], code?: RiskCode): Finding {
  return { check, verdict, title, inputs, sources: sources.map(plain), ...(code ? { code } : {}) };
}

/** Copy only the `Reading` fields, so composite extras never reach a finding. */
function plain(r: Reading<string>): Reading<string> {
  return { value: r.value, source: r.source, observedAt: r.observedAt, stale: r.stale,
    ...(r.sourceAt !== undefined ? { sourceAt: r.sourceAt } : {}),
    ...(r.slot !== undefined ? { slot: r.slot } : {}),
    ...(r.endpoint !== undefined ? { endpoint: r.endpoint } : {}) };
}

/** The readings behind a price: every provider's when the composite supplied them, else the reading itself. */
function behind(r: PriceReading): Reading<string>[] {
  const all = "readings" in r && Array.isArray(r.readings) && r.readings.length ? r.readings : [r];
  return all.map(plain);
}

function unusable(r: PriceReading | undefined, o: Resolved): string | undefined {
  if (!r) return "missing";
  let value: Dec;
  try { value = parseDec(r.value, "price"); } catch { return "invalid"; }
  if (isZero(value)) return "zero";
  const at = Math.min(r.observedAt, r.sourceAt ?? r.observedAt);
  if (r.stale || at > o.now || (r.sourceAt !== undefined && r.sourceAt > o.now) || r.observedAt > o.now) return "stale";
  if (o.now - at > o.maxAgeMs) return "stale";
  return undefined;
}

/** Basis points as a percentage string: 50 gives "0.5". Exact for whole basis points. */
function pct(bpsValue: number): string {
  return ratio({ digits: BigInt(bpsValue), scale: 0 }, fromInt(100), 4, "down");
}

function unavailable(check: string, title: string, inputs: Record<string, string>, sources: readonly Reading<string>[]): Finding {
  return finding(check, "review", title, inputs, sources, "DATA_STALE");
}

/**
 * Minimum received for a swap against the reference value of what is sold.
 *
 * `minBuyAmount` is the decoded display-unit amount, as in `DecodedAction`. The reference minimum is
 * `sellAmount * sellPrice / buyPrice`. A minimum more than the tolerance under it is a Stop; a minimum at or above
 * the tolerance edge passes. Equality with the tolerance passes. Prices must be fresh, nonzero and in one quote unit.
 */
export function checkSwapMinimum(swap: Swap, prices: Record<string, PriceReading>, options: MarketCheckOptions, action = 0): Finding {
  const o = validOptions(options);
  const sell = prices[swap.sell.mint], buy = prices[swap.buy.mint];
  const srcs = [...(sell ? behind(sell) : []), ...(buy ? behind(buy) : [])];
  const base = { action: String(action), sell: swap.sell.mint, buy: swap.buy.mint, toleranceBps: String(o.toleranceBps), tolerancePct: pct(o.toleranceBps) };
  const bad = unusable(sell, o) ?? unusable(buy, o);
  if (bad) return unavailable("market.swapMinimum", "Reference price is unavailable or stale", { ...base, reason: bad }, srcs);
  const sellValue = mul(parseDec(swap.sellAmount, "sellAmount"), parseDec(sell!.value));
  const buyPrice = parseDec(buy!.value);
  const minimum = parseDec(swap.minBuyAmount, "minBuyAmount");
  // Compare in the sold asset's quote unit: reference value against the minimum's value.
  const minValue = mul(minimum, buyPrice);
  const [rv, mv] = align(sellValue, minValue);
  if (rv === 0n) return unavailable("market.swapMinimum", "Reference value is zero", { ...base, reason: "zero" }, srcs);
  const under = rv - mv;
  const exceeds = under * 10_000n > BigInt(o.toleranceBps) * rv;
  const referenceMinimum = ratio(sellValue, buyPrice, swap.buy.decimals, "down");
  // The gap as a percentage of the reference value, rounded up when under (never understated), toward zero when over.
  const gapPercent = ratio({ digits: (under < 0n ? -under : under) * 100n, scale: 0, negative: under < 0n }, { digits: rv, scale: 0 }, 4, under < 0n ? "down" : "up");
  const verdict: FindingVerdict = exceeds ? "stop" : "pass";
  return finding("market.swapMinimum", verdict,
    exceeds ? "Minimum received is under the reference by more than the tolerance"
      : under <= 0n ? "Minimum received is at or above the reference" : "Minimum received is within the tolerance of the reference",
    { ...base, sellAmount: swap.sellAmount, minBuyAmount: swap.minBuyAmount, referenceMinBuyAmount: referenceMinimum,
      underReferencePct: gapPercent, quote: "usd" }, srcs, exceeds ? "PRICE_TOLERANCE_EXCEEDED" : undefined);
}

/**
 * A perp order's limit price against the reference price of its market. Only the adverse side counts: a buy
 * (open long, close short) limited above the reference, or a sell (open short, close long) limited below it.
 */
export function checkPerpLimit(perp: Perp, reference: PriceReading | undefined, options: MarketCheckOptions, action = 0): Finding {
  const o = validOptions(options);
  const srcs = reference ? behind(reference) : [];
  const base = { action: String(action), market: perp.market, side: perp.side, kind: perp.kind, venue: perp.venue,
    toleranceBps: String(o.toleranceBps), tolerancePct: pct(o.toleranceBps) };
  const bad = unusable(reference, o);
  if (bad) return unavailable("market.perpLimit", "Reference price is unavailable or stale", { ...base, reason: bad }, srcs);
  const limit = parseDec(perp.limitPrice, "limitPrice");
  const ref = parseDec(reference!.value);
  const buying = (perp.kind === "perp.open") === (perp.side === "long");
  const [l, r] = align(limit, ref);
  const adverse = buying ? l - r : r - l;
  const exceeds = adverse * 10_000n > BigInt(o.toleranceBps) * r;
  const gap = ratio({ digits: (adverse < 0n ? -adverse : adverse) * 100n, scale: 0, negative: adverse < 0n }, { digits: r, scale: 0 }, 4, adverse < 0n ? "down" : "up");
  return finding("market.perpLimit", exceeds ? "stop" : "pass",
    exceeds ? "Limit price is past the reference by more than the tolerance" : "Limit price is within the tolerance of the reference",
    { ...base, limitPrice: perp.limitPrice, referencePrice: reference!.value, adversePct: gap, direction: buying ? "buy" : "sell" },
    srcs, exceeds ? "PRICE_TOLERANCE_EXCEEDED" : undefined);
}

function poolReading(p: PoolLiquidity, o: Resolved): Reading<string> {
  const stale = p.observedAt > o.now || o.now - p.observedAt > o.maxAgeMs;
  return { value: `${p.dex} pool ${p.pool}`, source: p.source, observedAt: p.observedAt, stale };
}

/**
 * Trade size against the depth of the deepest pool for the pair. A trade above `maxPoolImpactBps` of that pool is a
 * Review. The trade is valued at the sold asset's reference price, the pool at its `reserveUsd`.
 */
export function checkPoolDepth(swap: Swap, sellPrice: PriceReading | undefined, pools: readonly PoolLiquidity[], options: MarketCheckOptions, action = 0): Finding {
  const o = validOptions(options);
  const base = { action: String(action), sell: swap.sell.mint, buy: swap.buy.mint, maxPoolImpactBps: String(o.maxPoolImpactBps) };
  const a = mintKey(swap.sell.mint), b = mintKey(swap.buy.mint);
  const pair = pools.filter((p) => (p.baseMint === a && p.quoteMint === b) || (p.baseMint === b && p.quoteMint === a));
  const srcs = [...(sellPrice ? behind(sellPrice) : []), ...pair.map((p) => poolReading(p, o))];
  const bad = unusable(sellPrice, o);
  if (bad) return unavailable("market.poolDepth", "Reference price is unavailable or stale", { ...base, reason: bad }, srcs);
  const fresh = pair.filter((p) => !poolReading(p, o).stale);
  if (fresh.length === 0) {
    return unavailable("market.poolDepth", pair.length ? "Pool depth is stale" : "No pool depth is known for this pair",
      { ...base, reason: pair.length ? "stale" : "noPool" }, srcs);
  }
  const deepest = fresh.reduce((best, p) => (cmp(parseDec(p.reserveUsd, "reserveUsd"), parseDec(best.reserveUsd, "reserveUsd")) > 0 ? p : best));
  const reserve = parseDec(deepest.reserveUsd, "reserveUsd");
  if (isZero(reserve)) return unavailable("market.poolDepth", "Pool depth is zero", { ...base, reason: "zero", pool: deepest.pool }, srcs);
  const trade = mul(parseDec(swap.sellAmount, "sellAmount"), parseDec(sellPrice!.value));
  const [t, r] = align(trade, reserve);
  const high = t * 10_000n > BigInt(o.maxPoolImpactBps) * r;
  const share = ratio({ digits: t * 100n, scale: 0 }, { digits: r, scale: 0 }, 4, "up");
  return finding("market.poolDepth", high ? "review" : "pass",
    high ? "The trade is a large share of the pool" : "Pool depth is far above the trade",
    { ...base, pool: deepest.pool, dex: deepest.dex, reserveUsd: deepest.reserveUsd, tradeUsd: render(trade, 2, "up"), tradeSharePct: share },
    srcs, undefined);
}

/**
 * Disagreement between market providers on the prices the proposal relies on. Review when the widest gap is above
 * `maxProviderSpreadBps`, or when no two fresh providers could be compared.
 */
export function checkProviderSpread(prices: readonly { label: string; reading: PriceReading | undefined }[], options: MarketCheckOptions, action = 0): Finding {
  const o = validOptions(options);
  const srcs = prices.flatMap((p) => (p.reading ? behind(p.reading) : []));
  const base = { action: String(action), maxProviderSpreadBps: String(o.maxProviderSpreadBps) };
  const gaps: { label: string; bps: number | null }[] = prices.map((p) => {
    const d = p.reading && "disagreement" in p.reading ? p.reading.disagreement : undefined;
    return { label: p.label, bps: d && d.bps !== null && d.bps !== undefined ? d.bps : null };
  });
  const unknown = gaps.filter((g) => g.bps === null).map((g) => g.label);
  const known = gaps.filter((g): g is { label: string; bps: number } => g.bps !== null);
  const widest = known.reduce((m, g) => Math.max(m, g.bps), 0);
  const inputs = { ...base, gapsBps: JSON.stringify(Object.fromEntries(gaps.map((g) => [g.label, g.bps === null ? "unknown" : String(g.bps)]))),
    widestBps: String(widest) };
  if (known.length > 0 && widest > o.maxProviderSpreadBps) {
    return finding("market.providerSpread", "review", "Market providers disagree on the price", inputs, srcs, "PROVIDER_SPREAD_HIGH");
  }
  if (unknown.length > 0) {
    return unavailable("market.providerSpread", "Providers could not be compared", { ...inputs, uncompared: JSON.stringify(unknown) }, srcs);
  }
  return finding("market.providerSpread", "pass", "Market providers agree on the price", inputs, srcs);
}

export interface MarketInputs extends MarketCheckOptions {
  actions: readonly DecodedAction[];
  /** Reference prices keyed by mint ("SOL" for the native asset). */
  prices: Record<string, PriceReading>;
  /** Reference prices for perp markets, keyed by the action's `market`. */
  perpReferences?: Record<string, PriceReading>;
  pools?: readonly PoolLiquidity[];
}

/**
 * Every market check for a proposal's swaps and perp orders. Pure: no network, clock, keys or storage. A proposal with
 * neither returns no findings.
 */
export function checkMarket(input: MarketInputs): Finding[] {
  const out: Finding[] = [];
  input.actions.forEach((action, i) => {
    if (action.kind === "swap") {
      const sell = input.prices[action.sell.mint], buy = input.prices[action.buy.mint];
      out.push(checkSwapMinimum(action, input.prices, input, i));
      out.push(checkPoolDepth(action, sell, input.pools ?? [], input, i));
      out.push(checkProviderSpread([{ label: label(action.sell), reading: sell }, { label: label(action.buy), reading: buy }], input, i));
    } else if (action.kind === "perp.open" || action.kind === "perp.close") {
      const ref = input.perpReferences?.[action.market];
      out.push(checkPerpLimit(action, ref, input, i));
      out.push(checkProviderSpread([{ label: action.market, reading: ref }], input, i));
    }
  });
  return out;
}

function label(asset: AssetRef): string {
  return asset.symbol ?? asset.mint;
}
