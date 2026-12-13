import type { ProposalView, SquadronSnapshot } from "@opensquadron/contracts";

/** Only call with the complete, unpaged useProposals result. Closed accounts
 * can leave gaps. A repeated index or disagreements cannot support a ledger. */
export function validLedger(multisig: string, rows: readonly ProposalView[]): boolean {
  const seen = new Set<string>();
  for (const row of rows) {
    if (row.multisig !== multisig || row.read.match !== true ||
        !/^[1-9][0-9]{0,19}$/.test(row.index) || BigInt(row.index) > 18446744073709551615n ||
        seen.has(row.index)) return false;
    seen.add(row.index);
  }
  return true;
}

export const FRESH_MS = 60_000;

export function freshLedger(now: number, squadronAt: number, ledgerAt: number): boolean {
  return [squadronAt, ledgerAt].every(at => at > 0 && at <= now && now - at <= FRESH_MS);
}

/** Bind a repeat display to the observed group and the newest browsing page.
 * A vote or execution can change without advancing the transaction counter.
 * A later slot carrying the same paired account bytes need not evict the read.
 * This comparison does not attest the rows: only a complete strict read can. */
export function ledgerScope(snapshot: SquadronSnapshot, head: readonly ProposalView[]): string {
  return JSON.stringify([
    snapshot.multisig, snapshot.createKey, snapshot.transactionIndex, snapshot.staleTransactionIndex,
    snapshot.threshold, snapshot.timeLockSec, snapshot.configAuthority, snapshot.rentCollector,
    snapshot.members, snapshot.vaults,
    head.map(p => [
      p.multisig, p.index, p.kind, p.status, p.stale, p.statusAt, p.executableAt,
      p.approved, p.rejected, p.cancelled, p.pdas.transaction, p.pdas.proposal, p.read.match,
      p.read.accounts.map(a => [a.address, a.dataHash]),
    ]),
  ]);
}
