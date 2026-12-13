/**
 * The venue table: which venue can be chosen, its status word and reason, and its facts.
 * Status words come from `VenueStatus` (the registry's flags), never from a venue's own claim.
 */
import type { Exact, PerpMarket, VenueCapabilities, VenueId, VenueStatus } from "@opensquadron/contracts";
import { decimalParts, percent, MINUS } from "@opensquadron/ui-web";
import { compare, divide } from "@opensquadron/risk";
import { PERCOLATOR_MARKETS_CLOSED } from "@opensquadron/venue-percolator";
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

/** The venues the planner can build an open at. Jupiter Perps is the default choice. */
export const PLANNABLE: readonly VenueId[] = ["jupiter", "phoenix"];
export const DEFAULT_VENUE: VenueId = "jupiter";

/** Short names inside sentences ("Open a short SOL position on Phoenix"). */
export const VENUE_SHORT: Record<VenueId, string> = { jupiter: "Jupiter", phoenix: "Phoenix", percolator: "Percolator" };

export type StatusWord = "ready" | "needsSetup" | "updateAccess" | "dataOnly" | "noClosePath" | "notInApp" | "marketsClosed" |
  "unread" | "registered" | "unverified" | "disagreement" | "paused";

/**
 * An adapter folds a failed read into its reasons (venue-phoenix `status`, venue-jupiter `status`): an RPC
 * failure, or two endpoints that did not return the same bytes (src/data/live/verified.ts). Nothing was learnt.
 */
const READ_FAILED = /^(?:RPC (?:endpoints unavailable|rate limited|HTTP \d+|endpoint \S+ is behind)|Stop: independent RPC endpoints did not match|Verification endpoints changed|Verified account)/;

/** The registry's answer for a venue this app registers no adapter for (packages/venues registry.ts). */
const NOT_REGISTERED = /: venue adapter is not registered$/;

/**
 * Reasons a member clears by registering the vault with the venue: Phoenix's own status
 * (packages/venue-phoenix builders.ts `status`) and the registry's onboarding line (packages/venues registry.ts).
 */
const MISSING = "Vault Phoenix trader account is not onboarded";
const RESTRICTED = "Vault Phoenix trader account lacks required trading capabilities";
const ONBOARDING = "Vault onboarding is required";
const ONBOARDING_REASONS = new Set([MISSING, ONBOARDING]);

/**
 * Ready only when the registry says tradable. A venue that cannot close never looks ready. A venue the
 * app has no adapter for says so: its status describes this app, not the venue.
 */
export function statusWord(s: VenueStatus): StatusWord {
  if (s.reasons.some((r) => NOT_REGISTERED.test(r))) return "notInApp";
  // Percolator's own status: every market the app reads is settled (exact reason from the package).
  if (s.reasons.includes(PERCOLATOR_MARKETS_CLOSED)) return "marketsClosed";
  if (s.ok && s.tradable && s.closePath) return "ready";
  if (s.reasons.some((r) => READ_FAILED.test(r))) return "unread";
  if (s.ok && s.closePath && s.onboarded === false && s.reasons.length > 0 && s.reasons.every((r) => ONBOARDING_REASONS.has(r))) return "needsSetup";
  if (!s.closePath && s.onboarded !== false) return "noClosePath";
  return "dataOnly";
}

/** The reason under a status word. Venue facts come from mainnet proof (proof/ven07.json, proof/gates/p1.json). */
export function statusText(word: StatusWord, venue?: VenueId): { text: string; why: string | null } {
  if (word === "registered") return { text: "Registered", why: "Vault 0 is set up. The SOL market is unavailable." };
  if (word === "unverified") return { text: "Trading unavailable", why: "This build lacks verified Phoenix trading support. Check for an updated app." };
  if (word === "disagreement") return { text: "Check account", why: "The Phoenix account checks disagree. Refresh before continuing." };
  if (word === "paused") return { text: "Unavailable", why: "Check the SOL market and close availability before setting up Phoenix." };
  if (word === "updateAccess") return { text: "Access required", why: "Vault 0 already has a Phoenix trader. Its trading permissions need an update." };
  if (word === "ready") return { text: W.ready, why: null };
  if (word === "notInApp") return { text: W.notInApp, why: W.whyNotInApp };
  if (word === "unread") return { text: W.unread, why: W.whyUnread };
  if (word === "needsSetup") return { text: W.needsSetup, why: W.whyNeedsSetup };
  if (word === "marketsClosed") return { text: W.marketsClosed, why: W.whyMarketsClosed };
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
  /** The planner can open here now: a plannable venue, ready, with an active SOL market. */
  choosable: boolean;
  /** The venue the planner plans on. */
  selected: boolean;
}

/** Never display BTC or ETH terms in a SOL planning row when the SOL book is missing. */
export function marketFor(markets: readonly PerpMarket[], venue: VenueId): PerpMarket | null {
  const own = markets.filter((m) => m.venue === venue);
  return own.find((m) => m.symbol === "SOL") ?? (PLANNABLE.includes(venue) ? null : own[0] ?? null);
}

/** `unread`: venues whose status or market read failed; they say so instead of a status from missing data. */
export function venueRows(
  markets: readonly PerpMarket[], statuses: Partial<Record<VenueId, VenueStatus>>, selected: VenueId = DEFAULT_VENUE, unread: readonly VenueId[] = [],
): VenueRow[] {
  return VENUE_ORDER.map((venue) => {
    const status = statuses[venue] ?? null;
    const word = unread.includes(venue) ? "unread" : status ? statusWord(status) : null;
    const market = marketFor(markets, venue);
    const choosable = PLANNABLE.includes(venue) && word === "ready" && market !== null && market.symbol === "SOL" && market.active && !market.mark.stale;
    return {
      venue, name: VENUE_NAMES[venue], market, status, word,
      experimental: VENUE_CAPABILITIES[venue].maturity === "experimental",
      choosable,
      selected: venue === selected && choosable,
    };
  });
}

/** Require agreement between the finalized account and the current vault-scoped registry.
 * A missing trade proof, market outage or cached data after a read error cannot authorize setup. */
export function registrationRow(row: VenueRow, state: "ready" | "missing" | "restricted" | undefined, failed: boolean): VenueRow {
  if (row.venue !== "phoenix") return row;
  const { status, market } = row;
  const resolve = (): StatusWord | null => {
    if (failed || row.word === "unread") return "unread";
    if (row.word === "notInApp") return row.word;
    if (status?.reasons.some(r => r.startsWith("G-X1b "))) return "unverified";
    if (!status || !state) return null;
    if (!status.ok || !status.closePath || !market?.active || market.symbol !== "SOL" || market.mark.stale)
      return state === "ready" ? "registered" : "paused";
    if (state === "ready") return row.choosable && status.onboarded === true ? "ready" : "disagreement";
    const expected = state === "restricted" ? RESTRICTED : MISSING;
    if (status.tradable || status.onboarded !== false || !status.reasons.includes(expected) ||
        !status.reasons.every(r => r === expected || r === ONBOARDING)) return "disagreement";
    return state === "restricted" ? "updateAccess" : "needsSetup";
  };
  const word = resolve();
  return { ...row, word, choosable: word === "ready", selected: row.selected && word === "ready" };
}
