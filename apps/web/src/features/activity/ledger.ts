import type { ProposalView } from "@opensquadron/contracts";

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
