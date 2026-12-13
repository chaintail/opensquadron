import type { Exact, PerpMarket, PerpPosition, ProposalView, SquadronOverview, SquadronSnapshot } from "@opensquadron/contracts";
import { add, compare, divide, fromRaw, multiply, negate } from "@opensquadron/risk";
import { verifiedToken } from "../../data/live/tokens.ts";
import { millis, outdated, positive, priceAge, quote, type Quote } from "../../data/market/prices.ts";
import { baseSymbol, venueTerms, type Order } from "../../features/proposals/venueTerms.ts";

export const FRESH_MS = 60_000;
const recent = (time: number, now: number) => Number.isSafeInteger(time) && time > 0 && time <= now && now - time <= FRESH_MS;
const same = (a: Exact | undefined, b: Exact) => a !== undefined && compare(a, b) === 0;

interface Reference {
  source?: Quote;
  mark?: Exact;
  reason?: string;
}

/** Treat market metadata as evidence too. Never substitute a same-symbol quote from another venue. */
export function reference(order: Order, markets: readonly PerpMarket[], now: number, receivedAt = now): Reference {
  const matches = markets.filter(m => m.venue === order.venue && m.symbol === baseSymbol(order.market));
  if (matches.length !== 1) return { reason: matches.length ? "Several markets match this order." : "No matching market is available." };
  const market = matches[0]!;
  const source = quote(market.mark);
  if (!source || !(source.source === order.venue || order.venue === "phoenix" && source.source === "chain")) {
    return { reason: "The venue mark could not be verified." };
  }
  if (source.slot === 0 || (source.source === "chain" || source.source === "percolator" ? !source.slot : !source.sourceAt)) {
    return { reason: "The venue mark is missing its slot or source time." };
  }
  const age = priceAge(source, now, FRESH_MS);
  if (age.invalid || source.observedAt > receivedAt || (source.sourceAt ?? source.observedAt) > source.observedAt) {
    return { reason: "The venue mark has an invalid time." };
  }
  if (age.old) return { source, reason: "The venue mark is out of date." };
  if (market.active !== true) return { source, reason: "The market is inactive." };
  return { source, mark: source.value };
}

export interface Portfolio {
  reviewed: SquadronSnapshot | null;
  overview: SquadronOverview | undefined;
  positions: readonly PerpPosition[] | undefined;
  positionsAt: number;
}

type Estimate = { before: Exact; after: Exact; asset: string; liquidation?: Exact } | { reason: string };
const unavailable = { reason: "The portfolio and position readings do not agree." };
const wrongPosition = { reason: "The vault, market and side must identify one position." };

/** Reconcile the risk totals with their own component units. Dividing the whole USD line by
 * one venue's mark would silently reprice the spot holdings and positions at other venues. */
function holdings(symbol: string, overview: SquadronOverview, positions: readonly PerpPosition[], now: number) {
  const lines = overview.exposure.filter(e => e.asset === symbol);
  if (lines.length !== 1) return;
  const line = lines[0]!;
  const vaults = overview.snapshot.vaults;
  let spot = "0", perp = "0", gross = "0", units = "0";
  const seen = new Set<string>();
  for (const balance of overview.balances) {
    const asset = verifiedToken(balance.asset.mint);
    if (balance.holder !== "vault" || asset?.symbol !== symbol) continue;
    const price = quote(balance.price);
    const key = balance.owner + "/" + asset.mint;
    if (asset.decimals !== balance.asset.decimals || !price || outdated(price, now, FRESH_MS) || price.observedAt > overview.observedAt ||
        (price.sourceAt ?? price.observedAt) > price.observedAt ||
        !vaults.some(v => v.index === balance.vaultIndex && v.address === balance.owner) || seen.has(key)) return;
    const quantity = fromRaw(balance.amount, asset.decimals);
    const value = multiply(quantity, price.value);
    if (!same(balance.valueUsd, value)) return;
    seen.add(key);
    units = add(units, quantity);
    spot = add(spot, value);
  }
  for (const p of positions) {
    if (p.symbol !== symbol) continue;
    const key = [p.venue, p.account, symbol].join("/");
    if (seen.has(key) || !vaults.some(v => v.address === p.owner) || (p.pending && p.pending.state !== "filled")
      || !positive(p.sizeBase) || !positive(p.markPrice) || !same(p.notionalUsd, multiply(p.sizeBase, p.markPrice))) return;
    seen.add(key);
    units = add(units, p.side === "short" ? negate(p.sizeBase) : p.sizeBase);
    perp = add(perp, p.side === "short" ? negate(p.notionalUsd) : p.notionalUsd);
    gross = add(gross, p.notionalUsd);
  }
  if (same(line.spotUsd, spot) && same(line.perpUsd, perp) && same(line.netUsd, add(spot, perp)) && same(line.grossUsd, add(spot, gross))) return units;
  return undefined;
}

/** Estimate one order only. No calculation here is an approval check or evidence of a fill. */
export function estimate(p: ProposalView, mark: Exact, portfolio: Portfolio, now: number): Estimate {
  const { orders, movements, mixed } = venueTerms(p.actions);
  const a = orders[0];
  if (!a || orders.length !== 1 || mixed || a.counterparty || movements.length) return { reason: "Review the effects of each instruction separately." };
  if (!positive(a.sizeBase) && !positive(a.sizeUsd)) return { reason: "No exact position size was specified." };
  const { reviewed, overview, positions, positionsAt } = portfolio;
  if (!reviewed || !p.read.match || p.stale || p.kind !== "vault" || reviewed.multisig !== p.multisig ||
      !["active", "approved", "draft"].includes(p.status)) return { reason: "Refresh the proposal and vaults to check exposure." };
  if (!overview || !positions || !recent(positionsAt, now) || !recent(overview.observedAt, now)) {
    return { reason: "Fresh vault balances and positions are required." };
  }

  const scope = overview.snapshot;
  const vault = scope.vaults.find(v => v.index === p.vaultIndex);
  if (!vault || !positive(mark) || scope.multisig !== p.multisig || scope.transactionIndex !== reviewed.transactionIndex ||
      scope.staleTransactionIndex !== reviewed.staleTransactionIndex || scope.vaults.length !== reviewed.vaults.length ||
      new Set(scope.vaults.map(v => v.index)).size !== scope.vaults.length ||
      new Set(scope.vaults.map(v => v.address)).size !== scope.vaults.length ||
      !scope.vaults.every(v => reviewed.vaults.some(r => r.index === v.index && r.address === v.address))) return unavailable;
  const asset = baseSymbol(a.market);
  const account = positions.filter(pos => pos.account === a.account);
  const matching = account.filter(pos => pos.symbol === asset);
  const current = matching[0];
  if (account.some(pos => pos.venue !== a.venue || pos.owner !== vault.address || a.venue === "jupiter" && pos.symbol !== asset) ||
      matching.length > 1 || (current && (current.side !== a.side || !same(current.markPrice, mark))) ||
      (!current && a.kind === "perp.close")) return wrongPosition;

  if (a.collateral) {
    const token = verifiedToken(a.collateral.asset.mint);
    if (!token || token.decimals !== a.collateral.asset.decimals || token.symbol === asset) {
      return { reason: "The collateral's effect on this exposure is uncertain." };
    }
  }
  try {
    const before = holdings(asset, overview, positions, now);
    if (before === undefined) return unavailable;
    if (a.sizeBase !== undefined && a.sizeUsd !== undefined && !same(a.sizeUsd, multiply(a.sizeBase, mark))) return unavailable;
    const quantity = a.sizeBase ?? divide(a.sizeUsd!, mark, { places: 9, rounding: "towardZero" });
    if (!positive(quantity) || a.kind === "perp.close" && current &&
      (compare(quantity, current.sizeBase) > 0 || a.sizeUsd !== undefined && compare(a.sizeUsd, current.notionalUsd) > 0)) {
      return { reason: "The order size does not match the current position." };
    }
    const decreases = (a.kind === "perp.open") === (a.side === "short");
    const after = add(before, decreases ? negate(quantity) : quantity);
    return { before, after, asset, ...(positive(current?.liquidationPrice) ? { liquidation: current.liquidationPrice } : {}) };
  } catch {
    return unavailable;
  }
}

/** Wake at the first input expiry as well as for the seconds displayed on the source chip. */
export function nextExpiry(source: Quote | undefined, portfolio: Portfolio, now: number): number | undefined {
  const { overview, positionsAt } = portfolio;
  const times = [positionsAt, overview?.observedAt ?? 0, source ? millis(source) : 0];
  for (const balance of overview?.balances ?? []) {
    const reading = quote(balance.price);
    if (reading) times.push(millis(reading));
  }
  const fresh = times.filter(t => recent(t, now));
  return fresh.length ? Math.min(...fresh) + FRESH_MS + 1 : undefined;
}
