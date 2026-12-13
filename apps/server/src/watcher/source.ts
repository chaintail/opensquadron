import type { Address, ProposalView, Rpc } from "@opensquadron/contracts";
import { loadProposalHistory } from "@opensquadron/squads";

export type ProposalSource = (multisig: Address) => Promise<ProposalView[]>;

/** Complete finalized history includes older executions of previously observed decisions. */
export function squadsProposalSource(rpc: Rpc, maxPages = 100): ProposalSource {
  if (!Number.isSafeInteger(maxPages) || maxPages < 1) throw new Error("Invalid proposal page bound");
  return multisig => loadProposalHistory(rpc, multisig, {
    commitment: "finalized",
    maxViews: Math.min(maxPages, 200) * 50,
    signal: AbortSignal.timeout(60_000),
  });
}
