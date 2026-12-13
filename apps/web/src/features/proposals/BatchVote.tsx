import type { ProposalView, SquadronSnapshot } from "@opensquadron/contracts";
import { Button } from "@opensquadron/ui-web";
import { navigate, useSettings } from "../../app/index.ts";
import { previousAgents } from "../../data/live/agentAuthority.ts";
import { batchVote } from "./batchBallot.ts";
import { signHref, type Viewer } from "./model.ts";
import { W } from "./words.ts";

interface Props {
  p: ProposalView;
  snapshot: SquadronSnapshot;
  viewer: Viewer;
  expired: boolean;
}

export function BatchVote({ p, snapshot, viewer, expired }: Props) {
  const { settings } = useSettings();
  const check = () => batchVote(p, snapshot, viewer, previousAgents({ multisig: p.multisig, network: settings.network }));
  const vote = check();
  if (!vote) return p.status === "approved" || (p.status === "active" && !p.stale)
    ? <p className="os-t-body-small" role="alert">The votes and current members couldn’t be verified together. Refresh the batch to check again.</p>
    : null;
  if (expired) return <p role="status" className="os-t-body-small" data-testid="s10-batch-expired">
    Refresh the batch to check the latest votes and permissions.
  </p>;
  const cancel = p.status === "approved";
  const { count, target, action } = vote;
  function review() {
    if (action && check()?.action === action) navigate(signHref(p.multisig, p.index, action));
  }
  return <section className="pd-batch-vote os-card" data-testid="s10-batch-vote" aria-labelledby="pd-batch-ballot">
    <h3 className="os-t-label" id="pd-batch-ballot">
      {cancel && count >= target
        ? `Still approved · ${count} cancellation ${count === 1 ? "vote" : "votes"} · current threshold ${target}`
        : `${count} of ${target} ${target === 1 ? "vote" : "votes"} to ${cancel ? "cancel" : "reject"}`}
    </h3>
    <p className="os-t-body-small" id="pd-batch-effect">
      {vote.voted && (cancel ? "You voted to cancel. " : "You rejected this batch. ")}
      {vote.replacesApproval && "Rejecting replaces your approval. "}
      {cancel
        ? "Cancellation stops all remaining items. It can’t undo earlier executions. Items may still execute until cancellation is confirmed on chain."
        : "Rejection applies to the whole batch. It can still be approved until enough members reject it."}
    </p>
    {(vote.formerMemberVotes || vote.retainedAfterRoleChange) && <p className="os-t-body-small">
      {vote.formerMemberVotes && "This count excludes former members. Their votes drop on the next cancellation vote. "}
      {vote.retainedAfterRoleChange && "Earlier votes from current members still count, even if they no longer have Vote."}
    </p>}
    {action && <p className="os-t-caption">Review the batch and its current progress before voting.</p>}
    {action && <Button tone="secondary" testId={`s10-${action}`} aria-describedby="pd-batch-effect" onClick={review}>
      {cancel ? W.cancel : W.reject}
    </Button>}
  </section>;
}
