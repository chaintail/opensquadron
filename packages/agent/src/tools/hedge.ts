/**
 * Tool 4b (PLAN section 3.7 step 4): size a hedge that brings a symbol's hedge share back into its band.
 *
 * Hedge share = short perp USD / spot USD (the policy package's definition). Below the band the agent adds a
 * short of the missing notional (`@opensquadron/risk` `planHedge`); above it, it closes the part of the
 * largest short that is over the band. Each venue that is tradable and lists the market gives one option.
 */
import type { Exact, InnerPlan, PerpPosition, PerpsVenue } from "@opensquadron/contracts";
import type { AgentRunOption, Policy } from "@opensquadron/contracts/agentic";
import { evaluate } from "@opensquadron/policy";
import { abs, add, calculateHedgeNotional, checkedTreasuryTime, compare, divide, multiply, negate, normalize, planHedge, quantize, subtract, sum } from "@opensquadron/risk";
import { assetKey } from "./assess.ts";
import type { Assessment } from "./assess.ts";
import { buildEnv } from "./env.ts";
import { SHOWN_PLACES, USD_PLACES, WORK_PLACES, max, min, percent } from "./exact.ts";
import { optionId, summaryLine, usd } from "./words.ts";
import type { HedgeVenues, RefusedOption, TreasuryRead } from "./types.ts";

export interface HedgeContext {
  policy: Policy;
  assessment: Assessment;
  treasury: TreasuryRead;
  venues: HedgeVenues;
  leverage: Exact;
  slippageBps: number;
  clock?: () => number;
  maxAgeMs?: number;
}

function errorText(error: unknown): string {
  return error instanceof Error && error.message ? error.message : "failed";
}

/** The vault index whose cash can carry the collateral: the one holding the most of the cash assets. */
function cashVault(ctx: HedgeContext): { vaultIndex: number; cashUsd: Exact } {
  const stable = new Set(ctx.assessment.stableAssets);
  const byVault = new Map<number, Exact>();
  for (const b of ctx.assessment.balances) {
    if (!stable.has(assetKey(b.asset.mint))) continue;
    byVault.set(b.vaultIndex, add(byVault.get(b.vaultIndex) ?? "0", b.valueUsd!));
  }
  let best = { vaultIndex: ctx.treasury.snapshot.vaults[0]?.index ?? 0, cashUsd: "0" };
  for (const [vaultIndex, cashUsd] of byVault) {
    if (compare(cashUsd, best.cashUsd) > 0) best = { vaultIndex, cashUsd };
  }
  return best;
}

function leverageAfter(ctx: HedgeContext, addedGrossUsd: Exact): Exact {
  const gross = sum(ctx.assessment.risk.exposure.map((e) => e.grossUsd));
  return divide(add(gross, addedGrossUsd), ctx.assessment.navUsd, { places: WORK_PLACES, rounding: "ceil" });
}

/** Adverse discount of `limitPrice` relative to `referencePrice`, in bps rounded up (never below 0). */
export function adversePriceDiscountBps(limitPrice: Exact, referencePrice: Exact, side: "sell" | "buy"): Exact {
  if (compare(referencePrice, "0") <= 0) return "10000";
  if (side === "sell") {
    if (compare(limitPrice, referencePrice) >= 0) return "0";
    return divide(multiply(subtract(referencePrice, limitPrice), "10000"), referencePrice, { places: 4, rounding: "ceil" });
  }
  if (compare(limitPrice, referencePrice) <= 0) return "0";
  return divide(multiply(subtract(limitPrice, referencePrice), "10000"), referencePrice, { places: 4, rounding: "ceil" });
}

function spotPriceForSymbol(ctx: HedgeContext, symbol: string): Exact | undefined {
  const row = ctx.assessment.balances.find((b) => assetKey(b.asset.mint) === symbol && b.price !== undefined);
  return row?.price?.value;
}

type HedgeOutcome = AgentRunOption | string | { refused: RefusedOption };

/** Options that bring `symbol` back into its hedge band, one per venue that can carry the order. */
export async function sizeHedges(ctx: HedgeContext, symbol: string): Promise<{ options: AgentRunOption[]; refused: RefusedOption[]; reasons: string[] }> {
  const band = ctx.policy.hedgeBandPct.find((b) => b.symbol === symbol);
  const line = ctx.assessment.risk.exposure.find((e) => e.asset === symbol);
  if (band === undefined) return { options: [], refused: [], reasons: [`No hedge band is set for ${symbol}.`] };
  if (line === undefined || compare(line.spotUsd, "0") <= 0) return { options: [], refused: [], reasons: [`The vaults hold no ${symbol} to hedge.`] };
  const spot = line.spotUsd;
  const short = negate(line.perpUsd);
  const shareNow = percent(short, spot, "halfEven");
  const below = compare(multiply(short, "100"), multiply(spot, String(band.min))) < 0;
  const above = compare(multiply(short, "100"), multiply(spot, String(band.max))) > 0;
  if (!below && !above) return { options: [], refused: [], reasons: [`The ${symbol} hedge is inside its band.`] };
  const target = calculateHedgeNotional(spot, String(below ? band.min : band.max));
  const rule = `hedgeBand:${symbol}`;
  const options: AgentRunOption[] = [];
  const refused: RefusedOption[] = [];
  const reasons: string[] = [];
  for (const venue of ctx.venues.venues) {
    try {
      const option = below
        ? await openShort(ctx, venue, symbol, spot, short, shareNow, subtract(target, short), band)
        : await closeShort(ctx, venue, symbol, spot, short, shareNow, subtract(short, target), band);
      if (typeof option === "string") reasons.push(`${rule} on ${venue.id}: ${option}`);
      else if ("refused" in option) {
        refused.push(option.refused);
        reasons.push(`${option.refused.id}: refused by policy (${option.refused.reason})`);
      } else options.push(option);
    } catch (error) {
      reasons.push(`${rule} on ${venue.id}: ${errorText(error)}`);
    }
  }
  return { options, refused, reasons };
}

type Band = { min: number; max: number };

function checkPlan(plan: InnerPlan, vaultIndex: number): string | null {
  if (plan.vaultIndex !== vaultIndex) return `the venue built a plan for vault ${plan.vaultIndex}, not vault ${vaultIndex}`;
  if (plan.instructions.length === 0) return "the venue built an empty plan";
  return null;
}

async function openShort(
  ctx: HedgeContext, venue: PerpsVenue, symbol: string, spot: Exact, short: Exact, shareNow: Exact, deltaUsd: Exact, band: Band,
): Promise<HedgeOutcome> {
  const notional = quantize(deltaUsd, { places: USD_PLACES, rounding: "ceil" });
  if (compare(notional, "0") <= 0) return "nothing to add";
  if (!venue.capabilities.symbols.includes(symbol as never)) return `the venue does not list ${symbol}`;
  const { vaultIndex, cashUsd } = cashVault(ctx);
  const env = buildEnv(ctx.treasury.snapshot, vaultIndex);
  const status = await venue.status(ctx.venues.ctx, env.vault);
  if (!status.tradable) return `the venue is not tradable (${status.reasons.join("; ") || "no reason given"})`;
  const market = (await venue.markets(ctx.venues.ctx)).find((m) => m.symbol === symbol && m.active);
  if (market === undefined) return `no active ${symbol} market`;
  const clock = ctx.clock ?? (() => ctx.venues.ctx.now);
  if (market.venue !== venue.id || compare(market.mark.value, "0") <= 0) return "unverified market mark";
  checkedTreasuryTime(market.mark, clock(), ctx.maxAgeMs);
  const leverage = min(ctx.leverage, market.maxLeverage);
  const request = planHedge(notional, "100", leverage, market, ctx.slippageBps, USD_PLACES);
  if (compare(request.collateralUsd, cashUsd) > 0) {
    return `vault ${vaultIndex} holds ${usd(cashUsd)} USD of cash; the short needs ${usd(request.collateralUsd)} USD of collateral`;
  }
  const id = optionId("hedge", symbol, venue.id, "open");
  const leverageNow = leverageAfter(ctx, request.notionalUsd);
  if (compare(leverageNow, ctx.policy.maxLeverage) > 0) {
    const evals = evaluate(ctx.policy, {
      snapshot: ctx.treasury.snapshot,
      risk: { ...ctx.assessment.risk, leverage: leverageNow },
      stableAssets: ctx.assessment.stableAssets,
    }).filter((e) => e.rule === "leverage" && e.state === "breach");
    return {
      refused: {
        id,
        reason: `leverage ${leverageNow} exceeds policy maxLeverage ${ctx.policy.maxLeverage}`,
        evaluations: evals,
      },
    };
  }
  const quote = await venue.quote(ctx.venues.ctx, request);
  const at = clock();
  checkedTreasuryTime(market.mark, at, ctx.maxAgeMs);
  checkedTreasuryTime(quote, at, ctx.maxAgeMs);
  if (quote.venue !== venue.id || quote.request.symbol !== request.symbol || quote.request.side !== request.side
    || quote.request.maxSlippageBps !== request.maxSlippageBps || compare(quote.request.collateralUsd, request.collateralUsd) !== 0
    || compare(quote.request.notionalUsd, request.notionalUsd) !== 0 || compare(quote.feeUsd, "0") < 0
    || [quote.sizeBase, quote.expectedPrice, quote.limitPrice].some(value => compare(value, "0") <= 0)) return "unverified quote";
  const spotMark = spotPriceForSymbol(ctx, symbol);
  let executionDiscountBps = adversePriceDiscountBps(quote.limitPrice, market.mark.value, "sell");
  if (spotMark !== undefined) {
    executionDiscountBps = max(executionDiscountBps, adversePriceDiscountBps(quote.limitPrice, spotMark, "sell"));
  }
  const preDiscount = evaluate(ctx.policy, {
    snapshot: ctx.treasury.snapshot,
    risk: ctx.assessment.risk,
    stableAssets: ctx.assessment.stableAssets,
    executionDiscountBps,
  }).filter((e) => e.rule === "executionDiscount" && e.state === "breach");
  if (preDiscount.length > 0) {
    return {
      refused: {
        id,
        reason: `executionDiscount ${executionDiscountBps} bps exceeds policy maxExecutionDiscountBps ${ctx.policy.maxExecutionDiscountBps}`,
        evaluations: preDiscount,
      },
    };
  }
  const plan = await venue.buildOpen(ctx.venues.ctx, quote, env);
  const bad = checkPlan(plan, vaultIndex);
  if (bad) return bad;
  if (plan.priceBand) {
    executionDiscountBps = max(
      executionDiscountBps,
      max(
        adversePriceDiscountBps(plan.priceBand.limitPrice, plan.priceBand.referencePrice, "sell"),
        String(plan.priceBand.bandBps),
      ),
    );
  }
  for (const action of plan.actions) {
    if (action.kind === "perp.open") {
      executionDiscountBps = max(executionDiscountBps, adversePriceDiscountBps(action.limitPrice, market.mark.value, "sell"));
      if (spotMark !== undefined) {
        executionDiscountBps = max(executionDiscountBps, adversePriceDiscountBps(action.limitPrice, spotMark, "sell"));
      }
    }
  }
  const shareAfter = percent(add(short, request.notionalUsd), spot, "halfEven");
  return {
    id,
    summary: summaryLine(`Open a ${symbol} short of ${usd(request.notionalUsd)} USD on ${venue.id} with ${usd(request.collateralUsd)} USD collateral: the ${symbol} hedge goes from ${shareNow}% to ${shareAfter}% (band ${band.min}% to ${band.max}%).`),
    plan,
    effect: {
      [`hedgeBand:${symbol}`]: shareAfter,
      notionalUsd: normalize(request.notionalUsd),
      collateralUsd: normalize(request.collateralUsd),
      limitPrice: normalize(quote.limitPrice),
      feeUsd: normalize(quote.feeUsd),
      leverage: quantize(leverageNow, { places: SHOWN_PLACES, rounding: "ceil" }),
      executionDiscountBps: normalize(executionDiscountBps),
    },
  };
}

async function closeShort(
  ctx: HedgeContext, venue: PerpsVenue, symbol: string, spot: Exact, short: Exact, shareNow: Exact, excessUsd: Exact, band: Band,
): Promise<HedgeOutcome> {
  const shorts = ctx.treasury.positions
    .filter((p: PerpPosition) => p.venue === venue.id && p.symbol === symbol && p.side === "short" && compare(p.notionalUsd, "0") > 0)
    .sort((a, b) => compare(b.notionalUsd, a.notionalUsd));
  const position = shorts[0];
  if (position === undefined) return `no ${symbol} short is open here`;
  const vault = ctx.treasury.snapshot.vaults.find((v) => v.address === position.owner);
  if (vault === undefined) return "the short is not owned by a vault of this squadron";
  const fraction = min("1", divide(excessUsd, position.notionalUsd, { places: 4, rounding: "ceil" }));
  const env = buildEnv(ctx.treasury.snapshot, vault.index);
  const plan = await venue.buildClose(ctx.venues.ctx, position, fraction, ctx.slippageBps, env);
  const bad = checkPlan(plan, vault.index);
  if (bad) return bad;
  const spotMark = spotPriceForSymbol(ctx, symbol);
  let executionDiscountBps: Exact | undefined;
  if (plan.priceBand) {
    executionDiscountBps = max(
      adversePriceDiscountBps(plan.priceBand.limitPrice, plan.priceBand.referencePrice, "buy"),
      String(plan.priceBand.bandBps),
    );
  }
  for (const action of plan.actions) {
    if (action.kind === "perp.close") {
      const fromPos = adversePriceDiscountBps(action.limitPrice, position.markPrice, "buy");
      executionDiscountBps = executionDiscountBps === undefined ? fromPos : max(executionDiscountBps, fromPos);
      if (spotMark !== undefined) {
        executionDiscountBps = max(executionDiscountBps, adversePriceDiscountBps(action.limitPrice, spotMark, "buy"));
      }
    }
  }
  const finalDiscountBps = executionDiscountBps ?? String(ctx.slippageBps);
  const closedUsd = multiply(position.notionalUsd, fraction);
  const shareAfter = percent(subtract(short, closedUsd), spot, "halfEven");
  return {
    id: optionId("hedge", symbol, venue.id, "close"),
    summary: summaryLine(`Close ${percent(fraction, "1", "halfEven")}% of the ${symbol} short on ${venue.id} (${usd(closedUsd)} USD): the ${symbol} hedge goes from ${shareNow}% to ${shareAfter}% (band ${band.min}% to ${band.max}%).`),
    plan,
    effect: {
      [`hedgeBand:${symbol}`]: shareAfter,
      closeFraction: normalize(fraction),
      closeUsd: quantize(abs(closedUsd), { places: USD_PLACES, rounding: "halfEven" }),
      executionDiscountBps: normalize(finalDiscountBps),
    },
  };
}
