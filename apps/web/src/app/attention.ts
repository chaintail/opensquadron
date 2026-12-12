import type { Member, ProposalView } from "@opensquadron/contracts";

type Proposal = Pick<ProposalView, "multisig" | "status" | "stale" | "executableAt" | "approved" | "rejected">;
type Permission = Pick<Member, "key" | "vote" | "execute">;
type Context = { multisig: string; members: readonly Permission[] };

/** Count only actions the connected wallet can take. The timer tracks the first future unlock. */
export function proposalAttention(
  squad: Context | undefined,
  proposals: readonly Proposal[] | undefined,
  signer: string | null,
  now: number,
): { count: number; nextUnlock: number | null } {
  let count = 0;
  let nextUnlock: number | null = null;
  const member = signer && squad?.members.find((m) => m.key === signer);
  if (squad && proposals && member) {
    for (const p of proposals) {
      if (p.multisig !== squad.multisig || p.stale) continue;
      if (p.status === "active" && member.vote && !p.approved.includes(member.key) && !p.rejected.includes(member.key)) {
        count++;
      }
      if (p.status === "approved" && member.execute) {
        if (p.executableAt === undefined || p.executableAt <= now) count++;
        else if (nextUnlock === null || p.executableAt < nextUnlock) nextUnlock = p.executableAt;
      }
    }
  }
  return { count, nextUnlock };
}
