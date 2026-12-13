import type { Exact, PerpPosition } from "@opensquadron/contracts";
import { calculateVenueEquity } from "@opensquadron/risk";

export interface AccountValue {
  equity: Exact;
  collateral: Exact;
}

/** Preserve the UI's unavailable state when shared treasury checks cannot reconcile an account. */
export function venueTotals(positions: readonly PerpPosition[]): AccountValue | null {
  try {
    const { heldAtVenuesUsd, collateralUsd } = calculateVenueEquity(positions);
    return { equity: heldAtVenuesUsd, collateral: collateralUsd };
  } catch {
    return null;
  }
}

export function venueAccount(rows: readonly PerpPosition[]): AccountValue | null {
  const first = rows[0];
  if (!first || rows.some(row => row.account !== first.account)) return null;
  return venueTotals(rows);
}
