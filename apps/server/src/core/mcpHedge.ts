import { PerpQuoteSchema } from "@opensquadron/contracts";
import type { Exact, HedgeRequest, PerpPosition, PerpQuote } from "@opensquadron/contracts";
import type { HedgeBand, HedgePoint, HedgeSimulation, SimulateHedgeInput } from "@opensquadron/contracts/agentic";
import { HostToolRefusal } from "@opensquadron/mcp";
import { abs, add, calculateHedgeNotional, compare, divide, fromRaw, multiply, negate, subtract, toRaw } from "@opensquadron/risk";
import { requireCurrent } from "./mcpRead.ts";
import type { Valuation } from "./mcpRead.ts";

export type HedgeQuotes = {
  now(): number;
  quote(request: HedgeRequest): Promise<PerpQuote>;
};

/** A quoted fee is useful only for the exact market, side, size and margin requested. */
export async function currentQuote(reader: HedgeQuotes, request: HedgeRequest) {
  try {
    const q = PerpQuoteSchema.parse(await reader.quote(request));
    requireCurrent({ observedAt: q.observedAt, stale: false }, reader.now());
    if (q.venue !== "jupiter" || q.request.symbol !== request.symbol || q.request.side !== request.side
      || q.request.maxSlippageBps !== request.maxSlippageBps
      || compare(q.request.notionalUsd, request.notionalUsd) !== 0 || compare(q.request.collateralUsd, request.collateralUsd) !== 0
      || compare(q.feeUsd, "0") < 0 || compare(q.sizeBase, "0") <= 0 || compare(q.expectedPrice, "0") <= 0
      || compare(q.limitPrice, "0") <= 0) throw new HostToolRefusal("unavailableQuote");
    return q;
  } catch (error) {
    if (error instanceof HostToolRefusal) throw error;
    throw new HostToolRefusal("unavailableQuote");
  }
}

function point(spotUsd: Exact, perpUsd: Exact, band?: HedgeBand): HedgePoint {
  const pct = multiply(negate(perpUsd), "100");
  // Compare the ratio before rounding it for display.
  const below = band && compare(pct, multiply(spotUsd, String(band.min))) < 0;
  const above = band && compare(pct, multiply(spotUsd, String(band.max))) > 0;
  const hedgePct = divide(pct, spotUsd, { places: 8, rounding: below ? "floor" : above ? "ceil" : "halfEven" });
  return { spotUsd, perpUsd, netUsd: add(spotUsd, perpUsd), hedgePct, ...(band && { inBand: !below && !above }) };
}

/** Jupiter prices a full close with the live position. Never prorate the fee of another order. */
function closeFee(legs: PerpPosition[], amount: Exact) {
  const leg = legs.length === 1 ? legs[0] : undefined;
  if (!leg || leg.closeFeeUsd === undefined || compare(leg.closeFeeUsd, "0") < 0 || compare(leg.notionalUsd, amount) !== 0) {
    throw new HostToolRefusal("unavailableQuote");
  }
  return leg.closeFeeUsd;
}

export async function simulateHedge(reader: HedgeQuotes, view: Valuation, input: SimulateHedgeInput): Promise<HedgeSimulation> {
  if (input.venue && input.venue !== "jupiter") throw new HostToolRefusal("unsupportedVenue");
  const { symbol, targetHedgePct } = input;
  if (targetHedgePct.length > 48 || compare(targetHedgePct, "0") < 0 || compare(targetHedgePct, "100") > 0) {
    throw new HostToolRefusal("invalidDraft");
  }
  const exposure = view.risk.exposure.find(line => line.asset === symbol);
  if (!exposure || compare(exposure.spotUsd, "0") <= 0) throw new HostToolRefusal("noExposure");
  const { spotUsd, perpUsd } = exposure;
  const legs = view.positions.filter(p => p.symbol === symbol);
  if (legs.some(p => p.side !== "short" || p.venue !== "jupiter" || p.pending?.state === "pending" || p.pending?.state === "refundPending")) {
    throw new HostToolRefusal("unavailableQuote");
  }
  const desired = negate(calculateHedgeNotional(spotUsd, targetHedgePct));
  const delta = subtract(desired, perpUsd);
  if (compare(delta, "0") === 0) throw new HostToolRefusal("noAdjustment");
  let notionalUsd: Exact;
  try {
    // A simulation sizes to Jupiter's USD6 tick. Report the actual result after rounding toward zero.
    notionalUsd = fromRaw(toRaw(abs(delta), 6, "floor"), 6);
  } catch { throw new HostToolRefusal("unavailableQuote"); }
  if (notionalUsd === "0") throw new HostToolRefusal("noAdjustment");
  const op = compare(delta, "0") < 0 ? "open" : "close";
  // Exposure simulation only. Use fully collateralized size for the fee lookup. No order is built.
  const feeUsd = op === "close" ? closeFee(legs, notionalUsd) : (await currentQuote(reader, {
    symbol, side: "short", notionalUsd, collateralUsd: notionalUsd, maxSlippageBps: 0,
  })).feeUsd;
  const band = view.policy?.hedgeBandPct.find(b => b.symbol === symbol);
  requireCurrent({ observedAt: view.observedAt, stale: false }, reader.now());
  return {
    symbol, venue: "jupiter", side: "short", op, notionalUsd, feeUsd,
    ...(band && { band: { min: band.min, max: band.max } }),
    before: point(spotUsd, perpUsd, band),
    after: point(spotUsd, op === "open" ? subtract(perpUsd, notionalUsd) : add(perpUsd, notionalUsd), band),
  };
}
