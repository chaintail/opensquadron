import type { Exact, ExposureLine, PerpPosition, ValuedBalance } from "@opensquadron/contracts";
import { abs, add, compare, fromRaw, multiply, negate, normalize, divide, sum } from "../exact/index.ts";

/**
 * Values raw units at the supplied reading; its source, timestamps, endpoint and stale bit survive.
 * Missing prices leave value unknown, including zero holdings. Existing derived figures are discarded.
 */
export function valueBalance(balance: ValuedBalance): ValuedBalance {
  const { valueUsd: _value, sharePct: _share, liquidityAdjustedUsd: _liquid, ...input } = balance;
  const amount = fromRaw(input.amount, input.asset.decimals);
  if (!input.price) return input;
  if (compare(input.price.value, "0") < 0) throw new RangeError("Asset price cannot be negative");
  return { ...input, valueUsd: multiply(amount, input.price.value) };
}

function value(balance: ValuedBalance): Exact {
  if (balance.valueUsd === undefined) throw new RangeError(`Missing valuation for ${balance.asset.mint}`);
  return normalize(balance.valueUsd);
}

/**
 * Sums valued vault assets and venue equity exactly once. Venue rows represent account equity
 * after PnL and liabilities, not position notional. Unpriced assets fail instead of understating NAV.
 */
export function calculateNav(balances: readonly ValuedBalance[]): Exact {
  return sum(balances.map(value));
}

/**
 * Beta mappings are keyed by verified mint, never display symbol. A staked-SOL row maps to
 * { asset: "SOL", beta: "1" }; beta is return sensitivity on USD value, not SOL per staking token.
 * The supplied staking-token price already includes its redemption ratio. Unmapped mints stay separate.
 *
 * Positions must describe filled holdings; pending order sizes are not holdings. Venue collateral
 * is supplied through equity balance rows, so collateral and unrealised PnL are never added again.
 * Gross sums individual absolute legs before netting, including offsetting longs and shorts.
 */
export function calculateExposure(
  balances: readonly ValuedBalance[],
  positions: readonly PerpPosition[],
  betaMap: Readonly<Record<string, { asset: string; beta: Exact }>> = {},
  options: { places: number; rounding: "towardZero" | "awayFromZero" | "floor" | "ceil" | "halfEven" } = { places: 8, rounding: "halfEven" },
): ExposureLine[] {
  const nav = calculateNav(balances);
  if (compare(nav, "0") <= 0 && (balances.length > 0 || positions.length > 0)) {
    throw new RangeError("Exposure shares require positive NAV");
  }
  const lines = new Map<string, ExposureLine>();
  function line(asset: string): ExposureLine {
    if (!asset) throw new TypeError("Exposure asset cannot be empty");
    let entry = lines.get(asset);
    if (!entry) {
      entry = { asset, spotUsd: "0", perpUsd: "0", netUsd: "0", grossUsd: "0", navSharePct: "0" };
      lines.set(asset, entry);
    }
    return entry;
  }
  for (const balance of balances) {
    const mapping = Object.hasOwn(betaMap, balance.asset.mint) ? betaMap[balance.asset.mint] : undefined;
    const beta = mapping?.beta ?? "1";
    if (compare(beta, "0") < 0) throw new RangeError("Asset beta cannot be negative");
    const amount = multiply(value(balance), beta);
    const entry = line(mapping?.asset ?? balance.asset.mint);
    entry.spotUsd = add(entry.spotUsd, amount);
    entry.grossUsd = add(entry.grossUsd, abs(amount));
  }
  for (const position of positions) {
    if (compare(position.notionalUsd, "0") < 0) throw new RangeError("Position notional cannot be negative");
    if (position.side !== "long" && position.side !== "short") throw new TypeError("Invalid position side");
    const amount = position.side === "short" ? negate(position.notionalUsd) : normalize(position.notionalUsd);
    const entry = line(position.symbol);
    entry.perpUsd = add(entry.perpUsd, amount);
    entry.grossUsd = add(entry.grossUsd, abs(amount));
  }
  return [...lines.values()].sort((a, b) => a.asset < b.asset ? -1 : a.asset > b.asset ? 1 : 0).map((entry) => {
    const netUsd = add(entry.spotUsd, entry.perpUsd);
    return { ...entry, netUsd, navSharePct: divide(multiply(netUsd, "100"), nav, options) };
  });
}
