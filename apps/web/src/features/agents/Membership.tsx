import { useState } from "react";
import { Button } from "@opensquadron/ui-web";
import { describeConfigActions } from "@opensquadron/decode";
import { Dialog, Link } from "../../app/index.ts";
import { BeforeAfter, RemoveChecks } from "../members-change/Checks.tsx";
import { CreateSheet } from "../members-change/CreateSheet.tsx";
import { sameControlState } from "../members-change/engine.ts";
import type { PendingConfig } from "../members-change/engine.ts";
import { approvedStaying, limitsNaming, makesStale, openCount } from "../members-change/model.ts";
import { C } from "../members-change/words.ts";
import "../members-change/members-change.css";
import type { Authority } from "./authority.ts";
import type { Agent } from "./client.ts";
import { AgentIssue, reviewed } from "./client.ts";
import { CopyValue, Problem } from "./common.tsx";
import { linkedChange, membershipChange } from "./model.ts";
import { useOperation } from "./workspace.ts";
import type { Workspace } from "./workspace.ts";

type Review = { authority: Authority; change: NonNullable<ReturnType<typeof membershipChange>>; agent: Agent };

export function Membership({ work, agent, auth }: { work: Workspace; agent: Agent; auth: Authority }) {
  const [open, setOpen] = useState<"preview" | "sign" | null>(null);
  const [review, setReview] = useState<Review | null>(null);
  const [pending, setPending] = useState<PendingConfig | null>(null);
  const [error, setError] = useState<unknown>();
  const [checking, setChecking] = useState(false);
  const run = useOperation(work.scope);
  const { snapshot, permissions, rows, canPropose } = auth;
  const add = !permissions.member;
  const op = add ? "add" : "remove";
  const existing = rows && linkedChange(rows, agent.key, work.multisig, op);
  const change = snapshot && membershipChange(op, agent.key, snapshot);
  const stop = auth.issue ?? (!canPropose ? "A member with Propose permission can request this change." :
    !rows ? "Refresh the current proposals to check for an existing request." :
    existing ? "A change for this key is already pending." :
    !change ? "Review the permissions and spending limits in Members first." : null);
  const a = review?.authority;
  const frozen = a?.snapshot;
  const stale = !!stop || !review || !a || !snapshot || !frozen || !sameControlState(frozen, snapshot) ||
    a.device !== auth.device || reviewed(agent) !== reviewed(review.agent);
  const close = () => {
    if (checking) return;
    if (!pending) setReview(null);
    if (open === "sign") auth.refresh();
    setOpen(null);
    setError(null);
  };
  function prepare() {
    if (!review || stale || checking) return;
    setChecking(true);
    setError(null);
    void run(async signal => {
      await auth.verify(signal, "membership");
      const current = await work.client!.status(signal);
      if (!current || reviewed(current) !== reviewed(review.agent)) throw new AgentIssue("changed");
    }, () => { setChecking(false); setOpen("sign"); }, e => { setError(e); setChecking(false); });
  }
  if (!work.privateAccess) return null;
  return <>
    {pending ? <Button tone="line" small onClick={() => setOpen("sign")}>Check proposal status</Button> :
      existing ? <Link to={work.base + "/proposals/" + existing.index}>Waiting for #{existing.index}</Link> :
      !snapshot ? null :
      <div className="ag-stack ag-tight">
        <div className="ag-links">
          {canPropose && <Button tone={add ? "primary" : "quiet"} testId={add ? "s22-add-member" : "s22-remove"}
            small disabled={!!stop || !change} onClick={() => {
              if (!change || stop) return;
              setReview({ authority: auth, change, agent });
              setOpen("preview");
            }}>{add ? "Propose membership" : "Remove agent"}</Button>}
          <Link to={work.base + "/members"}>View members</Link>
        </div>
        {stop && (add || canPropose) && <small>{stop}</small>}
      </div>}
    {open === "preview" && review && a && a.rows && frozen && <Dialog open onClose={close}
      title={a.permissions.member ? "Remove agent" : "Propose membership"}>
      <div className="ag-sheet ag-stack">
        <CopyValue label="agent address" value={review.agent.key} />
        <p>{a.permissions.member ?
          "Removal takes effect after the proposal is approved and executed. Pause the service separately to stop new runs." :
          "The service holds this key. The proposal grants Propose only. Voting and execution stay with members."}</p>
        <BeforeAfter actions={describeConfigActions(review.change.shown, frozen)} nameOf={a.nameOf} loading={false} />
        {a.permissions.member && <RemoveChecks limits={limitsNaming(frozen, review.agent.key)}
          approved={approvedStaying(a.rows, review.agent.key)} proposals={a.rows} nameOf={a.nameOf} leaving={review.agent.key} />}
        {makesStale(review.change.shown) && <p className="ag-warning">{C.stale(openCount(a.rows))}</p>}
        {error != null && <Problem error={error} />}
        {stale && <p className="ag-warning" role="alert">Close this review and refresh the squadron before continuing.</p>}
        <Button tone="primary" wide testId={a.permissions.member ? "s22-remove-create" : "s22-add-create"}
          disabled={checking || stale} onClick={prepare}>{checking ? "Checking…" : "Review proposal"}</Button>
        <Button tone="line" wide disabled={checking} onClick={close}>Cancel</Button>
      </div>
    </Dialog>}
    {open === "sign" && review && a?.device && a.key && frozen &&
      <CreateSheet open blocked={stale} onClose={close}
        device={a.device} known={a.known} input={{ creator: a.key, ...review.change }}
        pending={pending} onPendingChange={setPending} snapshot={frozen} nameOf={a.nameOf} routeMultisig={work.multisig} />}
  </>;
}
