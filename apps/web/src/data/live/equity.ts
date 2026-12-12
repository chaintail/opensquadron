import type { Exact, PerpPosition } from "@opensquadron/contracts";
import { add, compare, subtract, sum } from "@opensquadron/risk";

export interface AccountValue {
  equity: Exact;
  collateral: Exact;
}

/** One margin account can fund several markets. Funding credits are signed. A forecast close
 * cost is not yet owed, and rounded leverage cannot reconstruct a missing account balance. */
export function venueAccount(rows: readonly PerpPosition[]): AccountValue | null {
  const first = rows[0];
  if (!first) return null;
  const collateral = first.collateralUsd;
  const symbols = new Set<string>();
  for (const row of rows) {
    if (row.venue !== first.venue || row.account !== first.account || row.owner !== first.owner ||
        compare(row.collateralUsd, collateral) || !row.symbol || symbols.has(row.symbol) ||
        [row.markPrice, row.notionalUsd, row.sizeBase].some(x => compare(x, "0") <= 0)) return null;
    if (row.venue === "jupiter" && (rows.length !== 1 || compare(collateral, "0") < 0 ||
        (row.accruedFeesUsd !== undefined && compare(row.accruedFeesUsd, "0") < 0))) return null;
    symbols.add(row.symbol);
  }
  const reported = rows.flatMap(row => row.equityUsd === undefined ? [] : [row.equityUsd]);
  const equity = rows.every(row => row.accruedFeesUsd !== undefined)
    ? add(collateral, sum(rows.map(row => subtract(row.unrealizedPnlUsd, row.accruedFeesUsd!))))
    : reported[0];
  if (equity === undefined || reported.some(value => compare(value, equity) !== 0)) return null;
  return { collateral, equity };
}

/** A missing account invalidates the aggregate. Callers decide how to display that state. */
export function venueTotals(positions: readonly PerpPosition[]): AccountValue | null {
  const accounts = new Map<string, PerpPosition[]>();
  for (const p of positions) {
    const rows = accounts.get(p.account) ?? [];
    rows.push(p);
    accounts.set(p.account, rows);
  }
  const groups: AccountValue[] = [];
  for (const rows of accounts.values()) {
    const group = venueAccount(rows);
    if (!group) return null;
    groups.push(group);
  }
  return { collateral: sum(groups.map(row => row.collateral)), equity: sum(groups.map(row => row.equity)) };
}
