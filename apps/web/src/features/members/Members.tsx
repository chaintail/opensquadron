import type { SquadronSnapshot } from "@opensquadron/contracts";
import { Glyph, KeyText, KitStyles, Tag, ToneTag, clock } from "@opensquadron/ui-web";
import { useAgentRoles } from "../../data/live/useAgentRoles.ts";
import { useSquadron } from "../../data/api/index.ts";
import { explorerUrl, Link, readWait, useIdentity, useParams, useSettings } from "../../app/index.ts";
import { ErrorRow, hasLimits, oldRead, Refresh, useNow } from "./shared.tsx";
import { canPropose, limitRows, memberRows, policy, settings, transactionIndex } from "./model.ts";
import type { LimitRow, MemberRow, Setting } from "./model.ts";
import { W } from "./words.ts";
import "./members.css";

function MemberItem({ row, href, watching, spender }: { row: MemberRow; href: string; watching: boolean; spender: boolean }) {
  const agent = row.kind === "agent";
  const excess = agent && row.chips.some((chip) => chip.id !== "propose" && chip.on);
  return (
    <li className="s12-member" data-testid={`s12-member-${row.key}`} data-kind={row.kind}>
      <span className="s12-avatar os-t-label" data-you={row.you} aria-hidden="true">
        {agent ? <Glyph name="dart" /> : row.initials}
      </span>
      <div className="s12-who">
        <div className="s12-name">
          <span className="os-t-label s12-label" title={row.label}>{row.label}</span>
          {row.you ? <ToneTag tone="you" glyph={null} testId={`s12-member-${row.key}-you`}>{watching ? "Watching" : W.you}</ToneTag> : null}
          {agent ? <Tag id="agent" testId={`s12-member-${row.key}-agent`} /> : null}
        </div>
        <div className="s12-keyline">
          <KeyText value={row.key} />
          <a className="sx-link os-t-caption" href={href} target="_blank" rel="noopener noreferrer" data-testid={`s12-member-${row.key}-explorer`}>
            {W.explorer}<Glyph name="external" />
          </a>
        </div>
      </div>
      <ul className="s12-chips" aria-label="Permissions">
        {row.chips.map((chip) => (
          <li key={chip.id} className={`os-t-caption s12-chip ${chip.on ? "is-on" : "is-off"}`} data-on={chip.on} data-testid={`s12-member-${row.key}-${chip.id}`}>
            {chip.on ? <Glyph name="check" /> : <span aria-hidden="true">−</span>}
            {chip.word}<span className="os-sr">{chip.on ? ", yes" : ", no"}</span>
          </li>
        ))}
      </ul>
      {row.agentLine ? <p className="s12-note os-t-caption" data-testid={`s12-member-${row.key}-agent-line`}>{W.agentLine}</p> : null}
      {excess ? <p className="s12-note s12-warn os-t-caption">This agent has permissions beyond proposing. Review its access.</p> : null}
      {spender ? <p className="s12-note s12-warn os-t-caption">A spending limit lets this key spend without a vote.</p> : null}
    </li>
  );
}

function SettingRow({ s }: { s: Setting }) {
  return (
    <div className="s12-setting" data-testid={`s12-${s.id}`}>
      <dt className="os-t-body-small">{s.label}</dt>
      <dd className="os-t-label">{s.key ? <KeyText value={s.key} /> : s.value}
        {s.review ? <p className="s12-warn os-t-caption" data-testid={`s12-${s.id}-review`}>{s.review}</p> : null}
      </dd>
    </div>
  );
}

function LimitItem({ l, n }: { l: LimitRow; n: number }) {
  return (
    <li className="s12-limit" data-testid={`s12-limit-${n}`}>
      <p className="os-t-label">{l.amount} <span className="os-t-caption">{l.period}</span></p>
      <p className="os-t-caption">{W.vault(l.vaultIndex)}{l.mint !== "SOL" ? <> <KeyText value={l.mint} /></> : null}</p>
      <dl className="s12-scope os-t-body-small">
        <dt>Who</dt>
        <dd>{l.members.map((m) => (
          <span key={m.key}>{m.label}{m.warning ? <strong className="s12-warn"> ({m.warning})</strong> : null}</span>
        ))}</dd>
        <dt>To</dt>
        <dd>{l.destinations.length === 0 ? <strong className="s12-warn">{W.anyAddress}</strong> : l.destinations.map((d) => <KeyText key={d} value={d} />)}</dd>
      </dl>
    </li>
  );
}

function WaitRules({ base, threshold, mayPropose }: { base: string; threshold?: number; mayPropose: boolean }) {
  return (
    <details className="s12-wait os-t-body-small" data-testid="s12-wait">
      <summary className="os-t-label">Can I skip the wait or cancel?</summary>
      <p>
        The wait starts when a proposal reaches approval. It applies across all vaults.
        Changing it affects approved vault proposals too. A member with Execute must still run each one.
      </p>
      <p>
        A single proposal can’t skip the wait. A spending limit authorizes a separate transfer within its terms.
      </p>
      <p data-testid="s12-cancel-rule">
        {threshold === undefined
          ? "Refresh to check how many votes cancellation needs."
          : threshold === 1
            ? "One member with Vote can cancel an approved proposal before execution."
            : `To cancel an approved proposal, members with Vote need ${threshold} cancellation votes before execution. A partial vote doesn’t pause execution.`}
      </p>
      <div className="sx-row">
        <Link to={`${base}/proposals?tab=active`} className="sx-link os-t-label">Review proposals<Glyph name="right" /></Link>
        {mayPropose ? (
          <Link to={`${base}/members/change?edit=timelock`} className="sx-link os-t-label" data-testid="s12-change-wait">Change the wait<Glyph name="right" /></Link>
        ) : null}
      </div>
    </details>
  );
}

function Access({ snapshot, fresh }: { snapshot: SquadronSnapshot; fresh: boolean }) {
  const { identity, canSign } = useIdentity();
  const { settings: app } = useSettings();
  const key = identity.mode === "none" ? null : identity.key;
  const base = `/s/${encodeURIComponent(snapshot.multisig)}`;
  const propose = fresh && canPropose(snapshot, key, canSign);
  const rows = memberRows(snapshot, key);
  const limits = limitRows(snapshot);
  const spenders = new Set(limits.flatMap((l) => l.members.map((m) => m.key)));
  const rules = policy(snapshot);
  const index = transactionIndex(snapshot);
  const [threshold, lock, ...other] = settings(snapshot);
  const manage = hasLimits();
  return (
    <div className="s12-grid">
      <div className="s12-main">
      <section className="os-card s12-formation" data-testid="s12-formation">
        <div className="sx-row s12-head">
          <h1 className="os-t-heading">Approval policy</h1>
          {propose ? <Link to={`${base}/members/change`} className="sx-link os-t-label" data-testid="s12-change">Propose change<Glyph name="right" /></Link> : null}
        </div>
        <dl className="s12-numbers">
          <div data-testid="s12-threshold"><dt className="os-t-caption">Votes to approve</dt><dd>{threshold!.value}</dd></div>
          <div data-testid="s12-timelock"><dt className="os-t-caption">Wait after approval</dt><dd>{snapshot.timeLockSec ? lock!.value : "None"}</dd></div>
        </dl>
        <p className="os-t-body-small s12-math" data-testid="s12-reject">
          {rules.reject > 0 ? <>{rules.reject} {rules.reject === 1 ? "rejection stops" : "rejections stop"} an active proposal.</> : null}
          {rules.spares > 0 ? <> Approval can proceed with {rules.spares} {rules.spares === 1 ? "voter" : "voters"} offline.</> : null}
        </p>
        {rules.review.length ? (
          <ul className="s12-risks os-t-body-small" data-testid="s12-recovery">
            {rules.review.map((line) => <li key={line}><Glyph name="bang" />{line}</li>)}
          </ul>
        ) : null}
        <WaitRules base={base} threshold={fresh ? snapshot.threshold : undefined} mayPropose={propose} />
      </section>
      <section className="os-card s12-members" aria-labelledby="s12-members-title">
        <div className="sx-row s12-head">
          <h2 className="os-t-heading" id="s12-members-title" data-testid="s12-members-head">Member access <span className="os-t-label">{rows.length}</span></h2>
          <span className="os-t-caption">{rules.voters} {rules.voters === 1 ? "voter" : "voters"}</span>
        </div>
        <ul>
          {rows.map((row) => (
            <MemberItem key={row.key} row={row} watching={identity.mode === "watch"} spender={spenders.has(row.key)} href={explorerUrl(app, "address", row.key)} />
          ))}
        </ul>
      </section>
      </div>
      <div className="s12-aside">
        <section className="os-card s12-settings" data-testid="s12-settings">
          <div className="sx-row s12-head">
            <h2 className="os-t-heading">Controls</h2>
            <Link to={`${base}/health`} className="sx-link os-t-label" data-testid="s12-health">Health<Glyph name="right" /></Link>
          </div>
          <dl>{other.map((s) => <SettingRow key={s.id} s={s} />)}</dl>
          {!snapshot.rentCollector ? <p className="s12-warn os-t-caption">Rent stays locked until a collector is set.</p> : null}
          {!propose && fresh && !snapshot.configAuthority ? <p className="os-t-caption s12-readonly">Connect a human member with Propose permission to suggest changes.</p> : null}
          <div className="s12-history" data-testid="s12-history">
            <div className="sx-row">
              <dl>
                <dt className="os-t-caption">{fresh ? "Transaction index" : "Last known transaction index"}</dt>
                <dd className="os-t-heading" data-testid="s12-transaction-index">{index ?? "Unavailable"}</dd>
              </dl>
              <Link to={`${base}/activity`} className="sx-link os-t-label" data-testid="s12-activity">Activity<Glyph name="right" /></Link>
            </div>
            <p className="os-t-caption">
              {index === null
                ? "Refresh to check the transaction index."
                : "Each vault transaction, configuration transaction or batch counts once when created. Closed and unexecuted items still count."}
            </p>
          </div>
        </section>
        <section className="os-card s12-limits" data-testid="s12-spending-limits">
          <div className="sx-row s12-head">
            <h2 className="os-t-heading">{W.spendingLimits}</h2>
            {manage ? <Link to={`${base}/limits`} className="sx-link os-t-label" data-testid="s12-limits-link">{propose ? "Manage" : "View"}<Glyph name="right" /></Link> : null}
          </div>
          {limits.length ? (
            <>
              <p className="os-t-body-small">These keys can spend up to a shared cap per limit without a vote or the time lock.</p>
              <ul>{limits.map((l, i) => <LimitItem key={l.address} l={l} n={i} />)}</ul>
            </>
          ) : <p className="os-t-body-small">{fresh ? "No spending limits are set." : "No limits appeared in the last read."}</p>}
        </section>
      </div>
    </div>
  );
}

export function Members() {
  const { multisig = "" } = useParams();
  const q = useSquadron({ multisig });
  const now = useNow(10_000);
  const failure = readWait(q);
  const roles = useAgentRoles(multisig, q.data);
  const snapshot = roles.snapshot;
  const failed = failure.failed || (q.data !== undefined && !snapshot);
  const old = oldRead(q.dataUpdatedAt, now);
  const retry = () => { void q.refetch(); if (roles.status !== "standalone") roles.retry(); };
  return (
    <div className="sx-page s12" data-testid="s12">
      <KitStyles />
      {failed ? <ErrorRow message={W.readError} error={failure.error} retrying={failure.retrying} showingFrom={snapshot ? W.showingFrom(clock(q.dataUpdatedAt, now)) : null} onRetry={retry} testId="s12-error" /> : null}
      {snapshot ? (
        <>
          {old && !failed ? <p className="os-t-body-small s12-warn" role="status">{W.showingFrom(clock(q.dataUpdatedAt, now))} Refresh to check current access.</p> : null}
          {roles.status === "unavailable" ? <div className="sx-row" data-testid="s12-registration">
            <p className="os-t-body-small s12-warn" role="status">Couldn’t check agent registration. Permissions are from Solana. Confirm who controls each key.</p>
            <Refresh onClick={roles.retry} busy={roles.refreshing} />
          </div> : null}
          <Access snapshot={snapshot} fresh={!old && !failed && roles.status !== "checking"} />
          <div className="sx-row">
            <p className="os-t-caption" data-testid="s12-slot">{W.readAt(snapshot.slot)}</p>
            {!failed ? <Refresh onClick={retry} busy={q.isFetching} /> : null}
          </div>
        </>
      ) : !failed ? (
        <div className="s12-grid" aria-busy="true" role="status">
          <span className="os-sr">Loading permissions</span>
          <div className="s12-main"><div className="os-card s12-formation" /><div className="os-card s12-members" /></div>
          <div className="s12-aside"><div className="os-card s12-settings" /><div className="os-card s12-limits" /></div>
        </div>
      ) : null}
    </div>
  );
}
