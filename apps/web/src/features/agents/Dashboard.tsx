import { useState } from "react";
import { Button, Glyph } from "@opensquadron/ui-web";
import { Link } from "../../app/index.ts";
import { Activity } from "./activity.tsx";
import { useAuthority } from "./authority.ts";
import type { Agent } from "./client.ts";
import { Access, CopyValue, Section, Stamp } from "./common.tsx";
import { ServiceIssue, Setup, useControls } from "./controls.tsx";
import type { ManualResult } from "./controls.tsx";
import { Membership } from "./Membership.tsx";
import { balanceLevel, rent, runPath } from "./model.ts";
import type { Workspace } from "./workspace.ts";

function Permission({ allow, label, extra = false }: { allow?: boolean | undefined; label: string; extra?: boolean }) {
  const status = allow === undefined ? "Unknown" : allow ? "Allowed" : "Off";
  return <div className={"ag-perm" + (extra && allow ? " ag-warning" : "")} data-testid={"s22-perm-" + label.toLowerCase()}>
    <small>{label}</small>
    <strong>{allow !== undefined && <Glyph name={allow ? "check" : "x"} />}{status}</strong>
  </div>;
}

function Configured({ work, agent, staleReceipt, setResult }: {
  work: Workspace; agent: Agent; staleReceipt: boolean; setResult: (result: ManualResult | null) => void;
}) {
  const auth = useAuthority(work, agent);
  const { permissions: access, snapshot } = auth;
  const controls = useControls(work, agent, auth, staleReceipt, setResult);
  const low = balanceLevel(agent.rentLamports);
  const state = agent.state === "paused" ? "Paused" : access.elevated ? "Review access" :
    snapshot && !access.member ? "Not a member" :
    agent.state === "active" && access.ok ? "Active" :
    agent.state === "notMember" && !snapshot ? "Awaiting membership" : "Check permissions";
  const charges = agent.mode === "model" ? "Model" : "Rules";
  const fund = work.privateAccess && access.ok && auth.canPropose;
  const policy = agent.approval;
  const needsPolicy = !auth.stopped && auth.watchStop && (agent.state === "active" || agent.duties.includes("watch"));
  return <>
    <div className="ag-layout">
      <Section title={agent.label} id="s22-card" className="ag-agent" action={
        <span className={"ag-badge" + (state === "Active" ? " ag-ok" : "")} data-testid="s22-state">{state}</span>}>
        <CopyValue value={agent.key} label="agent address" id="s22-key" />
        <div className="ag-permissions" aria-label="On-chain access">
          <Permission label="Propose" allow={snapshot ? !!access.member?.initiate : undefined} />
          <Permission label="Vote" allow={snapshot ? !!access.member?.vote : undefined} extra />
          <Permission label="Execute" allow={snapshot ? !!access.member?.execute : undefined} extra />
        </div>
        <div className="ag-line ag-muted os-t-caption">
          <span data-testid="s22-slot">{snapshot ? "On-chain permissions · Slot " + snapshot.slot : auth.issue}</span>
          <Button tone="quiet" small testId="s22-refresh" disabled={controls.busy}
            onClick={auth.refresh}>Refresh</Button>
        </div>
        {access.elevated && <div className="ag-alert" role="alert">
          <p>This key has access beyond Propose. Pause the agent and review its permissions.</p>
          {access.limits > 0 && <Link to={work.base + "/limits"}>Review spending limits</Link>}
          {snapshot?.configAuthority === agent.key && <p>The key also controls squadron settings.</p>}
        </div>}
        {snapshot && !access.elevated && !access.ok && <p className="ag-muted">
          {access.member ? "This key cannot propose." : "This key needs an approved and executed membership proposal before it can propose."}
        </p>}
        <dl className="ag-metrics">
          <div data-testid="s22-last-run"><dt>Last run</dt>
            <dd>{agent.lastRunAt ? <Stamp at={agent.lastRunAt} now={auth.now} /> : "No runs"}</dd></div>
          <div data-testid="s22-proposals"><dt>Proposals</dt><dd>{agent.proposalsCreated}</dd></div>
          <div data-testid="s22-rent"><dt>For rent</dt>
            <dd className={low === "low" ? "ag-warning" : ""}>{rent(agent.rentLamports)}</dd></div>
          <div data-testid="s22-mode"><dt>Mode</dt><dd>{charges}</dd></div>
        </dl>
        {work.privateAccess && <>
          {controls.actions}
          {controls.notice}
          {needsPolicy && <p className="ag-muted">{auth.watchStop} <Link to={work.base + "/policy"}>Review policy</Link></p>}
          {snapshot && !auth.authorized && <p className="ag-muted">Only a current member wallet can manage this agent.</p>}
          <Membership work={work} agent={agent} auth={auth} />
        </>}
      </Section>
      <div className="ag-sidebar ag-stack">
        {controls.fields}
        <Section title="Service" id="s22-service">
          <p>{agent.mode === "rule" ? "Runs with rules only" : <>Model · <bdi>{agent.model || agent.provider}</bdi></>}</p>
          <small><bdi>{work.settings.serverUrl}</bdi></small>
          <div className="ag-line">
            <span>{policy?.state === "approved" ?
              "Service reports " + policy.validSignatures + " of " + policy.threshold + " policy signatures" :
              policy?.state === "waitingForSignatures" ? "Waiting for policy signatures" :
              policy?.state === "noPolicy" ? "No active policy" : "Policy unverified"}</span>
            <Link to={work.base + "/policy"}>Policy</Link>
          </div>
        </Section>
        <Section title="Rent and fees" className="ag-rent">
          <strong className="os-t-heading">{rent(agent.rentLamports)}</strong>
          {low !== "ok" && <p className={low === "low" ? "ag-warning" : "ag-muted"}>
            {low === "low" ? "Very low balance. A proposal may fail." : "Low balance. Check rent before the next run."}
          </p>}
          <p className="ag-muted">The hosted key pays for proposals. SOL sent here leaves your vault and goes to this service.</p>
          {fund && <Link className="ag-secondary" data-testid="s22-fund"
            to={work.base + "/send?mint=SOL&recipient=" + encodeURIComponent(agent.key)}>Review funding transfer</Link>}
        </Section>
      </div>
      {work.privateAccess ? <Activity work={work} kind="runs" compact /> : <Access work={work} />}
    </div>
    {controls.dialog}
  </>;
}

export function Dashboard({ work }: { work: Workspace }) {
  // A failed public refetch temporarily replaces the outage card with a
  // loading state. Keep the receipt in the member scope across that transition.
  const [pausedAt, confirmed] = useState<number | null>(null);
  const [result, setResult] = useState<ManualResult | null>(null);
  // Keep the exact run link if a new status read fails or a scheduled run
  // becomes the latest. The route remounts this component on member changes.
  const linked = result && work.privateAccess && result.multisig === work.multisig && (
    work.agent ? work.agent.key === result.key && work.agent.createdAt === result.createdAt :
      work.issue === "rpc" || work.issue === "unconfigured"
  ) ? result : null;
  const staleReceipt = !!linked && (!work.agent ||
    (linked.receipt.statusRead === "before" && work.status.dataUpdatedAt <= linked.statusAt));
  const notice = linked && (
    <p role="status" data-testid="s22-run-receipt" className={staleReceipt ? "ag-warning" : "ag-ok"}>
      Run recorded. {staleReceipt && "Current agent status is unavailable. Refresh before running again. "}
      <Link to={runPath(work.base, linked.receipt.runId)}>Review the run</Link>
    </p>
  );
  if (work.agent) return <>
    {notice}
    <Configured work={work} agent={work.agent} key={work.agent.key + "-" + work.agent.createdAt}
      staleReceipt={staleReceipt} setResult={setResult} />
  </>;
  if (work.status.isSuccess || work.issue === "unconfigured" || work.issue === "rpc")
    return <div className="ag-layout">
      {notice}
      {work.status.isSuccess ? <Setup work={work} /> : <ServiceIssue work={work} pausedAt={pausedAt} confirmed={confirmed} />}
      {work.privateAccess ? <Activity work={work} kind="runs" compact /> : <Access work={work} />}
    </div>;
  return <Access work={work} />;
}
