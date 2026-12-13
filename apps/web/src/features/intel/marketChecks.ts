/** Local observations can add warnings. They never change the proposal or its decoded instructions. */
import type { AssetRef, DecodedAction, Finding, PerpMarket, PoolLiquidity } from "@opensquadron/contracts";
import { checkPerpLimit, checkPoolDepth, checkProviderSpread, checkSwapMinimum } from "@opensquadron/intel";
import type { PriceReading } from "@opensquadron/intel";
import { MAX_MINTS, comparePrice, priceKey, quote } from "../../data/market/prices.ts";
import type { ByMint, PriceCheck, Quote } from "../../data/market/prices.ts";
import { verifiedToken } from "../../data/live/tokens.ts";
import { FRESH_MS } from "./model.ts";

export type Swap = Extract<DecodedAction, { kind: "swap" }>;
export type Perp = Extract<DecodedAction, { kind: "perp.open" | "perp.close" }>;
export const isSwap = (a: DecodedAction): a is Swap => a.kind === "swap";
export const isPerp = (a: DecodedAction): a is Perp => a.kind === "perp.open" || a.kind === "perp.close";

function usableAsset(asset: AssetRef) {
  const known = verifiedToken(asset.mint);
  return priceKey(asset.mint) && (!known || known.decimals === asset.decimals);
}

export function marketKeys(actions: readonly DecodedAction[]) {
  const assets = new Map<string, AssetRef>();
  for (const swap of actions.filter(isSwap)) for (const asset of [swap.sell, swap.buy]) {
    if (usableAsset(asset)) assets.set(asset.mint, asset);
  }
  const venues = [...new Set(actions.filter(isPerp).map(a => a.venue))];
  const swap = actions.find(isSwap);
  const poolMint = swap && usableAsset(swap.buy) && usableAsset(swap.sell) ? swap.buy.mint === "SOL" ? swap.sell.mint : swap.buy.mint : "";
  return {
    assets: [...assets.values()], mints: [...assets.keys()].slice(0, MAX_MINTS),
    poolMint: priceKey(poolMint) ? poolMint : "",
    needsPerps: venues.length > 0, venue: venues.length === 1 ? venues[0] : undefined,
  };
}

interface Inputs {
  actions: readonly DecodedAction[];
  prices: ByMint<Quote>;
  markets: readonly PerpMarket[];
  pools?: readonly PoolLiquidity[];
  checks?: ByMint<PriceCheck>;
  toleranceBps: number;
  now: number;
}

export function perpReference(perp: Perp, markets: readonly PerpMarket[]) {
  const matches = markets.filter(m => m.venue === perp.venue && (m.symbol === perp.market || m.symbol + "-PERP" === perp.market));
  return matches.length === 1 && matches[0]!.active ? matches[0]!.mark : undefined;
}

function reading(raw: unknown, check: PriceCheck): PriceReading | undefined {
  const direct = quote(raw);
  if (!direct) return undefined;
  // The market check always uses the exact direct quote, even when additional providers have data.
  const readings = [direct, ...check.readings.filter(r => r.source !== direct.source)];
  return {
    ...direct, readings, disagreement: {
      bps: check.invalid && check.status !== "gap" ? null : check.bps,
      limitBps: check.limitBps, marked: check.status === "gap", compared: check.fresh.map(r => r.source),
    },
  };
}

function count(reading?: PriceReading) {
  return !reading ? 0 : "readings" in reading ? reading.readings.length : 1;
}

/** Missing input is a Review. A malformed action cannot remove another action's Stop. */
export function marketFindings({ actions, prices, markets, pools = [], checks = {}, now, toleranceBps }: Inputs) {
  const options = { toleranceBps, now, maxAgeMs: FRESH_MS };
  const out: Finding[] = [];
  actions.forEach((a, index) => {
    if (!isSwap(a) && !isPerp(a)) return;
    try {
      if (isPerp(a)) {
        const raw = perpReference(a, markets);
        const check = comparePrice(a.market, { primary: raw, maxAgeMs: FRESH_MS }, now);
        const mark = reading(raw, check);
        out.push(checkPerpLimit(a, mark, options, index));
        out.push(checkProviderSpread([{ label: a.market, reading: mark }], { ...options, maxProviderSpreadBps: check.limitBps }, index));
        return;
      }
      const { sell, buy } = a;
      if (!usableAsset(sell) || !usableAsset(buy) || sell.mint === buy.mint) throw new Error("Invalid price pair");
      const getCheck = (mint: string) => checks[mint] ?? comparePrice(mint, { primary: prices[mint], maxAgeMs: FRESH_MS }, now);
      const left = getCheck(sell.mint);
      const right = getCheck(buy.mint);
      const from = reading(prices[sell.mint], left);
      const to = reading(prices[buy.mint], right);
      const priceMap: Record<string, PriceReading> = {};
      if (from) priceMap[sell.mint] = from;
      if (to) priceMap[buy.mint] = to;
      const minimum = checkSwapMinimum(a, priceMap, options, index);
      // Explicit counts preserve identity across asymmetric coverage, including one missing side.
      const partition = { sellCount: String(count(from)), buyCount: String(count(to)) };
      out.push({ ...minimum, inputs: { ...minimum.inputs, ...partition } });
      const depth = checkPoolDepth(a, from, pools, options, index);
      out.push(depth);
      const spread = checkProviderSpread([{ label: sell.mint, reading: from }, { label: buy.mint, reading: to }],
        { ...options, maxProviderSpreadBps: Math.min(left.limitBps, right.limitBps) }, index);
      out.push({ ...spread, inputs: { ...spread.inputs, ...partition } });
    } catch {
      out.push({
        check: "market.unavailable", verdict: "review", title: "Couldn’t verify market data", code: "DATA_STALE",
        inputs: { action: String(index), reason: "invalid" }, sources: [],
      });
    }
  });
  return out;
}

function sameMeasurement(a: Finding, b: Finding) {
  return a.inputs.action === b.inputs.action && a.check === b.check &&
    a.inputs.sell === b.inputs.sell && a.inputs.buy === b.inputs.buy &&
    a.inputs.venue === b.inputs.venue && a.inputs.side === b.inputs.side && a.inputs.kind === b.inputs.kind &&
    a.inputs.market === b.inputs.market && a.inputs.limitPrice === b.inputs.limitPrice &&
    a.inputs.minBuyAmount === b.inputs.minBuyAmount && a.inputs.sellAmount === b.inputs.sellAmount &&
    a.inputs.underReferencePct === b.inputs.underReferencePct &&
    a.inputs.adversePct === b.inputs.adversePct && !b.inputs.reason;
}

/** A user's new tolerance may change the same result. A failed or unrelated read cannot erase a Stop. */
export function mergeMarketFindings(served: readonly Finding[], local: readonly Finding[]): Finding[] {
  const retained = served.filter(f => {
    if (!f.check.startsWith("market.")) return true;
    const fresh = local.find(r => r.check === f.check && r.inputs.action === f.inputs.action);
    if (!fresh) return f.verdict !== "pass";
    if (f.verdict !== "stop" || fresh.verdict === "stop") return false;
    return !(f.inputs.toleranceBps !== fresh.inputs.toleranceBps && sameMeasurement(f, fresh));
  });
  return [...local, ...retained];
}
