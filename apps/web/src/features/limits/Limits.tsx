import { useEffect, useMemo, useRef, useState } from "react";
import type { ConfigAction, SquadronSnapshot } from "@opensquadron/contracts";
import { Button, Glyph, KitStyles, clock } from "@opensquadron/ui-web";
import { Link, readWait, useIdentity, useParams, useSettings } from "../../app/index.ts";
import { useAgentRoles } from "../../data/live/useAgentRoles.ts";
import { grantProblem } from "../../data/live/agentAuthority.ts";
import { useSquadron } from "../../data/api/index.ts";
import { canPropose } from "../members/model.ts";
import { ErrorRow, Refresh, oldRead, useNow } from "../members/shared.tsx";
import { W } from "../members/words.ts";
import { CreateSheet } from "../members-change/CreateSheet.tsx";
import { useDevice, useDeviceRead } from "../members-change/device.ts";
import { sameControlState } from "../members-change/engine.ts";
import type { CreateInput, Device, Known, PendingConfig } from "../members-change/engine.ts";
import { labeller } from "../members-change/model.ts";
import { C } from "../members-change/words.ts";
import { LimitList } from "./LimitList.tsx";
import { LimitForm, Policy } from "./LimitForm.tsx";
import type { Precision } from "./model.ts";
import "../members-change/members-change.css";
import "./limits.css";

export function Limits() {
  const { multisig = "" } = useParams();
  const { identity } = useIdentity();
  const { settings } = useSettings();
  const account = identity.mode === "wallet" ? identity.key : null;
  const key = identity.mode === "none" ? "" : identity.key;
  return <Dashboard key={`${settings.network}:${multisig}:${identity.mode}:${key}`} multisig={multisig} account={account} />;
}

type Session = { device: Device; snapshot: SquadronSnapshot };

function Dashboard({ multisig, account }: { multisig: string; account: string | null }) {
  const { identity, canSign } = useIdentity();
  const [draft, setDraft] = useState<Session | null>(null);
  const [review, setReview] = useState<(Session & { input: CreateInput }) | null>(null);
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState<PendingConfig | null>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const first = useRef(true);
  useEffect(() => {
    if (!first.current) title.current?.focus();
    first.current = false;
  }, [draft]);

  const now = useNow(10_000);
  const query = useSquadron({ multisig });
  const roles = useAgentRoles(multisig, query.data);
  const hook = roles.snapshot;
  const failure = readWait(query);
  const failed = failure.failed || (query.data !== undefined && !hook);
  const stale = !!hook && oldRead(query.dataUpdatedAt, now);
  const names = useMemo(() => new Map((hook?.members ?? []).flatMap((m) => m.label?.trim() ? [[m.key, m.label.trim()] as const] : [])), [hook]);
  const known = useMemo<Known>(() => ({
    agentKeys: roles.known,
    vaultIndexes: (hook?.vaults ?? []).map((v) => v.index),
  }), [hook, roles.known]);
  const eligible = !!hook && canPropose(hook, account, canSign);
  const source = useDevice({ multisig, snapshot: hook, key: eligible ? account : null });
  const ready = source.status === "ready" && eligible ? source.device : null;
  // A live device is stable across automatic refreshes. A changed roster or limit list must
  // invalidate its earlier paired read and any review that used it, even on the same RPC pair.
  const device = useMemo(() => ready && { ...ready }, [ready, hook?.members, hook?.spendingLimits]);
  const chain = useDeviceRead(device, known);
  const verified = chain.state.status === "ready" ? chain.state.snapshot : undefined;
  const checking = eligible && source.status !== "needsPair" && chain.state.status === "pending";
  const chainFailed = chain.state.status === "error" || chain.state.status === "mismatch";
  const snapshot = verified ?? hook;
  const canEdit = !failed && !stale && roles.status !== "checking" && !!verified && canPropose(verified, account, canSign) && !!device;
  const sessionChanged = (session: Session) => !canEdit || session.device !== device || !verified || !sameControlState(session.snapshot, verified);
  const reason = snapshot?.configAuthority ? C.authoritySet
    : identity.mode === "watch" ? C.watchOnly
    : !account ? "Connect a member wallet with Propose permission to add or remove limits."
    : !eligible || (verified && !canPropose(verified, account, canSign)) ? C.cannotPropose
    : source.status === "needsPair" ? C.needPair
    : checking ? "Checking limits with both endpoints…" : null;
  const [refreshId, setRefreshId] = useState(0);
  const refresh = () => { setRefreshId(id => id + 1); void query.refetch(); chain.again(); };
  const startReview = (action: ConfigAction, precision?: Precision) => {
    if (!verified || !canEdit || !account || !device || pending || (draft && sessionChanged(draft))) return;
    if (grantProblem([action], roles.known)) return;
    const input: CreateInput = { creator: account, entered: [action], shown: [action], alsoApprove: false, ...(precision ? { precision } : {}) };
    setReview({ device, snapshot: verified, input });
    setOpen(true);
  };
  const base = `/s/${encodeURIComponent(multisig)}`;
  const incomplete = failed || chainFailed || stale;
  const uncertain = incomplete || !verified;
  const state = incomplete ? "incomplete" : checking || !snapshot ? "loading" : "ready";
  const viewer = identity.mode === "none" ? null : { key: identity.key, watch: identity.mode === "watch" };

  return (
    <div className="sx-page s31" data-testid="s31" data-state={state}>
      <KitStyles />
      <div className="sx-row">
        {draft ? <button type="button" className="sx-link os-t-label" onClick={() => setDraft(null)}><Glyph name="back" />All limits</button>
          : <Link to={`${base}/members`} className="sx-link os-t-label" data-testid="s31-members"><Glyph name="back" />Members</Link>}
        {snapshot && !failed && !chainFailed ? <Refresh onClick={refresh} busy={query.isFetching || checking} /> : null}
      </div>
      {failed ? <ErrorRow message="Could not read spending limits." showingFrom={hook ? W.showingFrom(clock(query.dataUpdatedAt, now)) : null}
        error={failure.error} retrying={failure.retrying} onRetry={refresh} testId="s31-error" /> : null}
      {!failed && chainFailed ? <ErrorRow message={chain.state.status === "mismatch" ? C.endpointsDisagree : C.loadFailed}
        error={chain.state.status === "error" ? chain.state.error : undefined} onRetry={refresh} testId="s31-verify-error" /> : null}
      {stale && !failed ? <p className="s31-risk os-t-body-small" role="status">{W.showingFrom(clock(query.dataUpdatedAt, now))} Refresh to check current limits.</p> : null}

      <div className="sx-row s31-head">
        <h1 className="os-t-heading" tabIndex={-1} ref={title}>{draft ? "New spending limit" : incomplete ? "Last known limits" : "Spending limits"}</h1>
        {canEdit && device && verified && !pending && !draft ? (
          <Button tone="primary" glyph="plus" testId="s31-add" onClick={() => setDraft({ device, snapshot: verified })}>Add limit</Button>
        ) : null}
      </div>
      {pending && review ? <div className="os-card sx-row s31-status">
        <p className="os-t-body-small" role="status">A signed proposal is awaiting confirmation.</p>
        <Button tone="primary" testId="s31-status" onClick={() => setOpen(true)}>Check status</Button>
      </div> : null}
      {!draft && snapshot && <p className="os-t-body-small">Listed spenders can pay outside OpenSquadron without a vote or time lock. Send always creates a proposal.</p>}
      {draft ? (
        <>
          {!incomplete && !checking && sessionChanged(draft) ? <p className="s31-risk os-t-body-small" role="alert">This account changed. Return to all limits and start again.</p> : null}
          <LimitForm roles={roles} account={account} snapshot={draft.snapshot} device={draft.device} names={names} blocked={!!pending || sessionChanged(draft)}
            onCancel={() => setDraft(null)} onReview={startReview} />
        </>
      ) : snapshot ? (
        <div className="s31-grid">
          <div className="s31-stack">
            <div className="s31-coverage os-t-caption" data-testid="s31-coverage">
              {!verified && !incomplete && <p>{checking ? "Checking limits with both endpoints…" : "The full list hasn’t been compared across two endpoints. Each check verifies one limit."}</p>}
              <div role="status">
                {roles.status === "checking" ? "Checking agent registration…"
                  : roles.status === "unavailable" ? <span className="s31-risk">Couldn’t check registration. Labels can include past agents. Some agent keys may be unmarked.</span>
                  : roles.status === "standalone" ? "No agent directory check. Labels may include past agents or miss others."
                  : "Agent labels include previously registered keys. Unmarked keys may also be automated."}
                {roles.status === "unavailable" && <button type="button" className="sx-link os-t-label" onClick={roles.retry}
                  disabled={roles.refreshing}>{roles.refreshing ? "Checking…" : "Retry agent check"}</button>}
              </div>
            </div>
            {snapshot.spendingLimits.length ? (
              <LimitList snapshot={snapshot} names={names} agents={roles.known} viewer={viewer} uncertain={uncertain}
                period={{ snapshot, refresh, blocked: incomplete || checking || query.isFetching || roles.status === "checking",
                  revision: [refreshId, query.dataUpdatedAt, roles.status, ...roles.known].join(":") }}
                onRemove={canEdit && !pending ? address => startReview({ op: "removeSpendingLimit", spendingLimit: address }) : null} />
            ) : (
              <section className="os-card s31-empty" data-testid="s31-empty">
                <Glyph name="sliders" />
                <h2 className="os-t-heading">{uncertain ? "Current limits unverified" : "No spending limits"}</h2>
                <p className="os-t-body-small">{uncertain ? "The last read returned no limits." : "Add a limit to let a member make smaller payments within an agreed cap."}</p>
              </section>
            )}
          </div>
          <aside className="os-card s31-side">
            <div className="s31-about">
              <h2 className="os-t-heading">How limits work</h2>
              <p className="os-t-body-small">All spenders on one limit share its cap. Being a recipient alone gives no spending access.</p>
              <p className="os-t-body-small">The remaining cap may differ from what’s available. Check the period and the vault balance.</p>
              <p className="os-t-body-small">Removing a member alone does not revoke a limit. Removing a limit leaves membership unchanged.</p>
              <p className="os-t-body-small">Direct payments don’t appear in proposal history.</p>
            </div>
            {!snapshot.configAuthority ? <Policy snapshot={snapshot} /> : null}
            {reason && !failed && !chainFailed ? <div className="s31-policy os-t-body-small" role="status" data-testid="s31-reason">
              <p>{reason}</p>
              {snapshot.configAuthority ? <span className="s31-key os-t-mono-small">{snapshot.configAuthority}</span> : null}
              {eligible && source.status === "needsPair" ? <Link to="/settings" className="sx-link os-t-label">Open Settings<Glyph name="right" /></Link> : null}
            </div> : null}
            <Link to={`${base}/proposals`} className="sx-link os-t-label">View proposals<Glyph name="right" /></Link>
          </aside>
        </div>
      ) : !failed ? <div className="os-card s31-empty os-t-body-small" role="status" aria-busy="true">Reading limits…</div> : null}
      {snapshot ? <p className="os-t-caption" data-testid="s31-slot">{W.readAt(snapshot.slot)}</p> : null}
      {open && review ? (
        <CreateSheet open blocked={sessionChanged(review) || !!grantProblem(review.input.shown, roles.known)} device={review.device} known={known} snapshot={review.snapshot}
          input={review.input} pending={pending} onPendingChange={setPending} routeMultisig={multisig} nameOf={labeller(names)}
          onClose={() => { setOpen(false); chain.again(); }} />
      ) : null}
    </div>
  );
}
