import type {
  Exact, ExposureLine, HedgeRequest, PerpMarket, PerpPosition, Reading, StressRow, VenueCapabilities,
} from "@opensquadron/contracts";
import { abs, add, compare, divide, multiply, negate, normalize, subtract, sum } from "../exact/index.ts";

type Precision = { places: number; rounding: "towardZero" | "awayFromZero" | "floor" | "ceil" | "halfEven" };
const reportingPrecision = { places: 8, rounding: "halfEven" } as const;

function nonnegative(value: Exact, name: string): void {
  if (compare(value, "0") < 0) throw new RangeError(`${name} cannot be negative`);
}

function positive(value: Exact, name: string): void {
  if (compare(value, "0") <= 0) throw new RangeError(`${name} must be positive`);
}

function checkSide(side: PerpPosition["side"]): void {
  if (side !== "long" && side !== "short") throw new TypeError("Invalid position side");
}

/** Short notional against the supplied positive USD return sensitivity; percentages use 100 = full. */
export function calculateHedgeNotional(exposureUsd: Exact, ratioPct: Exact): Exact {
  nonnegative(exposureUsd, "Exposure");
  nonnegative(ratioPct, "Hedge ratio");
  if (compare(ratioPct, "100") > 0) throw new RangeError("Hedge ratio cannot exceed 100 percent");
  return multiply(multiply(exposureUsd, ratioPct), "0.01");
}

/** Rounds required collateral upward in USD at the caller's declared decimal precision. */
export function calculateCollateral(notionalUsd: Exact, leverage: Exact, places: number): Exact {
  nonnegative(notionalUsd, "Notional");
  positive(leverage, "Leverage");
  return divide(notionalUsd, leverage, { places, rounding: "ceil" });
}

/** Notional / current equity. Supply aggregate notional and equity for a shared-margin account. */
export function calculateLeverage(
  notionalUsd: Exact, equityUsd: Exact, options: Precision = reportingPrecision,
): Exact {
  nonnegative(notionalUsd, "Notional");
  positive(equityUsd, "Equity");
  return divide(notionalUsd, equityUsd, options);
}

/**
 * Builds a proposed short request, not a filled position or a venue quote. Minimum collateral can
 * lower effective leverage. Fees and venue-specific collateral conversions belong to the quote.
 */
export function planHedge(
  exposureUsd: Exact, ratioPct: Exact, leverage: Exact, market: PerpMarket,
  maxSlippageBps: number, collateralPlaces: number,
): HedgeRequest {
  if (!market.active) throw new RangeError("Market is inactive");
  positive(market.mark.value, "Market price");
  nonnegative(market.maxSizeUsd, "Maximum size");
  nonnegative(market.minCollateralUsd, "Minimum collateral");
  positive(market.maxLeverage, "Maximum leverage");
  positive(leverage, "Leverage");
  if (compare(leverage, market.maxLeverage) > 0) throw new RangeError("Leverage exceeds market maximum");
  if (!Number.isSafeInteger(maxSlippageBps) || maxSlippageBps < 0 || maxSlippageBps > 10000) {
    throw new RangeError("Slippage must be an integer between 0 and 10000 basis points");
  }
  const notionalUsd = calculateHedgeNotional(exposureUsd, ratioPct);
  if (compare(notionalUsd, market.maxSizeUsd) > 0) throw new RangeError("Notional exceeds market maximum");
  const required = calculateCollateral(notionalUsd, leverage, collateralPlaces);
  // Quantize the venue minimum upward too; otherwise it could introduce unrepresentable USD dust.
  const minimum = calculateCollateral(market.minCollateralUsd, "1", collateralPlaces);
  const collateralUsd = compare(notionalUsd, "0") === 0 ? "0"
    : compare(required, minimum) < 0 ? minimum : required;
  return { symbol: market.symbol, side: "short", notionalUsd, collateralUsd, maxSlippageBps };
}

/**
 * Adverse percentage move from the current mark to the venue's liquidation price. Zero is the
 * boundary; negative means it is already breached. This does not estimate a liquidation price.
 */
export function liquidationDistancePct(
  position: Pick<PerpPosition, "side" | "markPrice" | "liquidationPrice">,
  options: Precision = reportingPrecision,
): Exact {
  checkSide(position.side);
  positive(position.markPrice, "Mark price");
  nonnegative(position.liquidationPrice, "Liquidation price");
  const distance = position.side === "short"
    ? subtract(position.liquidationPrice, position.markPrice)
    : subtract(position.markPrice, position.liquidationPrice);
  return divide(multiply(distance, "100"), position.markPrice, options);
}

/**
 * Simple ACT/365 carry. The contract APR is signed from the short's perspective. Funding reverses
 * for longs; borrow remains a cost for either side and must arrive as a nonpositive signed APR.
 * The input reading's provenance and freshness survive on the projected USD amount.
 */
export function calculateCarry(
  notionalUsd: Exact, aprPct: Reading<Exact>, days: Exact, side: PerpPosition["side"],
  model: VenueCapabilities["carryModel"], options: Precision = reportingPrecision,
): Reading<Exact> {
  nonnegative(notionalUsd, "Notional");
  nonnegative(days, "Carry horizon");
  checkSide(side);
  if (model !== "funding" && model !== "borrow") throw new TypeError("Invalid carry model");
  const rate = normalize(aprPct.value);
  if (model === "borrow" && compare(rate, "0") > 0) {
    throw new RangeError("Borrow APR must be a signed cost");
  }
  const signedRate = model === "funding" && side === "long" ? negate(rate) : rate;
  return { ...aprPct, value: divide(multiply(multiply(notionalUsd, signedRate), days), "36500", options) };
}

/**
 * Instantaneous linear stress from current NAV, using signed net return sensitivity per asset.
 * Stablecoin depegs use the stablecoin's asset key like any other move. NAV already contains each
 * account's equity once; collateral and unrealised PnL must not be added again here.
 * This is a first-order projection without fees, carry, liquidation execution or nonlinear beta.
 */
export function calculateStress(
  navUsd: Exact, exposure: readonly ExposureLine[],
  scenarios: readonly Pick<StressRow, "scenario" | "moves">[], options: Precision = reportingPrecision,
): StressRow[] {
  positive(navUsd, "NAV");
  const assets = new Set<string>();
  for (const line of exposure) {
    if (!line.asset || assets.has(line.asset)) throw new TypeError("Stress requires unique nonempty asset keys");
    assets.add(line.asset);
    // Reject inconsistent projections rather than silently using a stale net figure.
    if (compare(add(line.spotUsd, line.perpUsd), line.netUsd) !== 0) {
      throw new RangeError(`Net exposure disagrees with its legs for ${line.asset}`);
    }
    if (compare(line.grossUsd, add(abs(line.spotUsd), abs(line.perpUsd))) < 0) {
      throw new RangeError(`Gross exposure understates its legs for ${line.asset}`);
    }
  }
  return scenarios.map(({ scenario, moves }) => {
    if (!scenario.trim()) throw new TypeError("Scenario name cannot be empty");
    const normalizedMoves = Object.fromEntries(Object.entries(moves).map(([asset, move]) => {
      if (compare(move, "-100") < 0) throw new RangeError("Asset move cannot be below minus 100 percent");
      return [asset, normalize(move)];
    }));
    const changeUsd = sum(exposure.map((line) => multiply(
      multiply(line.netUsd, Object.hasOwn(normalizedMoves, line.asset) ? normalizedMoves[line.asset]! : "0"), "0.01",
    )));
    return {
      scenario, moves: normalizedMoves, navUsd: add(navUsd, changeUsd), changeUsd,
      changePct: divide(multiply(changeUsd, "100"), navUsd, options),
    };
  });
}
