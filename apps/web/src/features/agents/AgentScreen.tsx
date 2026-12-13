import { useEffect, useRef } from "react";
import { Button, Glyph } from "@opensquadron/ui-web";
import { Link, usePushedScreen } from "../../app/index.ts";
import { Access } from "./common.tsx";
import { Activity } from "./activity.tsx";
import { Dashboard } from "./Dashboard.tsx";
import { RecordScreen } from "./records.tsx";
import { useWorkspace } from "./workspace.ts";
import type { View } from "./route.tsx";
import "./agents.css";

interface Props {
  heading: Record<View, string>;
  multisig: string;
  view: View;
  id: string;
}

export default function Screen({ heading, multisig, view, id }: Props) {
  const title = heading[view];
  const work = useWorkspace(multisig);
  const { root, scope } = work;
  const detail = view === "run" || view === "briefing";
  const back = view === "run" ? root + "/runs" : view === "briefing" ? root + "/briefings" : root;
  const backLabel = view === "run" ? "Runs" : view === "briefing" ? "Briefings" : "Agents";
  const pushed = usePushedScreen(view === "home" ? null : { title, back, backLabel });
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { ref.current?.focus({ preventScroll: true }); }, [view, id, multisig]);
  return <div className={"ag-page ag-stack" + (detail ? " ag-detail" : "")} ref={ref}
    tabIndex={-1} data-testid="s22" aria-label={title}>
    <header className="ag-page-head ag-line">
      {detail ? (!pushed ? <Link to={back} className="ag-back"><Glyph name="back" />{backLabel}</Link> :
        <span className="os-sr">{backLabel}</span>) :
        <h1 className={pushed ? "os-sr" : "os-t-title"}>{title}</h1>}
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
