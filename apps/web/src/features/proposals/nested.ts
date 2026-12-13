import type { ProposalView, SquadronSnapshot } from "@opensquadron/contracts";
import type { NestedVoteReview } from "@opensquadron/squads";
import type { Network, PairResult } from "../../app/settings.ts";
import { duration } from "./timing.ts";

/** Receipt URLs are evidence only. The transport must be constructed exclusively from settings.
 * A provider may have put its indexed host first. */
export function votePair(pair: PairResult, read: ProposalView["read"]): [string, string] | null {
  if (!pair.ok || !read.match) return null;
  // SolanaRpc serializes a bare host with a trailing slash.
  const a = new URL(pair.pair[0]).href, b = new URL(pair.pair[1]).href;
  const [primary, secondary] = read.endpoints;
  if (primary === a && secondary === b) return [a, b];
  if (primary === b && secondary === a) return [b, a];
  return null;
}

export function currentVote(result: NestedVoteReview, s: SquadronSnapshot): boolean {
  const { source, vote, read } = result;
  const vault = s.vaults.find(v => v.index === source.vaultIndex);
  return source.multisig === s.multisig && source.threshold === s.threshold && source.timeLockSec === s.timeLockSec &&
    source.voters === s.members.filter(m => m.vote).length && (!vault || vault.address === vote.vault) &&
    Number.isSafeInteger(s.slot) && s.slot > 0 && read.accounts.every(a => a.slot >= s.slot);
}

/** Include only public chain identity. Never carry the source route, server or wallet in a link. */
export function linkedPath(result: NestedVoteReview, network: Network): string {
  const { multisig, index } = result.target;
  return `/s/${multisig}/proposals/${index}?review=nested&network=${network}`;
}

export function introducedVote({ source, vote }: NestedVoteReview): string {
  const action = vote.choice === "approve" ? "approve" : vote.choice === "reject" ? "reject" : "cancel";
  const subject = `Vault ${source.vaultIndex}`;
  if (source.status === "executed") return `${subject} cast one vote to ${action} the linked proposal.`;
  if (source.status === "cancelled" || source.status === "rejected" || (source.stale && source.status !== "approved")) {
    return `This proposal can no longer ask ${subject} to vote to ${action} the linked proposal.`;
  }
  return `Execution here would ask ${subject} to cast one vote to ${action} the linked proposal.`;
}

export function approvalRule(p: NestedVoteReview["source"]): string {
  // The verified proposal keeps votes. The threshold and delay come from
  // today's multisig and cannot prove the rules at a past decision.
  if (p.status === "executed" || p.status === "rejected" || p.status === "cancelled") {
    return `Recorded votes · ${p.approved.length} to approve, ${p.rejected.length} to reject, ${p.cancelled.length} to cancel`;
  }
  const count = p.stale ? `${p.approved.length} approvals recorded · Current threshold ${p.threshold}` :
    `${p.approved.length} of ${p.threshold} approvals`;
  return count + (p.timeLockSec ? ` · ${duration(p.timeLockSec)} wait after approval` : " · No time lock");
}

export function linkedEffect({ source, target: t, membership, vote }: NestedVoteReview): string {
  const { choice, vault } = vote;
  if (membership === "absent") return "The vault is not a member here. It cannot vote now.";
  if (membership === "nonvoter") return "The vault is a member here without voting rights. It cannot vote now.";
  const role = "The vault has one vote here.";
  if (source.status === "executed" || source.status === "rejected" || source.status === "cancelled" ||
      (source.stale && source.status !== "approved")) return role;
  if (choice === "cancel" || choice === "cancelV2") {
    if (t.status !== "approved") return "Only an approved proposal can receive a cancellation vote.";
    if (t.cancelled.includes(vault)) return "The vault already voted to cancel. It cannot vote twice.";
    return `${t.retainedCancellations} of ${t.threshold} votes to cancel from current members. ${
      t.retainedCancellations + 1 >= t.threshold
        ? "If accepted now, this vote would cancel the proposal."
        : "A partial vote does not pause execution."}`;
  }
  if (t.status !== "active" || t.stale) return "This proposal is closed to approval and rejection votes.";
  const yes = choice === "approve";
  if ((yes ? t.approved : t.rejected).includes(vault)) return "The vault already cast this vote. It cannot vote twice.";
  const replacement = (yes ? t.rejected : t.approved).includes(vault)
    ? `This vote would replace the vault’s ${yes ? "rejection" : "approval"}. ` : "";
  if (!yes) return replacement + `${t.rejected.length} of ${t.rejectCutoff} votes to reject. ${
    t.rejected.length + 1 >= t.rejectCutoff ? "If accepted now, this vote would reject the proposal." : role}`;
  if (t.approved.length + 1 < t.threshold) return replacement + "More approvals would still be needed after the vault’s vote.";
  return replacement + (t.timeLockSec
    ? "If accepted now, this vote would reach the threshold and start this separate wait."
    : "If accepted now, this vote would reach the threshold. Execution is still separate.");
}
