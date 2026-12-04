import type { Address, ProposalView, Rpc } from "@opensquadron/contracts";
import { loadProposals } from "@opensquadron/squads";

export type ProposalSource = (multisig: Address) => Promise<ProposalView[]>;

/** Reads finalized multisig and proposal/transaction PDAs using the existing Squads reader. */
export function squadsProposalSource(rpc: Rpc, maxPages = 100): ProposalSource {
  if (!Number.isSafeInteger(maxPages) || maxPages < 1) throw new Error("Invalid proposal page bound");
  return async multisig => {
    const proposals: ProposalView[] = [];
    let beforeIndex: string | undefined;
    for (let page = 0; page < maxPages; page++) {
      const rows = await loadProposals(rpc, multisig, { commitment: "finalized", limit: 50, beforeIndex });
      proposals.push(...rows);
      if (rows.length < 50) return proposals;
      const next = rows.at(-1)!.index;
      if (beforeIndex !== undefined && BigInt(next) >= BigInt(beforeIndex)) throw new Error("Proposal pagination did not advance");
      beforeIndex = next;
    }
    throw new Error("Proposal page bound reached; no partial observation committed");
  };
}
