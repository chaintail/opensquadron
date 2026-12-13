import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { Button, Glyph } from "@opensquadron/ui-web";
import { Link } from "../../app/index.ts";
import { memberUnavailable } from "../connect/MemberSessionProvider.tsx";
import { agentError } from "./client.ts";
import { elapsed, when } from "./model.ts";
import type { Workspace } from "./workspace.ts";

export function CopyValue({ label, value, id }: { label: string; value: string; id?: string }) {
  const [copy, setCopy] = useState<"idle" | "copied" | "failed">("idle");
  useEffect(() => {
    if (copy === "idle") return;
    const timer = setTimeout(() => setCopy("idle"), 2200);
    return () => clearTimeout(timer);
  }, [copy]);
  return <div className="ag-copy" data-testid={id}>
    <code className="os-t-mono-small" dir="ltr">{value}</code>
    <button type="button" aria-label={"Copy " + label} className="ag-copy-button" onClick={() => {
      void (async () => {
        try { await navigator.clipboard.writeText(value); setCopy("copied"); }
        catch { setCopy("failed"); }
      })();
    }}><Glyph name={copy === "copied" ? "check" : "copy"} /></button>
    <span className={copy === "failed" ? "ag-warning" : "os-sr"} role="status">
      {copy === "copied" ? "Copied" : copy === "failed" ? "Select and copy the text instead." : ""}
    </span>
  </div>;
}

export function Stamp({ at, now }: { at: number; now?: number }) {
  return <time dateTime={new Date(at).toISOString()} title={when(at)}>
    {now !== undefined && at <= now ? elapsed(at, now) + " ago" : when(at)}
  </time>;
}

export function Section({ title, action, id, children, className = "" }: {
  title: string; action?: ReactNode; id?: string; children: ReactNode; className?: string;
}) {
  return <section className={"os-card ag-card " + className} data-testid={id} aria-label={title}>
    <div className="ag-line"><h2 className="os-t-heading">{title}</h2>{action}</div>{children}
  </section>;
}

export function Loading({ label }: { label: string }) {
  return <p className="ag-loading ag-muted os-t-body" role="status">{label}</p>;
}

export function Problem({ error, retry }: { error: unknown; retry?: () => void }) {
  return <div className="ag-alert" role="alert">
    <p className="os-t-body">{agentError(error)}</p>
    {retry && <Button tone="line" small onClick={retry}>Try again</Button>}
  </div>;
}

export function Access({ work }: { work: Workspace }) {
  const s = work.session;
  if (!work.client) {
    return <Section title="Agent service" id="s22-off">
      <p className="os-t-body">{work.settings.network !== "mainnet-beta"
        ? "Hosted agents are available on mainnet. Your devnet vault still works independently."
        : memberUnavailable(s.reason)}</p>
      <div className="ag-links">
        <Link to={work.settings.network === "mainnet-beta" ? "/settings?help=server" : "/settings?help=rpc"}>Connection settings</Link>
        <Link to={work.base + "/members"}>View members</Link>
      </div>
    </Section>;
  }
  if (work.status.isError && work.issue !== "rpc" && work.issue !== "unconfigured") {
    return <Section title={work.issue === "notOffered" ? "No hosted agent here" : "Agent status unavailable"}>
      {work.issue === "notOffered" ? <p>{agentError(work.status.error)}</p> :
        <Problem error={work.status.error} retry={() => void work.status.refetch()} />}
      <div className="ag-links">
        <Link to={work.base + "/members"}>Review members</Link><Link to="/settings?help=server">Connection settings</Link>
      </div>
    </Section>;
  }
  if (work.status.isPending) return <Loading label="Checking the agent service…" />;
  if (s.state === "active") return null;
  const connect = s.state === "disconnected" || s.state === "unsupported";
  const action = s.state === "disconnected" ? "Connect wallet" : "Choose a different wallet";
  return <Section title="Member access" id="s22-access">
    <p className="os-t-body">{s.state === "unsupported" ? "This wallet can’t sign a member message." :
      "Sign in to see private activity and briefings or manage the agent. Signing in grants no on-chain permissions."}</p>
    <div className="ag-links">{connect ? <Link to="/connect">{action}</Link> :
      <Button testId="s22-sign-in" tone="primary" disabled={s.state !== "idle"} onClick={() => s.requestSignIn()}>Sign in with wallet</Button>}</div>
  </Section>;
}

export function ActivityLinks({ work }: { work: Workspace }) {
  return <div className="ag-links">
    <Link to={work.root + "/runs"}>All runs</Link>
    <Link to={work.root + "/briefings"}>Briefings</Link>
    <Link to={work.base + "/policy"}>Policy</Link>
  </div>;
}

export function Attribution({ id }: { id: string }) {
  return <a className="ag-attribution os-t-caption" href="https://www.coingecko.com/en/api/" rel="noreferrer noopener"
    target="_blank" data-testid={id}>Powered by Coingecko API</a>;
}
