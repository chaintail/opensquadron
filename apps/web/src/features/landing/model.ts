/**
 * What the landing page says, worked out from the data the hooks return. Pure functions: the
 * component draws, this file decides. Money stays an exact decimal string throughout.
 */
import type { Address, DecodedAction, Exact, PerpPosition, ProposalView, SquadronOverview, VenueId } from "@opensquadron/contracts";
import { describe } from "@opensquadron/decode";
import { percent, shareOf, sumExact, compareExact } from "@opensquadron/ui-web";
import type { Segment, StripState } from "@opensquadron/ui-web";

export const VENUE_NAMES: Record<VenueId, string> = {
  jupiter: "Jupiter Perps",
  percolator: "Percolator",
  phoenix: "Phoenix",
};

type OpenAction = DecodedAction & { kind: "perp.open" };

export function openAction(p: ProposalView): OpenAction | undefined {
  return p.actions.find((a): a is OpenAction => a.kind === "perp.open");
}

const ENDED = new Set<ProposalView["status"]>(["rejected", "cancelled", "draft"]);

/**
 * The proposal the page opens: the latest executed hedge, since that one stands behind the open
 * short; otherwise the latest hedge that is still alive. A draft, a rejected or a cancelled one is
 * never shown as the squadron's hedge.
 */
export function pickHedge(proposals: readonly ProposalView[]): ProposalView | undefined {
  const hedges = proposals.filter((p) => openAction(p) !== undefined);
  const byIndex = (a: ProposalView, b: ProposalView) => compareExact(b.index, a.index);
  const executed = hedges.filter((p) => p.status === "executed").sort(byIndex)[0];
  if (executed) return executed;
  return hedges.filter((p) => !ENDED.has(p.status)).sort(byIndex)[0];
}

export function stripState(p: ProposalView): StripState {
  switch (p.status) {
    case "executed":
      return "executed";
    case "approved":
      return "ready";
    case "rejected":
    case "cancelled":
      return "rejected";
    default:
      return "waiting";
  }
}

/** The title from the one wording table, the same words the phones show. */
export function hedgeTitle(p: ProposalView): string {
  const action = openAction(p);
  return action ? describe(action).title : "Hedge";
}

export interface Signer {
  key: Address;
  label?: string;
  agent: boolean;
  approved: boolean;
  rejected: boolean;
}

/** One row per member who can vote, with what that key did on the proposal. */
export function signerRows(overview: Pick<SquadronOverview, "snapshot">, proposal: ProposalView | undefined): Signer[] {
  return overview.snapshot.members
    .filter((m) => m.vote)
    .map((m) => ({
      key: m.key,
      ...(m.label === undefined ? {} : { label: m.label }),
      agent: m.kind === "agent",
      approved: proposal?.approved.includes(m.key) ?? false,
      rejected: proposal?.rejected.includes(m.key) ?? false,
    }));
}

export function voterCount(overview: Pick<SquadronOverview, "snapshot">): number {
  return overview.snapshot.members.filter((m) => m.vote).length;
}

/** "2 of 3 signers approve before anything moves." */
export function ruleLine(threshold: number, voters: number): string {
  return `${threshold} of ${voters} signers approve before anything moves.`;
}

/** Holdings by asset, largest first, with each share of the total. Rows without a value are left out. */
export function assetSegments(balances: SquadronOverview["balances"]): Segment[] {
  const bySymbol = new Map<string, Exact[]>();
  for (const b of balances) {
    if (b.valueUsd === undefined) continue;
    const symbol = b.asset.symbol ?? b.asset.mint;
    const list = bySymbol.get(symbol) ?? [];
    list.push(b.valueUsd);
    bySymbol.set(symbol, list);
  }
  const rows = [...bySymbol].map(([symbol, values]) => ({ symbol, value: sumExact(values) }));
  const total = sumExact(rows.map((r) => r.value));
  rows.sort((a, b) => compareExact(b.value, a.value) || a.symbol.localeCompare(b.symbol));
  return rows
    .filter((r) => compareExact(r.value, "0") > 0)
    .map((r) => ({ key: r.symbol, label: r.symbol, value: r.value, share: percent(shareOf(r.value, total), 1, "halfEven") }));
}

/** The reading that stands for the page's prices: the first priced balance. */
export function priceReading(balances: SquadronOverview["balances"]) {
  return balances.find((b) => b.price !== undefined)?.price;
}

export interface PositionRow {
  key: string;
  venue: string;
  vault?: string;
  side: "Short" | "Long";
  symbol: string;
  size: Exact;
  notionalUsd: Exact;
  pnlUsd: Exact;
  settlement?: PerpPosition["pending"];
}

/** The vault that owns a position, as "Vault 0", when the owner is one of the squadron's vaults. */
export function vaultOf(snapshot: SquadronOverview["snapshot"], owner: Address): string | undefined {
  const v = snapshot.vaults.find((x) => x.address === owner);
  return v ? `Vault ${v.index}` : undefined;
}

export function positionRows(snapshot: SquadronOverview["snapshot"], positions: readonly PerpPosition[]): PositionRow[] {
  return positions.map((p) => {
    const vault = vaultOf(snapshot, p.owner);
    return {
      key: p.account,
      venue: VENUE_NAMES[p.venue],
      ...(vault === undefined ? {} : { vault }),
      side: p.side === "short" ? "Short" : "Long",
      symbol: p.symbol,
      size: p.sizeBase,
      notionalUsd: p.notionalUsd,
      pnlUsd: p.unrealizedPnlUsd,
      settlement: p.pending,
    };
  });
}
