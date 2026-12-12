import type { ProposalView, SquadronSnapshot } from "@opensquadron/contracts";
import { executionBlock, memberOf, needsYou } from "../features/proposals/eligibility.ts";
import { unlockTime } from "../features/proposals/timing.ts";

/** The badge and the Needs you tab must agree. A future unlock is a reason
 * to refresh the read, never a substitute for a successful execution check. */
export function proposalAttention(
  squad: SquadronSnapshot | undefined,
  proposals: readonly ProposalView[] | undefined,
  signer: string | null,
  now: number,
): { count: number; nextUnlock: number | null } {
  let count = 0;
  let nextUnlock: number | null = null;
  if (!squad || !proposals || !signer) return { count, nextUnlock };
  const member = memberOf(squad, signer);
  if (!member) return { count, nextUnlock };
  const viewer = { key: signer, canSign: true };
  for (const p of proposals) {
    if (p.multisig !== squad.multisig) continue;
    if (needsYou(p, squad, viewer, now)) {
      count++;
      continue;
    }
    if (!member.execute || p.status !== "approved") continue;
    const at = unlockTime(p, squad);
    if (at !== undefined && at > now && (nextUnlock === null || at < nextUnlock) && !executionBlock(p, squad)) nextUnlock = at;
  }
  return { count, nextUnlock };
}
