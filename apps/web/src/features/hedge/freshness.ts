import type { PerpMarket, Reading } from "@opensquadron/contracts";
import { priceAge } from "../../data/market/prices.ts";
import { compare } from "@opensquadron/risk";

export const FRESH_MS = 60_000;

export function usable(reading: Reading<string>, now: number) {
  return !priceAge(reading, now, FRESH_MS).old;
}

export function hasCarry(market: PerpMarket, now: number) {
  const r = market.carryAprPct;
  // The chain-only Phoenix reader has no funding history and returns a zero fallback.
  return usable(market.mark, now) && usable(r, now) &&
    !(market.venue === "phoenix" && r.source === "chain" && compare(r.value, "0") === 0);
}
