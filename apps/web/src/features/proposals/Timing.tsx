import type { ProposalView, SquadronSnapshot } from "@opensquadron/contracts";
import { shortKey } from "@opensquadron/ui-web";
import { hasUnknownInstruction, isKeeper, isWatchOnly, memberOf, timeLockLine } from "./model.ts";
import type { Viewer } from "./model.ts";
import { cancellationVotes, duration, unlockDate, unlockTime } from "./timing.ts";

interface Props {
  p: ProposalView;
  snapshot: SquadronSnapshot;
  viewer: Viewer;
  now: number;
}

function conditions(p: ProposalView) {
  if (hasUnknownInstruction(p)) return "This app blocks approval and execution of unknown instructions.";
  if (p.actions.some(a => a.kind === "swap")) return "The swap uses its original limits. A new quote needs a new proposal.";
  if (isKeeper(p)) return "Execution submits a request. A keeper decides the fill later.";
  if (p.actions.some(a => a.kind === "perp.open" || a.kind === "perp.close")) return "The venue checks price and margin at execution.";
  return null;
}

export function Timing({ p, snapshot, viewer, now }: Props) {
  if (p.status === "draft") return <p className="pd-note os-t-body-small">{p.stale
    ? "Settings changed. This stale draft can no longer open for voting."
    : "Voting starts when a member activates the draft."}</p>;
  if (p.status === "active") {
    if (p.stale) return <p className="pd-note os-t-body-small">Settings changed. Voting is closed on this stale proposal.</p>;
    return <p className="pd-note os-t-body-small" data-testid="s10-lock-rule">{timeLockLine(snapshot)}</p>;
  }
  if (p.status !== "approved") return null;

  const at = unlockTime(p, snapshot);
  if (p.kind === "batch") return <p className="pd-note os-t-body-small" data-testid="s10-batch-timing">
    {p.stale && p.read.match ? "This approved batch can still execute after the settings change. " : ""}
    {at === undefined ? "Unlock time unverified. " : <>
      {now < at ? "Scheduled to unlock " : "Scheduled unlock was "}
      <time dateTime={new Date(at).toISOString()}>{unlockDate(at)}</time>.{" "}
    </>}
    The chain clock determines when a member with Execute can run each remaining item in order.
  </p>;
  const staleConfig = p.stale && p.kind === "config";
  const votes = cancellationVotes(p.cancelled, snapshot.members.map(m => m.key));
  const me = !isWatchOnly(viewer) && memberOf(snapshot, viewer.key);
  const voted = me && votes.includes(me.key);
  const count = `${votes.length} of ${snapshot.threshold} votes to cancel`;
  const votedNames = votes.map(key => memberOf(snapshot, key)?.label || shortKey(key));
  const specific = conditions(p);
  return (
    <section className="pd-timing os-card" aria-label="Execution and cancellation" data-testid="s10-timing">
      <div>
        <h2 className="os-t-label">
          {at !== undefined
            ? <>{now < at ? "Unlocks" : "Scheduled unlock"} <time dateTime={new Date(at).toISOString()}>{unlockDate(at)}</time></>
            : staleConfig ? "Stale settings change" : "Unlock time unverified"}
        </h2>
        <p className="os-t-body-small">
          {staleConfig ? "Settings changed. This proposal can no longer execute."
            : at === undefined ? "Refresh to check the current time lock."
            : <>
                {p.stale ? "This stale vault approval survives the settings change. " : ""}
                {snapshot.timeLockSec > 0 ? `${duration(snapshot.timeLockSec)} after approval. ` : "No time lock. "}
                A member with Execute must run it. The chain clock decides when.
              </>}
          {specific && !staleConfig ? ` ${specific}` : null}
        </p>
      </div>
      <div>
        <h3 className="os-t-label" data-testid="s10-cancel-count">{count}</h3>
        <p className="os-t-body-small">
          {voted ? "You voted to cancel. " : me && !me.vote ? "Your key cannot vote. " : ""}
          Members with Vote can vote to cancel until execution, including during the lock.
          {!staleConfig && snapshot.threshold > 1 ? " A partial vote doesn’t pause execution." : null}
        </p>
        {votes.length ? <p className="os-t-caption">{votedNames.join(" · ")}</p> : null}
        {votes.length < p.cancelled.length && <p className="os-t-caption">Votes from former members drop out at the next cancellation vote.</p>}
      </div>
    </section>
  );
}
