import type { Address, PerpPosition, SquadronSnapshot, ValuedBalance } from "@opensquadron/contracts";
import type { IdleVenueEquity } from "@opensquadron/risk";
import { phoenixTraderAddress } from "@opensquadron/venue-phoenix";
import { outdated } from "../market/prices.ts";
import { unavailable } from "./errors.ts";
import { VERIFIED_USDC_MINT } from "./tokens.ts";

/** A flat trader still holds its signed margin. Preserve the original slot and time
 * from the paired account read. This is never a wallet token or an open position. */
export function idleBalances(
  snapshot: SquadronSnapshot,
  positions: readonly PerpPosition[],
  traders: readonly IdleVenueEquity[],
  now: number,
  endpoint: string,
): ValuedBalance[] {
  const accounts = new Set<Address>(positions.map(p => p.account));
  const owners = new Set<Address>(positions.filter(p => p.venue === "phoenix").map(p => p.owner));
  const rows = traders.map((t): ValuedBalance => {
    const vault = snapshot.vaults.find(v => v.address === t.owner);
    if (!vault || t.venue !== "phoenix" || t.account !== phoenixTraderAddress(t.owner, 0, 0) ||
        accounts.has(t.account) || owners.has(t.owner)) {
      return unavailable("Phoenix margin cannot be matched to one trader. Refresh positions.");
    }
    accounts.add(t.account);
    owners.add(t.owner);
    const price = { value: "1", source: t.venue, slot: t.slot, observedAt: t.observedAt,
      stale: false, endpoint: new URL(endpoint).origin };
    if (!Number.isSafeInteger(t.slot) || t.slot < snapshot.slot || outdated(price, now, 60_000)) {
      return unavailable("Phoenix margin is out of date. Refresh positions.");
    }
    return {
      holder: t.venue, owner: t.owner, vaultIndex: vault.index,
      asset: { mint: VERIFIED_USDC_MINT, symbol: "USDC", decimals: 6 },
      amount: t.amount, valueUsd: t.valueUsd, price,
    };
  });
  return rows.sort((a, b) => a.vaultIndex - b.vaultIndex);
}
