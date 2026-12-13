import type { AssetRef, DecodedAction, Exact } from "@opensquadron/contracts";
import { MINUS, NBSP, tokenAmount, tokenPlaces, usd } from "@opensquadron/ui-web";
import { assetName, positive } from "../../data/market/prices.ts";

export type Order = Extract<DecodedAction, { kind: "perp.open" | "perp.close" }>;
export type Movement = Extract<DecodedAction, { kind: "perp.collateral" }>;
export const isOrder = (a: DecodedAction): a is Order => a.kind === "perp.open" || a.kind === "perp.close";
export const isMovement = (a: DecodedAction): a is Movement => a.kind === "perp.collateral";
export const baseSymbol = (market: string) => market.replace(/-PERP$/, "");

/** Keep the usual currency and token formats, with every significant digit of a smaller unit. */
const places = (value: Exact) => value.split(".")[1]?.replace(/0+$/, "").length ?? 0;
export function exactUsd(value: Exact): string {
  return places(value) > 2 ? "$" + value : usd(value, "halfEven");
}

export function exactUnits(value: Exact, unit: string, decimals: number, signed = false): string {
  if (places(value) <= tokenPlaces(unit, decimals)) {
    return tokenAmount(value, unit, decimals, "halfEven", signed ? "always" : "negative");
  }
  return (signed && !value.startsWith("-") ? "+" : "") + value.replace(/^-/, MINUS) + NBSP + unit;
}

export function fundingTerm({ asset, amount }: { asset: AssetRef; amount: Exact }) {
  return exactUnits(amount, assetName(asset), asset.decimals);
}

export function sizeTerms(order: Order) {
  return {
    base: positive(order.sizeBase) ? exactUnits(order.sizeBase, baseSymbol(order.market), 9) : undefined,
    notional: positive(order.sizeUsd) ? exactUsd(order.sizeUsd) + " notional" : undefined,
  };
}

/** Registration and collateral steps can accompany an order. Their amounts aren't order sizes.
 * Keep deposits and withdrawals as instructions. Multiple calls can move the same principal. */
export function venueTerms(actions: readonly DecodedAction[]) {
  const orders = actions.filter(isOrder);
  const movements = actions.filter(isMovement);
  const other = actions.filter(a => !isOrder(a) && !isMovement(a) && a.kind !== "compute.budget"
    && a.kind !== "memo" && a.kind !== "token.account.create" && a.kind !== "perp.account");
  const order = orders[0];
  const mixed = !!other.length || !!order && actions.some(a => (isMovement(a) || a.kind === "perp.account")
    && (a.account !== order.account || a.venue !== order.venue));
  const heading = orders.length && (mixed || orders.length > 1)
    ? orders.length + (orders.length === 1 ? " position order" : " position orders") + (mixed ? " and other actions" : "")
    : !orders.length && movements.length && (mixed || movements.length > 1)
      ? movements.length + (movements.length === 1 ? " collateral instruction" : " collateral instructions") + (mixed ? " and other actions" : "")
      : undefined;
  return { orders, movements, mixed, heading };
}
