import "../../data/live/runtime.ts";
import "@opensquadron/ui-tokens/tokens.css";
import { useEffect, useRef } from "react";
import { Button, Glyph } from "@opensquadron/ui-web";
import { isAddress, Link, useParams, usePushedScreen } from "../../app/index.ts";
import { Access } from "./common.tsx";
import { Activity } from "./activity.tsx";
import { Dashboard } from "./Dashboard.tsx";
import { RecordScreen } from "./records.tsx";
import { useWorkspace } from "./workspace.ts";
import "./agents.css";

type View = "home" | "runs" | "run" | "briefings" | "briefing";
const heading = { home: "Agents", runs: "Runs", run: "Run details", briefings: "Briefings", briefing: "Briefing" };

function Screen({ multisig, view, id }: { multisig: string; view: View; id: string }) {
  const work = useWorkspace(multisig);
  const { root, scope } = work;
  const detail = view === "run" || view === "briefing";
  const back = view === "run" ? root + "/runs" : view === "briefing" ? root + "/briefings" : root;
  const backLabel = view === "run" ? "Runs" : view === "briefing" ? "Briefings" : "Agents";
  const pushed = usePushedScreen(view === "home" ? null : { title: heading[view], back, backLabel });
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { ref.current?.focus({ preventScroll: true }); }, [view, id, multisig]);
  return <div className={"ag-page ag-stack" + (detail ? " ag-detail" : "")} ref={ref}
    tabIndex={-1} data-testid="s22" aria-label={heading[view]}>
    <header className="ag-page-head ag-line">
      {detail ? (!pushed ? <Link to={back} className="ag-back"><Glyph name="back" />{backLabel}</Link> :
        <span className="os-sr">{backLabel}</span>) :
        <h1 className={pushed ? "os-sr" : "os-t-title"}>{heading[view]}</h1>}
      {!detail && <nav className="ag-tabs" aria-label="Agent views">
        {(["home", "runs", "briefings"] as const).map(v => <Link key={v} to={root + (v === "home" ? "" : "/" + v)}
          aria-current={v === view ? "page" : undefined}>{v === "home" ? "Overview" : heading[v]}</Link>)}
      </nav>}
      {work.session.state === "active" && <Button tone="quiet" small testId="s22-sign-out" onClick={work.session.signOut}>
        Sign out
      </Button>}
    </header>
    <div key={scope + "-" + view + "-" + id} className="ag-body">
      {view === "home" ? <Dashboard work={work} /> : !work.privateAccess ? <Access work={work} /> :
        view === "runs" || view === "briefings" ? <Activity work={work} kind={view} /> :
        <RecordScreen work={work} kind={view} id={id} />}
    </div>
  </div>;
}

function Agents({ view }: { view: View }) {
  const { multisig = "", runId = "", briefingId = "" } = useParams();
  if (!isAddress(multisig)) return <p role="alert">Open a valid squadron to view its agent.</p>;
  return <Screen key={multisig} view={view} multisig={multisig} id={view === "run" ? runId : briefingId} />;
}

export const path = "/s/:multisig/agents";
export const title = "Agents";
export const nav = { order: 61 };
export const element = <Agents view="home" />;
export const routes = [
  { path: path + "/runs", title: heading.runs, element: <Agents view="runs" /> },
  { path: path + "/runs/:runId", title: heading.run, element: <Agents view="run" /> },
  { path: path + "/briefings", title: heading.briefings, element: <Agents view="briefings" /> },
  { path: path + "/briefings/:briefingId", title: heading.briefing, element: <Agents view="briefing" /> },
];
