import type { SquadronSnapshot } from "@opensquadron/contracts";
import { Glyph } from "@opensquadron/ui-web";
import { Link } from "../../app/index.ts";
import { detailHref, proposalsHref } from "../proposals/model.ts";
import { proposalTitle } from "../proposals/Strip.tsx";
import { unlockDate } from "../proposals/timing.ts";
import { ruleSummary } from "./impact.ts";
import type { Impact, Rule, Wait } from "./impact.ts";

function Schedule({ at }: { at: number }) {
  return <time dateTime={new Date(at).toISOString()}>{unlockDate(at)}</time>;
}

function Item({ wait, rule, threshold }: { wait: Wait; rule: Rule; threshold: number }) {
  const { proposal, current, proposed, votes } = wait;
  const title = proposalTitle(proposal);
  return (
    <li data-testid={`wc-wait-${proposal.index}`}>
      <Link className="wc-review os-t-label" to={detailHref(proposal.multisig, proposal.index, "active")}>
        <span>Review #{proposal.index} {title}</span>
        <Glyph name="right" />
      </Link>
      {proposal.stale ? <p className="os-t-caption">Still approved after a settings change</p> : null}
      <dl className="wc-schedule">
        <div>
          <dt>{rule.op === "changeThreshold" ? "Wait ends as before" : "Current wait ends"}</dt>
          <dd><Schedule at={current} /></dd>
        </div>
        {rule.op === "setTimeLock" ? (
          <div>
            <dt>After the change</dt>
            <dd>{proposed <= current ? "No wait left" : <>Wait until <Schedule at={proposed} /> if still in the future</>}</dd>
          </div>
        ) : (
          <div>
            <dt>Votes to cancel</dt>
            <dd>{votes} of {threshold} now, {votes} of {rule.newThreshold} after the change</dd>
          </div>
        )}
      </dl>
      {rule.op === "setTimeLock" ? (
        <p className="os-t-caption">{votes} of {threshold} {threshold === 1 ? "vote" : "votes"} to cancel</p>
      ) : null}
      {rule.op === "changeThreshold" && votes >= rule.newThreshold ? (
        <p className="os-t-caption">Even with enough votes recorded, cancellation needs another eligible vote.</p>
      ) : null}
    </li>
  );
}

export function ImpactPanel({ rule, snapshot, impact, route, refresh }: {
  rule: Rule;
  snapshot: SquadronSnapshot;
  impact: Impact;
  route: string;
  refresh?: () => void;
}) {
  const { coverage, waits } = impact;
  const shorter = rule.op === "setTimeLock" && rule.newTimeLock < snapshot.timeLockSec;
  const items = waits.map((wait) => <Item key={wait.proposal.index} wait={wait} rule={rule} threshold={snapshot.threshold} />);
  return (
    <section className="wc-card os-card wc-impact os-t-body-small" aria-labelledby="wc-impact-title" data-testid="wc-impact" data-coverage={coverage}>
      <h2 id="wc-impact-title" className="wc-card__title">Approved vault proposals</h2>
      {coverage === "unknown" ? (
        <p role="status">Waits unavailable. Check current permissions, votes and timing before proposing a change.</p>
      ) : (
        <>
          <p aria-live="polite" data-testid="wc-rule-summary">{ruleSummary(rule, snapshot)}</p>
          {rule.op === "setTimeLock" ? (
            <p>{shorter
              ? "For proposals already approved, the current wait ends by then. Proposals approved while this change waits may unlock sooner."
              : "The new wait starts from each original approval. It cannot undo an execution."}</p>
          ) : null}
          {coverage === "partial" ? (
            <p className="wc-partial" role="status">Partial history. These estimates cover only the approvals we could check. Other approvals may exist.</p>
          ) : null}
          {items.length > 0 ? (
            <>
              <ul className="wc-rows">{items.slice(0, 3)}</ul>
              {items.length > 3 ? (
                <details>
                  <summary>More approvals ({items.length - 3})</summary>
                  <ul className="wc-rows">{items.slice(3)}</ul>
                </details>
              ) : null}
              <p className="os-t-caption">Estimates use the chain approval time. The chain clock and execution checks decide when a member with Execute can act.</p>
            </>
          ) : coverage === "known" ? (
            <p>No approved vault proposals in this read.</p>
          ) : null}
        </>
      )}
      <p>To stop a proposal, members with Vote must cancel it before execution. Fewer votes than the threshold won’t pause it.</p>
      <div className="wc-impact-links">
        <Link className="wc-review os-t-label" to={proposalsHref(route, "active")}>
          Review open proposals <Glyph name="right" />
        </Link>
        {coverage !== "known" && refresh ? <button type="button" className="wc-review os-t-label" onClick={refresh}>Refresh</button> : null}
      </div>
    </section>
  );
}
