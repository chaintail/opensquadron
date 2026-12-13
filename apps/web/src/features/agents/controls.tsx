import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { AgentDuty } from "@opensquadron/contracts/agentic";
import { Button } from "@opensquadron/ui-web";
import { rememberAgent, roleScope } from "../../data/live/agentAuthority.ts";
import { Dialog } from "../../app/index.ts";
import type { Authority } from "./authority.ts";
import { AgentIssue, reviewed, sameDuties } from "./client.ts";
import type { Agent, RecordedRun } from "./client.ts";
import { CopyValue, Problem, Section, Stamp } from "./common.tsx";
import { DUTIES } from "./model.ts";
import { useOperation } from "./workspace.ts";
import type { Workspace } from "./workspace.ts";

type Operation = "pause" | "resume" | "duties" | "run";
const labels = { pause: "Pause agent", resume: "Resume agent", duties: "Save duties", run: "Run now" };
const progress = { pause: "Pausing…", resume: "Resuming…", duties: "Saving…", run: "Running…" };
const results = { pause: "The service confirmed the pause.", resume: "The service confirmed the agent is active.",
  duties: "The service saved your duties." };
const dutyIds = Object.keys(DUTIES) as AgentDuty[];

function DutyFields({ value, change, disabled }: {
  value: AgentDuty[]; change: (value: AgentDuty[]) => void; disabled: boolean;
}) {
  return <fieldset className="ag-fields" disabled={disabled}>
    <legend className="os-sr">Agent duties</legend>
    {dutyIds.map(id => <label key={id} className="ag-switch">
      <span><strong>{DUTIES[id].title}</strong><small>{DUTIES[id].help}</small></span>
      <input type="checkbox" role="switch" checked={value.includes(id)} aria-label={DUTIES[id].title}
        data-testid={"s22-duty-" + id} onChange={e => change(e.target.checked ? [...value, id] : value.filter(v => v !== id))} />
    </label>)}
  </fieldset>;
}

function ServiceScope({ work, agent }: { work: Workspace; agent?: Agent }) {
  return <div className="ag-scope ag-stack ag-tight">
    <p className="ag-muted">Hosted by <bdi>{work.settings.serverUrl}</bdi></p>
    <p className="ag-muted">Squadron</p>
    <CopyValue label="squadron address" value={work.multisig} />
    {agent && <>
      <p className="ag-muted">Agent key</p><CopyValue label="agent key" value={agent.key} />
    </>}
  </div>;
}

export function Setup({ work }: { work: Workspace }) {
  const [show, setShow] = useState(false);
  const [name, setName] = useState("Treasury agent");
  const [duties, setDuties] = useState<AgentDuty[]>(["audit", "briefing"]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const run = useOperation(work.scope);
  const valid = name.trim().length > 0 && !/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(name);
  function create() {
    if (busy || !work.client || !work.privateAccess || !valid) return;
    setBusy(true);
    setError(null);
    void run(async signal => {
      const made = await work.client!.create({ label: name.trim(), duties }, signal);
      // Preserve the key created by this tab even if the follow-up status read fails.
      rememberAgent(roleScope(work.settings, work.multisig), made.key);
      const check = await work.client!.status(signal).catch(() => null);
      if (!check || check.key !== made.key || check.createdAt !== made.createdAt || check.state === "active" ||
        check.label !== made.label || !sameDuties(check.duties, made.duties)) throw new AgentIssue("uncertain");
    }, () => {
      setBusy(false);
      setShow(false);
      void work.status.refetch();
    }, e => { setError(e); setBusy(false); });
  }
  return <Section title="Add a treasury agent" id="s22-empty">
    <p>Get proposal checks and briefings from a hosted agent. It can suggest transactions. Members decide what to approve and execute.</p>
    <ol className="ag-steps">
      <li>Choose duties and create a hosted key.</li>
      <li>Review its address and propose membership.</li>
      <li>Check the policy before switching on treasury monitoring.</li>
    </ol>
    {work.privateAccess && <div><Button tone="primary" testId="s22-add" onClick={() => setShow(true)}>Add agent</Button></div>}
    {show && <Dialog open onClose={() => { if (!busy) setShow(false); }} title="Add agent">
      <div className="ag-stack ag-sheet">
        <label className="ag-stack ag-tight">Name
          <input className="ag-field" maxLength={64} value={name} disabled={busy} data-testid="s22-name"
            onChange={e => setName(e.target.value)} aria-invalid={!valid} />
        </label>
        {!valid && <p role="alert">Enter a name without hidden control characters.</p>}
        <DutyFields value={duties} change={setDuties} disabled={busy} />
        <ServiceScope work={work} />
        <p>The server keeps this key and may start scheduled checks using its configured provider. Charges may apply. Creating the key grants no on-chain permissions.</p>
        {error != null && <Problem error={error} retry={() => { setShow(false); void work.status.refetch(); }} />}
        <Button tone="primary" disabled={busy || !valid || !!error} onClick={create} testId="s22-create-key">
          {busy ? "Creating key…" : "Create hosted key"}
        </Button>
        <Button tone="line" disabled={busy} onClick={() => setShow(false)}>Cancel</Button>
      </div>
    </Dialog>}
  </Section>;
}

export function ServiceIssue({ work, pausedAt, confirmed }: {
  work: Workspace; pausedAt: number | null; confirmed: (at: number) => void;
}) {
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const run = useOperation(work.scope);
  function request() {
    if (!work.privateAccess || !work.client || busy || work.issue !== "rpc") return;
    setBusy(true);
    void run(signal => work.client!.pauseDuringOutage(signal), () => {
      setBusy(false);
      confirmed(Date.now());
      setShow(false);
      void work.status.refetch();
    }, e => { setError(e); setBusy(false); });
  }
  return <Section title={work.issue === "rpc" ? "Permissions unavailable" : "Agent key service offline"}>
    {work.privateAccess && work.issue === "rpc" && pausedAt ? <>
      <p role="status">The service confirmed the pause. <Stamp at={pausedAt} /></p>
      <p className="ag-muted">Current membership and balances are still unavailable.</p>
      <Button tone="line" onClick={() => void work.status.refetch()}>Refresh</Button>
    </> : <Problem error={work.status.error} retry={() => void work.status.refetch()} />}
    {work.privateAccess && work.issue === "rpc" &&
      <Button tone="line" testId="s22-pause" onClick={() => setShow(true)}>{pausedAt ? "Pause again" : "Request a pause"}</Button>}
    {show && <Dialog open title="Request a pause" onClose={() => { if (!busy) setShow(false); }}>
      <div className="ag-stack ag-sheet">
        <p>Ask the service to stop new runs for this squadron. Membership and existing proposals stay in place.</p>
        <ServiceScope work={work} />
        {error != null && <Problem error={error} />}
        <Button tone="primary" disabled={busy} testId="s22-confirm-pause" onClick={request}>{busy ? "Pausing…" : "Pause agent"}</Button>
        <Button tone="line" disabled={busy} onClick={() => setShow(false)}>Cancel</Button>
      </div>
    </Dialog>}
  </Section>;
}

interface Review { op: Operation; profile: Agent; duties: AgentDuty[] }
export interface ManualResult {
  multisig: string;
  key: string;
  createdAt: number;
  receipt: RecordedRun;
  statusAt: number;
}

export function useControls(work: Workspace, agent: Agent, auth: Authority, staleReceipt: boolean,
  setResult: (result: ManualResult | null) => void) {
  const [duties, setDuties] = useState(agent.duties);
  const [review, setReview] = useState<Review | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const run = useOperation(work.scope);
  const queries = useQueryClient();
  useEffect(() => { setDuties(agent.duties); }, [agent.duties]);
  const saved = sameDuties(agent.duties, duties);
  const toggling = agent.state === "paused" ? "resume" : "pause";
  const canRun = !staleReceipt && agent.state === "active" && !auth.watchStop;
  function blocked(op: Operation) {
    if (!work.privateAccess || !work.client) return true;
    if (op === "pause") return agent.state === "paused";
    if (staleReceipt) return true;
    if (op === "run") return !canRun;
    if (op === "resume") return agent.state !== "paused" || !!(agent.duties.includes("watch") ? auth.watchStop : auth.stopped);
    if (saved) return true;
    // Removing a duty or pausing must remain possible even if an agent is overprivileged.
    const enabling = duties.some(d => !agent.duties.includes(d));
    return enabling ? !!(duties.includes("watch") ? auth.watchStop : auth.stopped) : !auth.authorized;
  }
  function open(op: Operation) {
    if (busy || blocked(op)) return;
    setReview({ op, profile: agent, duties });
    setError(null);
    setMessage(null);
  }
  const outdated = review && (reviewed(review.profile) !== reviewed(agent) || blocked(review.op) ||
    (review.op === "duties" && !sameDuties(duties, review.duties)));
  function confirm() {
    if (!review || outdated || busy || !work.client || error) return;
    const { op, profile, duties: chosen } = review;
    const client = work.client;
    setBusy(true);
    void run(async signal => {
      if (op === "run") await auth.verify(signal, "watch");
      if (op === "resume") await auth.verify(signal, profile.duties.includes("watch") ? "watch" : "control");
      if (op === "duties" && chosen.some(d => !profile.duties.includes(d)))
        await auth.verify(signal, chosen.includes("watch") ? "watch" : "control");
      const patch = op === "run" ? { runNow: true } : op === "duties" ? { duties: chosen } : { paused: op === "pause" };
      const response = await client.update(profile, patch, signal);
      if (op === "run" && !response.runReceipt) throw new AgentIssue("runUncertain");
      if (op === "resume" && response.state !== "active") throw new AgentIssue("uncertain");
      return response;
    }, response => {
      setBusy(false);
      setReview(null);
      if (op !== "run") setMessage(results[op]);
      if (op === "run" && response.runReceipt) {
        setResult({ multisig: profile.multisig, key: profile.key, createdAt: profile.createdAt,
          receipt: response.runReceipt, statusAt: work.status.dataUpdatedAt });
      }
      void work.status.refetch();
      void queries.invalidateQueries({ queryKey: ["agent-activity", work.multisig, work.scope] });
    }, e => {
      if (op === "run" && e instanceof AgentIssue && e.issue === "runUncertain") {
        setResult(null);
        void queries.invalidateQueries({ queryKey: ["agent-activity", work.multisig, work.scope] });
      }
      setError(e);
      setBusy(false);
    });
  }
  const cancel = () => {
    if (busy) return;
    setReview(null);
    if (error) auth.refresh();
    setError(null);
  };
  const watching = review?.op === "run" || (review?.op === "duties" ? review.duties : agent.duties).includes("watch");
  const dialog = review && <Dialog open title={labels[review.op]} onClose={cancel}>
    <div className="ag-stack ag-sheet">
      <p className="os-t-heading"><bdi>{review.profile.label}</bdi></p>
      {review.op === "pause" ? <p>Stop new runs. Existing proposals and the key’s on-chain permissions remain in place.</p> : <>
        {review.op === "run" ?
          <p>Request one policy check now. Scheduled duties stay the same.</p> :
          <div className="ag-stack ag-tight">
            <p>{review.op === "resume" ? "Restart the saved duties." : "Replace the saved duties with this selection."}</p>
            {(review.op === "resume" ? review.profile.duties : review.duties).map(d => <strong key={d}>{DUTIES[d].title}</strong>)}
            {!(review.op === "resume" ? review.profile.duties : review.duties).length && <strong>No scheduled duties</strong>}
          </div>}
        {watching && <p>A policy check may create a proposal and use the agent’s SOL for rent and fees. Members vote and execute.</p>}
        {agent.mode === "model" && <p className="ag-warning">The service can send facts to <bdi>{agent.model || agent.provider}</bdi>. Provider charges may apply.</p>}
      </>}
      <ServiceScope work={work} agent={review.profile} />
      {outdated && <p className="ag-warning" role="alert">These settings changed. Close and review them again.</p>}
      {error != null && <Problem error={error} />}
      <Button tone="primary" wide disabled={busy || !!outdated || !!error} onClick={confirm} testId={"s22-confirm-" + review.op}>
        {busy ? progress[review.op] : labels[review.op]}
      </Button>
      <Button tone="line" wide disabled={busy} onClick={cancel}>{error ? "Close and refresh" : "Cancel"}</Button>
    </div>
  </Dialog>;
  const actions = work.privateAccess && <div className="ag-links" data-testid="s22-menu">
    {agent.state === "active" && <Button tone="primary" testId="s22-run-now" onClick={() => open("run")}
      disabled={busy || !canRun}>{busy && review?.op === "run" ? "Running…" : "Run now"}</Button>}
    <Button tone={toggling === "pause" ? "line" : "primary"} testId={"s22-" + toggling}
      onClick={() => open(toggling)} disabled={busy || blocked(toggling)}>
      {toggling === "pause" ? "Pause" : "Resume"}
    </Button>
  </div>;
  const fields = <Section title="Duties" id="s22-duties">
    <DutyFields value={duties} change={setDuties} disabled={busy || !work.privateAccess || !auth.authorized} />
    {!saved && work.privateAccess && <>
      <div className="ag-links">
        <Button small tone="primary" disabled={busy || blocked("duties")} onClick={() => open("duties")} testId="s22-save">Review duties</Button>
        <Button small tone="quiet" disabled={busy} onClick={() => setDuties(agent.duties)}>Reset</Button>
      </div>
      {blocked("duties") && <small>{auth.watchStop ?? "Refresh the agent before changing its duties."}</small>}
    </>}
  </Section>;
  const notice = message && <p role="status" className="ag-ok">{message}</p>;
  return { dialog, actions, fields, notice, busy };
}
