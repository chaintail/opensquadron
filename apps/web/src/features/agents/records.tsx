import { useMemo, useState } from "react";
import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import type { Briefing, BriefingLink } from "@opensquadron/contracts";
import { sha256Hex } from "@opensquadron/txcheck";
import { POLICY_RULES, canonicalJson } from "@opensquadron/contracts/agentic";
import type { AgentRunRecord } from "@opensquadron/contracts/agentic";
import { Button, Glyph, SourceChip, usd } from "@opensquadron/ui-web";
import { Link } from "../../app/index.ts";
import { formatUnit, splitRule } from "../../panels/why/model.ts";
import { verifyRunProposal } from "../../panels/why/proof.ts";
import { FRESH_MS } from "../assets/model.ts";
import { BRIEF_ID, RUN_ID, AgentIssue } from "./client.ts";
import { Attribution, CopyValue, Loading, Problem, Section, Stamp } from "./common.tsx";
import { briefingPath, changed, outcome, runPath, trigger, words } from "./model.ts";
import type { Workspace } from "./workspace.ts";

function ruleInfo(rule: string, current: string, limit: string) {
  const d = splitRule(rule);
  const unit = d ? POLICY_RULES[d.id].unit : null;
  const withUnit = (value: string) => unit ? formatUnit(unit, value) : value;
  return {
    name: d ? words(d.id) + (d.subject ? " · " + d.subject : "") : words(rule),
    observed: withUnit(current), bound: withUnit(limit),
  };
}

function ProposalCheck({ work, run }: { work: Workspace; run: AgentRunRecord }) {
  const { agent, session, settings, multisig } = work;
  // A corrected record may retain its run ID, input hash and signature. Bind the
  // result to all plan bytes and the exact creator without logging private inputs.
  const recordHash = useMemo(() => sha256Hex(new TextEncoder().encode(canonicalJson(run))), [run]);
  const proof = useQuery({
    queryKey: ["agent-proposal", work.scope, work.readWindow, recordHash, agent?.key, agent?.state,
      settings.network, agent?.createdAt],
    queryFn: ({ signal }) => verifyRunProposal({ settings, multisig, wallet: session.wallet!, agent: agent!, run, signal }),
    enabled: !!agent && !!session.wallet && work.privateAccess && !!run.proposal,
    retry: false, gcTime: 0, staleTime: 0,
  });
  if (!run.proposal) return null;
  const result = proof.data;
  return <Section title="Proposal" id="s24-proposal">
    {agent && proof.isPending ? <Loading label="Matching the instructions with Solana…" /> :
      proof.isSuccess && result?.ok ? <>
        <p className="ag-ok">Instructions match the proposal on Solana at slot {result.slot}.</p>
        <p className="ag-muted">The agent’s explanation and source readings come from its service.</p>
        <Link className="ag-primary" data-testid="s24-open" to={work.base + "/proposals/" + result.index}>
          Open proposal #{result.index}
        </Link>
      </> : <>
        <p className="ag-warning" role="status">
          {result && !result.ok && result.reason === "membership"
            ? "Current membership could not be verified."
            : "Couldn’t match this report to a proposal on Solana."}
        </p>
        <div className="ag-links">
          {agent && <Button tone="line" small onClick={() => void proof.refetch()} disabled={proof.isFetching}>Check again</Button>}
          <Link to={work.base + "/proposals"}>Review proposals</Link>
        </div>
      </>}
    <details>
      <summary>Reported signature</summary>
      <CopyValue label="reported signature" value={run.proposal.sig} />
    </details>
  </Section>;
}

function ExportRecord({ run }: { run: AgentRunRecord }) {
  const [failure, setFailure] = useState(false);
  return <>
    <Button tone="line" testId="s24-export" onClick={() => {
      setFailure(false);
      try {
        const data = new Blob([JSON.stringify(run, null, 2)], { type: "application/json" });
        const url = URL.createObjectURL(data);
        try {
          const link = document.createElement("a");
          link.href = url;
          link.download = "agent-run-" + run.runId + ".json";
          link.click();
        } finally { setTimeout(() => URL.revokeObjectURL(url), 10_000); }
      } catch { setFailure(true); }
    }}>Download JSON</Button>
    <p className="ag-muted os-t-caption" role="status">{failure ?
      "Couldn’t save this record. Try again in a browser that allows downloads." :
      "Includes this run’s private inputs and plans. Store the file securely."}</p>
  </>;
}

function Run({ work, run }: { work: Workspace; run: AgentRunRecord }) {
  const options = [...run.options].sort((a, b) => Number(b.id === run.chosen?.id) - Number(a.id === run.chosen?.id));
  const checks = [...run.evaluations].sort((a, b) => Number(b.state === "breach") - Number(a.state === "breach"));
  const key = run.chosen;
  return <article className="ag-stack" data-testid="s24">
    <header className="ag-stack ag-tight">
      <h1 className="os-t-title" data-testid="s24-result">{outcome(run.status)}</h1>
      <p className="ag-muted" data-testid="s24-trigger">{trigger(run.trigger)} · <Stamp at={run.at} /></p>
      {run.error && <p role="alert" className="ag-warning">Service report · <bdi>{run.error}</bdi></p>}
    </header>
    <Section title="Policy checks" id="s24-rule" action={<Link to={work.base + "/policy"}>Current policy</Link>}>
      {!checks.length && <p className="ag-muted">No policy evaluations were recorded.</p>}
      <div className="ag-rows">
        {checks.map((item, i) => {
          const info = ruleInfo(item.rule, item.current, item.limit);
          return <div className="ag-row" key={i}>
            <span><strong><bdi>{info.name}</bdi></strong><small>{item.onChain ? "On chain" : "Policy"} · Limit {info.bound}</small></span>
            <span className={item.state === "breach" ? "ag-warning" : "ag-result"} title={item.current}>
              {info.observed}<small>{item.state === "breach" ? "Breach" : "Within limit"}</small>
            </span>
          </div>;
        })}
      </div>
    </Section>
    <Section title="Inputs" id="s24-inputs">
      <p className="ag-muted">Readings at the time of this run</p>
      {!run.inputs.length && <p>No readings recorded.</p>}
      <div className="ag-rows">
        {run.inputs.map((item, i) => <div className="ag-reading" key={i} data-testid={"s24-input-" + item.name}>
          <span><bdi>{words(item.name)}</bdi></span>
          <strong className="os-t-mono-small"><bdi>{item.value}</bdi></strong>
          <span>
            <SourceChip reading={item} now={run.at} freshMs={FRESH_MS[item.source]} />
            {item.observedAt > run.at && <small className="ag-warning">After run time</small>}
          </span>
        </div>)}
      </div>
      {run.inputs.some(r => r.source === "coingecko") && <Attribution id="s24-attribution" />}
    </Section>
    <Section title="Options" id="s24-options">
      {!options.length && <p className="ag-muted">No action was considered.</p>}
      <div className="ag-rows">
        {options.map(opt => <details key={opt.id} data-testid={"s24-option-" + opt.id}>
          <summary><bdi>{opt.summary}</bdi>{key?.id === opt.id &&
            <span className="ag-badge" data-testid="s24-chosen"><Glyph name="check" /> Chosen</span>}</summary>
          <p className="ag-muted">Vault {opt.plan.vaultIndex} · {opt.plan.instructions.length} instructions · <bdi>{opt.id}</bdi></p>
          {Object.entries(opt.effect).map(([k, v]) =>
            <p className="ag-line" key={k}><bdi>{words(k)}</bdi><span className="os-t-mono-small">{v}</span></p>)}
        </details>)}
      </div>
    </Section>
    <Section title="Choice" id="s24-choice">
      {key ? <>
        <p className="ag-muted">{key.by === "rule" ? "Rule engine" : "Model"}{key.model && <> · <bdi>{key.model}</bdi></>} · <bdi>{key.id}</bdi></p>
        <p data-testid="s24-reason"><bdi>{key.reason}</bdi></p>
      </> : <p className="ag-muted">No option was chosen.</p>}
    </Section>
    {run.proposal && <ProposalCheck work={work} run={run} />}
    <Section title="Record" id="s24-record">
      <p>Run ID</p><CopyValue label="run ID" value={run.runId} />
      <p>Reported policy hash</p><CopyValue label="policy hash" value={run.policyHash} id="s24-policy-hash" />
      <p>Inputs hash · matches the included readings</p><CopyValue label="inputs hash" value={run.inputsHash} id="s24-inputs-hash" />
      <ExportRecord run={run} />
    </Section>
  </article>;
}

interface Line { label: string; note?: string; value: string; link: BriefingLink }
function Block({ work, title, id, empty, rows }: {
  work: Workspace; title: string; id: string; empty: string; rows: Line[];
}) {
  const [all, setAll] = useState(false);
  return <Section title={title} id={"s25-" + id}>
    {!rows.length && <p className="ag-muted">{empty}</p>}
    <div className={"ag-rows" + (!all ? " ag-folded" : "")}>
      {rows.map((row, i) => <Link key={i} className="ag-row ag-route" to={briefingPath(work.base, row.link)}>
        <span><strong><bdi>{row.label}</bdi></strong>{row.note && <small><bdi>{row.note}</bdi></small>}</span>
        <span className="ag-result"><bdi>{row.value}</bdi></span><Glyph name="right" />
      </Link>)}
      {rows.length > 3 && <div className={rows.length > 5 ? "ag-expand" : "ag-expand ag-narrow"}>
        <Button tone="quiet" small aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? "Show fewer" : "Show all " + rows.length}
        </Button>
      </div>}
    </div>
  </Section>;
}

function Report({ work, report }: { work: Workspace; report: Briefing }) {
  const { nav, previousAt, summary } = report;
  const diff = nav.changeUsd;
  return <article className="ag-stack" data-testid="s25">
    <header className="ag-stack ag-tight">
      <h1 className="os-t-heading">Treasury briefing</h1>
      <p className="ag-muted" data-testid="s25-time"><Stamp at={report.at} /></p>
    </header>
    <div className="os-card ag-card ag-nav" data-testid="s25-nav">
      <p className="ag-muted">Net asset value</p>
      <strong className="os-t-display">{usd(nav.navUsd, "halfEven")}</strong>
      {diff !== null && previousAt !== null && <p>{usd(diff, "halfEven", "always")} since <Stamp at={previousAt} /></p>}
      {nav.runwayMonths !== undefined && <p>Runway · {formatUnit("months", nav.runwayMonths)}</p>}
      {summary && <div className="ag-summary" data-testid="s25-summary">
        <small>{summary.writer === "model" ? "Model summary" : "Summary"}</small><p><bdi>{summary.text}</bdi></p>
      </div>}
      {nav.priceSources.includes("coingecko") && <Attribution id="s25-attribution" />}
    </div>
    <Block work={work} title="Changes" id="changes" empty={previousAt ? "No changes reported." : "This is the first briefing."}
      rows={report.changes.map(row => {
        const [label, value] = changed(row);
        return { label, value, link: row.link };
      })} />
    <Block work={work} title="Policy breaches" id="breaches" empty="No breaches reported."
      rows={report.breaches.map(row => {
        const info = ruleInfo(row.rule, row.current, row.limit);
        return { label: info.name, note: (row.onChain ? "On chain" : "Policy") + " · Limit " + info.bound, value: info.observed, link: row.link };
      })} />
    <Block work={work} title="Awaiting action" id="pending" empty="No pending proposals reported."
      rows={report.pending.map(row => ({ label: "Proposal #" + row.transactionIndex, value: row.status === "active" ? "Needs votes" : "Ready for review", link: row.link }))} />
    <Block work={work} title="Agent activity" id="agent" empty="No activity reported."
      rows={report.agent.map(row => ({ label: outcome(row.status), value: row.verdict ? words(row.verdict) : "View run", link: row.link }))} />
    <p className="ag-muted os-t-caption">This snapshot reflects the service’s report when it ran. Check current figures before acting.</p>
    {report.runId && <Link to={runPath(work.base, report.runId)}>Open the run behind this briefing</Link>}
  </article>;
}

export function RecordScreen({ work, kind, id }: { work: Workspace; kind: "run" | "briefing"; id: string }) {
  const valid = (kind === "run" ? RUN_ID : BRIEF_ID).test(id);
  const record = useQuery({
    queryKey: ["agent-record", work.scope, work.readWindow, work.multisig, kind, id],
    queryFn: async ({ signal }): Promise<AgentRunRecord | Briefing> => kind === "run"
      ? work.client!.run(id, signal) : work.client!.briefing(id, signal),
    enabled: work.readWindow !== null && work.privateAccess && valid, gcTime: 0, retry: false, staleTime: 0,
  });
  if (!work.privateAccess || work.readWindow === null) return null;
  let content: ReactNode;
  if (!valid) content = <Problem error={new AgentIssue("missing")} />;
  else if (record.isError) content = <Problem error={record.error} retry={() => void record.refetch()} />;
  else if (record.isPending) content = <Loading label={"Loading " + kind + "…"} />;
  else content = "id" in record.data ? <Report report={record.data} work={work} /> : <Run run={record.data} work={work} />;
  return <div className="ag-record">{content}</div>;
}
