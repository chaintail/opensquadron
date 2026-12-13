/**
 * S19 Positions: the read model. Pure functions from contract types to what the screen draws, so the
 * rules (venue order, what exists before the keeper fills, health thresholds, signed carry) are
 * tested under `node --test`.
 *
 * Money stays an exact decimal string; arithmetic goes through `@opensquadron/risk`, formatting
 * through the kit. Rounding is named at each call.
 */
import type { Address, DecodedAction, Exact, PerpMarket, PerpPosition, ProposalView, Settlement, SquadronSnapshot, VenueId, VenueStatus } from "@opensquadron/contracts";
import { venueTotals } from "../../data/live/equity.ts";
import { priceAge } from "../../data/market/prices.ts";
import { compare, divide, multiply, negate, quantize, subtract, sum } from "@opensquadron/risk";
import { NBSP, leverage, percent, tokenAmount, usd } from "@opensquadron/ui-web";

export const VENUE_NAMES: Record<VenueId, string> = {
  jupiter: "Jupiter Perps",
  phoenix: "Phoenix",
  percolator: "Percolator",
};

/** Jupiter and Phoenix return equity divided by maintenance. The first 100% covers
 * maintenance. Apply the 50% and 20% cushion thresholds to the surplus only. */
export type HealthTone = "pass" | "review" | "stop";

export function healthTone(pct: Exact): HealthTone {
  if (compare(pct, "150") >= 0) return "pass";
  if (compare(pct, "120") >= 0) return "review";
  return "stop";
}

/** Show the actual collateral coverage ratio as a percentage. */
export function healthPercent(health: Exact): Exact {
  return multiply(health, "100");
}

export const MARK_FRESH_MS = 60_000;
export function freshReading(reading: PerpMarket["mark"], now: number) {
  return !priceAge(reading, now, MARK_FRESH_MS - 1).old;
}

/** Signed yearly carry for this position's side: positive means the position earns. */
export function carryFor(p: Pick<PerpPosition, "venue" | "symbol" | "side">, markets: readonly PerpMarket[], now = Date.now()): Exact | null {
  const m = markets.find((x) => x.venue === p.venue && x.symbol === p.symbol);
  if (!m || !freshReading(m.mark, now)) return null;
  const side = m.sides?.find((s) => s.side === p.side);
  const reading = side?.carryAprPct ?? m.carryAprPct;
  // The Phoenix chain-only adapter has no API funding history. Its zero is a fallback.
  if (!freshReading(reading, now) || (m.venue === "phoenix" && reading.source === "chain" && compare(reading.value, "0") === 0)) return null;
  if (side) return reading.value;
  // Top-level carry is signed for a short: positive means a short earns.
  return p.side === "short" ? m.carryAprPct.value : negate(m.carryAprPct.value);
}

/** How far the liquidation price is from the mark, in percent of the mark, signed. */
export function liquidationDistance(liquidation: Exact, mark: Exact): Exact | null {
  if (compare(mark, "0") <= 0 || compare(liquidation, "0") <= 0) return null;
  return multiply(divide(subtract(liquidation, mark), mark, { places: 6, rounding: "halfEven" }), "100");
}

/**
 * Which way the request behind a settlement went, from the executed proposal that touched this
 * account. Without such a proposal a pending request is read as an open: a position never shows as
 * open before the keeper fills it.
 */
export function requestDirection(account: Address, proposals: readonly ProposalView[], position?: PerpPosition): "perp.open" | "perp.close" | null {
  let best: { index: bigint; kind: "perp.open" | "perp.close" } | null = null;
  for (const p of proposals) {
    if (p.status !== "executed") continue;
    for (const a of p.actions) {
      if ((a.kind === "perp.open" || a.kind === "perp.close") && a.account === account && (!position ||
          (position.venue === a.venue && position.symbol === a.market && position.side === a.side))) {
        const i = BigInt(p.index);
        if (!best || i > best.index) best = { index: i, kind: a.kind };
      }
    }
  }
  return best?.kind ?? null;
}

export type Phase = "open" | "opening" | "closing";

export interface RowView {
  account: Address;
  venue: VenueId;
  market: string;
  side: "Short" | "Long";
  phase: Phase;
  /** The position exists on the venue (filled, or waiting on a close). */
  exists: boolean;
  settlement: Pick<Settlement, "state">;
  size: string;
  notional: string;
  notionalExact: Exact;
  entry: string | null;
  mark: string | null;
  markExact: Exact | null;
  liquidation: string | null;
  liquidationDistance: string | null;
  carry: string | null;
  /** The carry without its unit word, for the desktop cell that sets "yearly" on a second line. */
  carryPct: string | null;
  carrySign: -1 | 0 | 1;
  pnl: string | null;
  pnlExact: Exact | null;
  healthPct: Exact | null;
  healthText: string | null;
  healthTone: HealthTone | null;
  ownerLabel: string | null;
  owner: Address;
  canClose: boolean;
  key: string;
  reviewIndex: string | null;
  collateral: string | null;
  fees: string | null;
  closeFee: string | null;
  position: PerpPosition;
}

export interface Metric {
  label: "Margin equity" | "Unrealised PnL" | "Gross notional" | "Leverage";
  value: string;
  exact: Exact | null;
  signed?: boolean;
  caption: string | null;
}

export interface VenueView {
  venue: VenueId;
  name: string;
  experimental: boolean;
  gross: Exact;
  metrics: Metric[];
  rows: RowView[];
  /** The mark reading the venue's prices come from, for the source chip. */
  markReading: PerpMarket["mark"] | null;
  valuationNote: string | null;
}

const BASE_DECIMALS: Record<string, number> = { SOL: 9, BTC: 8, ETH: 8 };

const money = (v: Exact) => usd(v, "halfEven");

function capCaption(max: Exact): string {
  const parts = quantize(max, { places: 1, rounding: "floor" });
  return `cap${NBSP}${parts.includes(".") ? parts : `${parts}.0`}x`;
}

export interface BuildInput {
  now?: number;
  positionsAt?: number;
  positions: readonly PerpPosition[];
  markets: readonly PerpMarket[];
  snapshot: Pick<SquadronSnapshot, "vaults"> | null;
  proposals: readonly ProposalView[];
  /** Venues whose close path is open and that this build can close at. */
  closable: (venue: VenueId, owner: Address) => boolean;
}

export const positionKey = (p: PerpPosition) => [p.venue, p.account, p.symbol, p.side].join("/");
export function rowView(p: PerpPosition, input: BuildInput): RowView {
  // A settings change stops more votes, but a previously approved vault close can still execute.
  const active = input.proposals.find(r => (r.status === "approved" ? r.kind !== "config" || !r.stale
    : !r.stale && (r.status === "draft" || r.status === "active")) &&
    r.actions.some(a => a.kind === "perp.close" && a.account === p.account && a.venue === p.venue &&
      a.market === p.symbol && a.side === p.side));
  const settlement: Pick<Settlement, "state"> = p.pending ?? { state: "filled" };
  const dir = settlement.state === "filled" ? null : requestDirection(p.account, input.proposals, p);
  const exists = settlement.state === "filled" || dir === "perp.close";
  const phase: Phase = settlement.state === "filled" ? "open" : dir === "perp.close" ? "closing" : exists ? "open" : "opening";
  const decimals = BASE_DECIMALS[p.symbol] ?? 6;
  const now = input.now ?? Date.now();
  const market = input.markets.find(m => m.venue === p.venue && m.symbol === p.symbol);
  const seen = input.positionsAt ?? now;
  const priced = Number.isSafeInteger(seen) && seen > 0 && seen <= now && now - seen < MARK_FRESH_MS &&
    !!market && freshReading(market.mark, now) && compare(market.mark.value, "0") > 0 && compare(p.markPrice, "0") > 0;
  const carry = priced && exists ? carryFor(p, input.markets, now) : null;
  const pct = priced && exists && (p.venue === "phoenix" || p.venue === "jupiter") ? healthPercent(p.health) : null;
  const dist = priced && exists ? liquidationDistance(p.liquidationPrice, p.markPrice) : null;
  const vault = input.snapshot?.vaults.find((v) => v.address === p.owner);
  const settledEnough = settlement.state === "filled" || settlement.state === "refunded" || settlement.state === "failed";
  return {
    account: p.account, key: positionKey(p), reviewIndex: active?.index ?? null,
    collateral: exists ? money(p.collateralUsd) : null,
    fees: exists && p.accruedFeesUsd !== undefined ? money(p.accruedFeesUsd) : null,
    closeFee: priced && exists && p.closeFeeUsd !== undefined ? money(p.closeFeeUsd) : null,
    venue: p.venue,
    market: `${p.symbol}-PERP`,
    side: p.side === "short" ? "Short" : "Long",
    phase,
    exists,
    settlement,
    size: tokenAmount(p.sizeBase, p.symbol, decimals, "halfEven"),
    notional: money(p.notionalUsd),
    notionalExact: p.notionalUsd,
    entry: exists ? money(p.entryPrice) : null,
    mark: priced ? money(p.markPrice) : null,
    markExact: priced ? p.markPrice : null,
    liquidation: exists && dist !== null ? money(p.liquidationPrice) : null,
    liquidationDistance: dist === null ? null : percent(dist, 1, "halfEven", "always"),
    carry: carry === null ? null : `${percent(carry, 1, "halfEven", "always")}${NBSP}yearly`,
    carryPct: carry === null ? null : percent(carry, 1, "halfEven", "always"),
    carrySign: carry === null ? 0 : compare(carry, "0"),
    pnl: priced && exists ? usd(p.unrealizedPnlUsd, "halfEven", "always") : null,
    pnlExact: priced && exists ? p.unrealizedPnlUsd : null,
    healthPct: pct,
    healthText: pct === null ? null : percent(pct, 0, "floor"),
    healthTone: pct === null ? null : healthTone(pct),
    ownerLabel: vault ? `Vault${NBSP}${vault.index}` : null,
    owner: p.owner,
    canClose: !active && exists && settledEnough && !!vault && priced && market.active && input.closable(p.venue, p.owner),
    position: p,
  };
}

/** Venues with positions, by gross notional; empty venues get no section here. */
export function buildVenues(input: BuildInput): VenueView[] {
  const byVenue = new Map<VenueId, PerpPosition[]>();
  for (const p of input.positions) byVenue.set(p.venue, [...(byVenue.get(p.venue) ?? []), p]);
  const out: VenueView[] = [];
  for (const [venue, list] of byVenue) {
    const rows = list.map((p) => rowView(p, input));
    const live = rows.filter((r) => r.exists);
    rows.sort((a, b) => Number(b.exists) - Number(a.exists) || compare(b.notionalExact, a.notionalExact));
    const priced = live.every(r => r.markExact !== null);
    const totals = priced && live.length ? venueTotals(live.map(r => r.position)) : null;
    const equity = totals?.equity ?? null;
    const valuationNote = !live.length ? null :
      !priced ? "Missing or expired prices. Refresh positions to update equity, profit and leverage." :
      !totals ? "Net equity is unavailable. The venue did not provide complete, consistent fee or account figures." :
      live.some(r => !r.fees) ? "The venue reports net equity without a full breakdown of accrued fees." : null;
    const pnl = sum(live.map((r) => r.position.unrealizedPnlUsd));
    const gross = sum(live.map((r) => r.position.notionalUsd));
    const lev = equity !== null && compare(equity, "0") > 0 ? divide(gross, equity, { places: 2, rounding: "halfEven" }) : null;
    const symbols = [...new Set(live.map((r) => r.position.symbol))];
    const markets = input.markets.filter((m) => m.venue === venue && symbols.includes(m.symbol));
    const marks = [...new Set(live.map((r) => r.position.markPrice))];
    const caps = markets.map((m) => m.maxLeverage).sort((a, b) => compare(a, b));
    const asOf = input.now ?? Date.now();
    const ageKey = (r: PerpMarket["mark"]) => Math.min(r.observedAt, r.sourceAt ?? r.observedAt);
    const references = markets.map(m => ({ ...m.mark, stale: !freshReading(m.mark, asOf) }));
    const oldest = references.sort((a, b) => Number(b.stale) - Number(a.stale) || ageKey(a) - ageKey(b))[0] ?? null;
    out.push({
      venue,
      name: VENUE_NAMES[venue],
      experimental: venue === "percolator",
      gross,
      rows,
      markReading: oldest,
      valuationNote,
      metrics: [
        { label: "Margin equity", value: equity !== null ? money(equity) : "—", exact: equity, caption: venue === "phoenix" && live.length ? "shared per trader" : null },
        { label: "Unrealised PnL", value: priced && live.length ? usd(pnl, "halfEven", compare(pnl, "0") === 0 ? "negative" : "always") : "—", exact: priced && live.length ? pnl : null, signed: true, caption: priced && symbols.length === 1 && marks.length === 1 ? `mark${NBSP}${money(marks[0]!)}` : null },
        { label: "Gross notional", value: money(gross), exact: live.length ? gross : null, caption: `${live.length}${NBSP}${live.length === 1 ? "position" : "positions"}` },
        { label: "Leverage", value: lev === null ? "—" : leverage(lev, "halfEven"), exact: lev, caption: caps[0] ? capCaption(caps[0]) : null },
      ],
    });
  }
  return out.sort((a, b) => compare(b.gross, a.gross) || a.name.localeCompare(b.name));
}

/** Whether the venue's close path is open, from its status read. A missing status is closed. */
export function closePathOpen(status: VenueStatus | undefined, venue?: VenueId): boolean {
  return status?.ok === true && status.closePath === true && status.tradable === true &&
    (venue !== "phoenix" || status.onboarded === true);
}

/** The decoded actions of a built close: exactly one `perp.close` on this position, nothing else that moves funds. */
export function checkCloseActions(actions: readonly DecodedAction[], p: Pick<PerpPosition, "venue" | "account" | "side" | "symbol">): DecodedAction & { kind: "perp.close" } {
  const closes = actions.filter((a): a is DecodedAction & { kind: "perp.close" } => a.kind === "perp.close");
  if (closes.length !== 1 || actions.length !== 1) throw new Error(`Close decodes to ${actions.map((a) => a.kind).join(", ") || "nothing"}`);
  const c = closes[0]!;
  if (c.venue !== p.venue || c.account !== p.account || c.side !== p.side || c.market !== p.symbol) throw new Error("Close decodes to another position");
  return c;
}
