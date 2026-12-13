import type { ProposalView, SquadronSnapshot } from "@opensquadron/contracts";
import { batchVersion } from "../../data/api/batch.ts";
import { isWatchOnly, memberOf, voters, type Viewer } from "./eligibility.ts";
import { cancellationVotes } from "./timing.ts";

const u64 = (n: string) => /^(0|[1-9]\d{0,19})$/.test(n) && BigInt(n) <= 0xffff_ffff_ffff_ffffn;

/** Only the proposal, batch and current squadron can supply a vote. A child
 * page is display evidence and never determines the target or permission. */
export function batchVote(p: ProposalView, s: SquadronSnapshot, viewer: Viewer, knownAgents: readonly string[]) {
  if (!batchVersion(p) || s.multisig !== p.multisig || p.threshold !== s.threshold ||
      !Number.isSafeInteger(s.threshold) || s.threshold < 1 ||
      p.vaultIndex === undefined || !Number.isInteger(p.vaultIndex) || p.vaultIndex < 0 || p.vaultIndex > 255 ||
      !u64(p.index) || p.index === "0" || !u64(s.transactionIndex) || !u64(s.staleTransactionIndex) ||
      BigInt(p.index) > BigInt(s.transactionIndex) || BigInt(s.staleTransactionIndex) > BigInt(s.transactionIndex) ||
      p.stale !== (BigInt(p.index) <= BigInt(s.staleTransactionIndex))) return;

  const cancel = p.status === "approved";
  if (!cancel && (p.status !== "active" || p.stale)) return;
  const keys = s.members.map(member => member.key);
  const voting = new Set(voters(s).map(member => member.key));
  const cutoff = voting.size - s.threshold + 1;
  if (new Set(keys).size !== keys.length || cutoff < 1 || p.rejectCutoff !== cutoff ||
      new Set(p.cancelled).size !== p.cancelled.length ||
      new Set([...p.approved, ...p.rejected]).size !== p.approved.length + p.rejected.length) return;
  // A fresh roster must account for every vote and the initiating member.
  // A stale approval can outlive both the old roster and the old threshold.
  if (!p.stale && (!memberOf(s, p.creator)?.initiate || p.rejected.length >= cutoff || p.cancelled.length >= s.threshold ||
      [...p.approved, ...p.rejected, ...p.cancelled].some(key => !voting.has(key)))) return;
  if (cancel ? !p.approved.length || (!p.stale && p.approved.length !== s.threshold)
    : p.approved.length >= s.threshold || p.cancelled.length > 0) return;

  const me = !isWatchOnly(viewer) ? memberOf(s, viewer.key) : undefined;
  // The program removes former members' cancellations on the next vote.
  // Retained votes can meet a newly lowered threshold before the status changes.
  const votes = cancel ? cancellationVotes(p.cancelled, keys) : p.rejected;
  const voted = !!me && votes.includes(me.key);
  const permitted = me?.kind === "human" && me.vote && !voted && !knownAgents.includes(me.key);
  const action: "cancel" | "reject" | null = permitted ? (cancel ? "cancel" : "reject") : null;
  return {
    action, count: votes.length, target: cancel ? s.threshold : cutoff, voted,
    replacesApproval: action === "reject" && !!me && p.approved.includes(me.key),
    formerMemberVotes: cancel && votes.length < p.cancelled.length,
    retainedAfterRoleChange: cancel && votes.some(key => !voting.has(key)),
  };
}

/** A missing proposal, lookup table or item can all use NOT_FOUND. Only
 * an item read with a matching parent version can keep a ballot available. */
export function missingBatchItem(p: ProposalView, error: unknown) {
  if (!error || typeof error !== "object" || !("code" in error) || error.code !== "NOT_FOUND") return false;
  const version = batchVersion(p);
  return !!version && "batchVersion" in error && error.batchVersion === version;
}
