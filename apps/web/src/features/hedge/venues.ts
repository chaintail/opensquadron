/**
 * The venue table: which venue can be chosen, its status word and reason, and its facts.
 * Status words come from `VenueStatus` (the registry's flags), never from a venue's own claim.
 */
import type { Exact, PerpMarket, VenueCapabilities, VenueId, VenueStatus } from "@opensquadron/contracts";
import { decimalParts, percent, MINUS } from "@opensquadron/ui-web";
import { compare, divide } from "@opensquadron/risk";
import { W } from "./words.ts";

/** Table order. */
export const VENUE_ORDER: readonly VenueId[] = ["jupiter", "phoenix", "percolator"];

export const VENUE_NAMES: Record<VenueId, string> = {
  jupiter: "Jupiter Perps",
  phoenix: "Phoenix",
  percolator: "Percolator",
};

/**
 * What each adapter declares as `PerpsVenue.capabilities`. The registry does not hand capabilities to
 * the web app yet (change request to VEN-06); these mirror the adapters' declarations.
 */
export const VENUE_CAPABILITIES: Record<VenueId, Pick<VenueCapabilities, "maturity" | "settle" | "carryModel">> = {
  jupiter: { maturity: "production", settle: "keeper", carryModel: "borrow" },
  phoenix: { maturity: "production", settle: "sync", carryModel: "funding" },
  percolator: { maturity: "experimental", settle: "sync", carryModel: "funding" },
};

/** Jupiter Perps is the venue the planner proposes on. */
export const PLANNED_VENUE: VenueId = "jupiter";

export type StatusWord = "ready" | "dataOnly" | "noClosePath" | "notInApp";

/** The registry's answer for a venue this app registers no adapter for (packages/venues registry.ts). */
const NOT_REGISTERED = /: venue adapter is not registered$/;

/**
 * Ready only when the registry says tradable. A venue that cannot close never looks ready. A venue the
 * app has no adapter for says so: its status describes this app, not the venue.
 */
export function statusWord(s: VenueStatus): StatusWord {
  if (s.reasons.some((r) => NOT_REGISTERED.test(r))) return "notInApp";
  if (s.tradable && s.closePath) return "ready";
  if (!s.closePath && s.onboarded !== false) return "noClosePath";
  return "dataOnly";
}

/** The reason under a status word. Venue facts come from mainnet proof (proof/ven07.json, proof/gates/p1.json). */
export function statusText(word: StatusWord, venue?: VenueId): { text: string; why: string | null } {
  if (word === "ready") return { text: W.ready, why: null };
  if (word === "notInApp") return { text: W.notInApp, why: venue === "phoenix" ? W.whyPhoenixNotInApp : W.whyNotInApp };
  if (word === "noClosePath") return { text: W.noClosePath, why: venue === "percolator" ? W.whyPercolatorNoClose : W.whyNoClose };
  return { text: W.dataOnly, why: W.whyDataOnly };
}

/** "0.06%" from basis points. */
export function feeText(feeBps: number): string {
  return percent(divide(String(feeBps), "100", { places: 4, rounding: "halfEven" }), 2, "halfEven");
}

/** "−10.4%" or "+3.1%", signed APR. */
export function carryText(aprPct: Exact): string {
  return percent(aprPct, 1, "halfEven", "always");
}

/** "$50.00M" from a million up, "$5,000" below. */
export function capText(usdValue: Exact): string {
  if (compare(usdValue, "1000000") >= 0) {
    const p = decimalParts(divide(usdValue, "1000000", { places: 2, rounding: "floor" }), 2, "floor");
    return `${p.negative ? MINUS : ""}$${p.whole}.${p.fraction}M`;
  }
  const p = decimalParts(usdValue, 0, "floor");
  return `${p.negative ? MINUS : ""}$${p.whole}`;
}

export interface VenueRow {
  venue: VenueId;
  name: string;
  market: PerpMarket | null;
  status: VenueStatus | null;
  word: StatusWord | null;
  experimental: boolean;
  choosable: boolean;
}

/** The SOL market of a venue, or its first market when it lists no SOL market. */
export function marketFor(markets: readonly PerpMarket[], venue: VenueId): PerpMarket | null {
  const own = markets.filter((m) => m.venue === venue);
  return own.find((m) => m.symbol === "SOL") ?? own[0] ?? null;
}

export function venueRows(markets: readonly PerpMarket[], statuses: Partial<Record<VenueId, VenueStatus>>): VenueRow[] {
  return VENUE_ORDER.map((venue) => {
    const status = statuses[venue] ?? null;
    const word = status ? statusWord(status) : null;
    const market = marketFor(markets, venue);
    return {
      venue, name: VENUE_NAMES[venue], market, status, word,
      experimental: VENUE_CAPABILITIES[venue].maturity === "experimental",
      choosable: venue === PLANNED_VENUE && word === "ready" && market !== null && market.symbol === "SOL" && market.active,
    };
  });
}

