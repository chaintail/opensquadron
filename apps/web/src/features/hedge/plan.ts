/**
 * The planner's figures. Every money figure comes from `@opensquadron/risk`; this file chooses the
 * inputs, names each rounding at its call site and never holds money in a JavaScript number.
 *
 * Sizing, step for step (limits from docs/video/demo-ledger.md, "Basis"):
 * 1. exposure = SOL held x SOL price;
 * 2. `calculateHedgeNotional(exposure, ratio)` gives the theoretical short;
 * 3. the short is sized in steps of 0.01 SOL at the venue mark (half-even), notional = size x mark,
 *    rounded half-even to the venue's USD unit (6 places): marks carry up to 8 places and the
 *    venue's quote and builder refuse a USD amount finer than its unit;
 * 4. `planHedge` builds the contract `HedgeRequest` at the chosen target leverage (cap 3.0x);
 * 5. collateral is rounded up to the next 0.50 USDC, so leverage only falls;
 * 6. carry, stress and leverage come from `calculateCarry`, `calculateStress` and `calculateLeverage`.
 */
import type { Exact, ExposureLine, HedgeRequest, PerpMarket, PerpQuote, Reading, VenueCapabilities, VenueId } from "@opensquadron/contracts";
import {
  add, abs, calculateCarry, calculateHedgeNotional, calculateLeverage, calculateStress, compare, divide,
  liquidationDistancePct, multiply, planHedge, subtract,
} from "@opensquadron/risk";

/** Limits of the basis table in docs/video/demo-ledger.md. */
export const LIMITS = {
  /** Short size step: 0.01 SOL. */
  sizePlaces: 2,
  /** USD places the venue accepts for a notional (its USD unit is 10^-6). */
  notionalPlaces: 6,
  /** Collateral is notional over leverage, rounded up to this many USD. */
  collateralStepUsd: "0.5",
  /** USD places of the planned collateral before the step. */
  collateralPlaces: 2,
  /** Squadron leverage cap. */
  leverageCap: "3",
  /** Leverage stepper step. */
  leverageStep: "0.5",
  /** Price band of the open request. */
  maxSlippageBps: 50,
  /** Carry horizon shown, in days. */
  carryDays: "365",
} as const;

export const SCENARIO_MOVES = [-50, -40, -30, -20, -10, 0, 10, 20, 30, 40, 50] as const;

export interface PlanInput {
  /** SOL the vaults hold, or the what-if amount. */
  heldSol: Exact;
  /** SOL spot price. */
  price: Exact;
  /** The current SOL exposure line, when the squadron has one. */
  exposure: ExposureLine | null;
  navUsd: Exact;
  /** 0 to 100. */
  ratioPct: number;
  /** Target leverage. */
  leverage: Exact;
  market: PerpMarket;
  carryModel: VenueCapabilities["carryModel"];
  /** -50 to 50. */
  movePct: number;
}

export interface ScenarioCell {
  move: number;
  hedgedUsd: Exact;
  unhedgedUsd: Exact;
}

export interface Plan {
  exposureUsd: Exact;
  /** `calculateHedgeNotional` before the size step. */
  theoreticalUsd: Exact;
  sizeSol: Exact;
  notionalUsd: Exact;
  /** Null when the size is zero: nothing to propose. */
  request: HedgeRequest | null;
  collateralUsd: Exact;
  leverage: Exact | null;
  carryYearUsd: Reading<Exact> | null;
  nowSol: Exact;
  afterSol: Exact;
  scenarios: ScenarioCell[];
  atMove: ScenarioCell;
}

const ZERO = "0";

/** The current line with spot replaced by `heldSol x price`, so a what-if amount flows through. */
export function exposureNow(input: Pick<PlanInput, "heldSol" | "price" | "exposure">): ExposureLine {
  const spotUsd = multiply(input.heldSol, input.price);
  const perpUsd = input.exposure?.perpUsd ?? ZERO;
  return {
    asset: "SOL", spotUsd, perpUsd, netUsd: add(spotUsd, perpUsd), grossUsd: add(abs(spotUsd), abs(perpUsd)),
    navSharePct: input.exposure?.navSharePct ?? ZERO,
  };
}

/** The line after the planned short fills. */
export function exposureAfter(now: ExposureLine, notionalUsd: Exact): ExposureLine {
  return {
    ...now,
    perpUsd: subtract(now.perpUsd, notionalUsd),
    netUsd: subtract(now.netUsd, notionalUsd),
    grossUsd: add(now.grossUsd, notionalUsd),
  };
}

/** Rounds collateral up to the next step. */
export function stepCollateral(collateralUsd: Exact, step: Exact = LIMITS.collateralStepUsd): Exact {
  return multiply(divide(collateralUsd, step, { places: 0, rounding: "ceil" }), step);
}

/** The highest leverage the stepper offers: the squadron cap or the market's, whichever is lower. */
export function leverageCeiling(market: PerpMarket): Exact {
  return compare(market.maxLeverage, LIMITS.leverageCap) < 0 ? market.maxLeverage : LIMITS.leverageCap;
}

export function stepLeverage(current: Exact, direction: 1 | -1, market: PerpMarket): Exact {
  const next = direction > 0 ? add(current, LIMITS.leverageStep) : subtract(current, LIMITS.leverageStep);
  const top = leverageCeiling(market);
  if (compare(next, top) > 0) return top;
  if (compare(next, LIMITS.leverageStep) < 0) return LIMITS.leverageStep;
  return next;
}

export function computePlan(input: PlanInput): Plan {
  const now = exposureNow(input);
  const mark = input.market.mark.value;
  const exposureUsd = now.spotUsd;
  const ratio = String(input.ratioPct);
  const theoreticalUsd = calculateHedgeNotional(exposureUsd, ratio);
  const sizeSol = divide(theoreticalUsd, mark, { places: LIMITS.sizePlaces, rounding: "halfEven" });
  const notionalUsd = divide(multiply(sizeSol, mark), "1", { places: LIMITS.notionalPlaces, rounding: "halfEven" });
  let request: HedgeRequest | null = null;
  let collateralUsd = ZERO;
  let leverage: Exact | null = null;
  let carryYearUsd: Reading<Exact> | null = null;
  // An inactive market (paused, or a stale price) gets no request: the planner shows the exposure and no order.
  if (compare(sizeSol, ZERO) > 0 && input.market.active) {
    const planned = planHedge(notionalUsd, "100", input.leverage, input.market, LIMITS.maxSlippageBps, LIMITS.collateralPlaces);
    collateralUsd = stepCollateral(planned.collateralUsd);
    request = { ...planned, collateralUsd };
    leverage = calculateLeverage(notionalUsd, collateralUsd, { places: 2, rounding: "halfEven" });
    carryYearUsd = calculateCarry(notionalUsd, input.market.carryAprPct, LIMITS.carryDays, "short", input.carryModel, { places: 2, rounding: "halfEven" });
  }
  return { exposureUsd, theoreticalUsd, sizeSol, notionalUsd, request, collateralUsd, leverage, carryYearUsd, ...outcome(input, now, notionalUsd) };
}

/** Remaining exposure and stress once a short of `notionalUsd` fills. */
function outcome(input: PlanInput, now: ExposureLine, notionalUsd: Exact): Pick<Plan, "nowSol" | "afterSol" | "scenarios" | "atMove"> {
  const after = exposureAfter(now, notionalUsd);
  const solOf = (usd: Exact) => divide(usd, input.price, { places: 4, rounding: "halfEven" });
  const scenarios = stress(input.navUsd, now, after, SCENARIO_MOVES);
  const atMove = stress(input.navUsd, now, after, [input.movePct])[0]!;
  return { nowSol: solOf(now.netUsd), afterSol: solOf(after.netUsd), scenarios, atMove };
}

/**
 * The plan at the size the order fills. The request and its collateral stay the ones quoted; the
 * notional (size x mark), leverage, carry, remaining exposure and stress follow the size.
 */
export function planAtSize(input: PlanInput, plan: Plan, sizeSol: Exact): Plan {
  if (plan.request === null || compare(sizeSol, plan.sizeSol) === 0) return plan;
  const now = exposureNow(input);
  const notionalUsd = divide(multiply(sizeSol, input.market.mark.value), "1", { places: LIMITS.notionalPlaces, rounding: "halfEven" });
  return {
    ...plan,
    sizeSol,
    notionalUsd,
    leverage: calculateLeverage(notionalUsd, plan.collateralUsd, { places: 2, rounding: "halfEven" }),
    carryYearUsd: calculateCarry(notionalUsd, input.market.carryAprPct, LIMITS.carryDays, "short", input.carryModel, { places: 2, rounding: "halfEven" }),
    ...outcome(input, now, notionalUsd),
  };
}

/**
 * The figures the result panel shows. Phoenix fills whole 0.01 SOL lots, so once a current Phoenix
 * quote is in, every figure follows the quote's size; while it loads, and on any other venue, the plan.
 */
export function shownPlan(args: { venue: VenueId; input: PlanInput | null; plan: Plan | null; quote: PerpQuote | undefined; quoteFresh: boolean }): Plan | null {
  const { venue, input, plan, quote, quoteFresh } = args;
  if (venue !== "phoenix" || !input || !plan || !quoteFresh || quote?.venue !== "phoenix") return plan;
  return planAtSize(input, plan, quote.sizeBase);
}

function stress(navUsd: Exact, now: ExposureLine, after: ExposureLine, moves: readonly number[]): ScenarioCell[] {
  const scenarios = moves.map((m) => ({ scenario: `SOL ${m}`, moves: { SOL: String(m) } }));
  const hedged = calculateStress(navUsd, [after], scenarios);
  const unhedged = calculateStress(navUsd, [now], scenarios);
  return moves.map((move, i) => ({ move, hedgedUsd: hedged[i]!.changeUsd, unhedgedUsd: unhedged[i]!.changeUsd }));
}

/** Liquidation figures from the venue's quote: the price and its distance from the mark. */
export function liquidationOf(quote: PerpQuote, mark: Exact): { price: Exact; distancePct: Exact } {
  const distancePct = liquidationDistancePct({ side: "short", markPrice: mark, liquidationPrice: quote.liquidationPrice }, { places: 1, rounding: "halfEven" });
  return { price: quote.liquidationPrice, distancePct };
}

/** True when two requests ask for the same trade. */
export function sameRequest(a: HedgeRequest | null, b: HedgeRequest | null): boolean {
  if (a === null || b === null) return a === b;
  return a.symbol === b.symbol && a.side === b.side && a.maxSlippageBps === b.maxSlippageBps &&
    compare(a.notionalUsd, b.notionalUsd) === 0 && compare(a.collateralUsd, b.collateralUsd) === 0;
}
