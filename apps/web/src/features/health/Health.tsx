import { useMemo, type ReactNode } from "react";
import type { ProposalView, SquadronSnapshot } from "@opensquadron/contracts";
import { CheckChip, CountdownChip, FlightStrip, Glyph, KitStyles, ToneTag, clock } from "@opensquadron/ui-web";
import { useHealth, useDecisionProposals, useSquadron } from "../../data/api/index.ts";
import { Link, rateLimit, readWait, useIdentity, useParams } from "../../app/index.ts";
import { ErrorRow, hasLimits, oldRead, Refresh, useNow } from "../members/shared.tsx";
import { canPropose } from "../members/model.ts";
import { kindWord, stripAge, stripAmount, stripState } from "../proposals/model.ts";
import { proposalTitle } from "../proposals/Strip.tsx";
import { ALL, byCheck, checkRows, coherent, lingering, summary, VERDICT_WORD } from "./model.ts";
import type { CheckId, CheckRow, Verdict } from "./model.ts";
import { W } from "./words.ts";
import type { NonceContext } from "./nonce.ts";
import "./health.css";

function Mark({ verdict }: { verdict: Verdict }) {
  const glyph = verdict === "pass" ? "check" : verdict === "review" ? "bang" : "x";
  return <span className={`s13-mark s13-mark--${verdict}`} aria-hidden="true"><Glyph name={glyph} /></span>;
}

function fix(id: CheckId, base: string, canEdit: boolean) {
  const members = { title: "View members", href: base + "/members" };
  switch (id) {
    case "H1":
    case "H2":
    case "H7": {
      const kind = id === "H1" ? "timelock" : id === "H2" ? "threshold" : "rent";
      return canEdit ? { title: "Propose change", href: base + "/members/change?edit=" + kind } : members;
    }
    case "H3": return members;
    case "H4": return { title: "View limits", href: base + (hasLimits() ? "/limits" : "/members") };
    case "H5": return { title: "View proposals", href: base + "/proposals" };
    case "H6": return null;
  }
}

function NonceRecords({ context, base, previous, passed }: { context: NonceContext; base: string; previous: boolean; passed: boolean }) {
  const { accounts, references, instructions, notes, target, members } = context;
  const showRecords = accounts.length || references.length || instructions.length;
  const index = !previous ? target : undefined;
  const proposalText = index ? `View proposal #${index}` : "View proposals";
  return (
    <div className="s13-nonce os-t-body-small" data-testid="s13-nonce">
      {previous ? <p>These records may be out of date. Check current records before relying on them.</p> : null}
      {!passed ? notes.map(text => <p key={text}>{text}</p>) : null}
      {showRecords || passed ? (
        <details>
          <summary className="os-t-label" data-testid="s13-nonce-details">{passed ? "What was checked" : "View nonce records"}</summary>
          {passed ? notes.map(text => <p key={text}>{text}</p>) : null}
          {accounts.map(({ account, authority }) => (
            <dl key={account}>
              <dt>Nonce account</dt><dd>{account}</dd>
              <dt>Listed authority</dt><dd>{authority}</dd>
            </dl>
          ))}
          {instructions.map(({ index, operations }) => (
            <dl key={index}>
              <dt>Proposal #{index} nonce instructions</dt><dd>{operations}</dd>
            </dl>
          ))}
          {references.map(({ index, marker, signature }) => (
            <dl key={index + signature}>
              <dt>Marker on a reference to proposal #{index}</dt><dd>{marker}</dd>
              <dt>Transaction reference</dt><dd>{signature}</dd>
            </dl>
          ))}
        </details>
      ) : null}
      {!passed ? (
        <div className="s13-nonce__links">
          {members ? <Link className="sx-link os-t-label" to={base + "/members"} data-testid="s13-nonce-members" aria-label="View members for the durable nonce check">
            View members<Glyph name="right" />
          </Link> : null}
          <Link className="sx-link os-t-label" to={base + "/proposals" + (index ? `/${index}` : "")}
            data-testid="s13-check-h6-action" aria-label={proposalText + " for the durable nonce check"}>
            {proposalText}<Glyph name="right" />
          </Link>
        </div>
      ) : null}
    </div>
  );
}

function CheckItem({ row, base, canEdit, previous }: { row: CheckRow; base: string; canEdit: boolean; previous: boolean }) {
  const id = row.id.toLowerCase();
  const action = row.ran && row.verdict !== "pass" ? fix(row.id, base, canEdit) : null;
  const verdict = previous && row.verdict === "pass" ? "review" : row.verdict;
  const label = previous && row.verdict === "pass" ? "Saved" : !row.ran && verdict !== "stop" ? "Incomplete" : VERDICT_WORD[verdict];
  return (
    <li className="s13-check" data-testid={`s13-check-${id}`} data-verdict={verdict} data-ran={row.ran}>
      <Mark verdict={verdict} />
      <div className="s13-check__body">
        <h2 className="os-t-label s13-check__name">{row.name}</h2>
        <p className="os-t-body-small s13-check__evidence" data-testid={`s13-check-${id}-evidence`}>{row.evidence}</p>
        {action ? <Link className="sx-link os-t-label" to={action.href} data-testid={`s13-check-${id}-action`} aria-label={`${action.title} for ${row.name}`}>{action.title}<Glyph name="right" /></Link> : null}
      </div>
      <ToneTag tone={verdict} glyph={null}>{label}</ToneTag>
      {row.nonce ? <NonceRecords context={row.nonce} base={base} previous={previous} passed={row.verdict === "pass"} /> : null}
    </li>
  );
}

function LingeringStrip({ p, snapshot, now, cancel }: { p: ProposalView; snapshot?: SquadronSnapshot; now: number; cancel: boolean }): ReactNode {
  const creator = snapshot?.members.find((m) => m.key === p.creator);
  const checks: ReactNode[] = [];
  if (p.stale) checks.push(<CheckChip key="stale" tone="none">Stale</CheckChip>);
  if (p.executableAt !== undefined) checks.push(<CountdownChip key="ready" executableAt={p.executableAt} />);
  const href = `/s/${encodeURIComponent(p.multisig)}/proposals/${encodeURIComponent(p.index)}`;
  return (
    <div className="s13-proposal os-card">
      <FlightStrip
        state={p.stale ? "flagged" : stripState(p, false, now)}
        index={`#${p.index}`}
        kind={kindWord(p)}
        vault={p.vaultIndex === undefined ? undefined : `Vault ${p.vaultIndex}`}
        agent={creator?.kind === "agent" ? (creator.label ?? undefined) : undefined}
        age={stripAge(p.statusAt, now)}
        title={proposalTitle(p)}
        amount={stripAmount(p)}
        checks={checks}
        testId={`s13-lingering-${p.index}`}
      />
      <div className="sx-row">
        <Link to={href} className="sx-link os-t-label" aria-label={`View proposal ${p.index}`}>View proposal<Glyph name="right" /></Link>
        {cancel ? (
          <Link to={href + "/sign/cancel"} className="sx-link os-t-label" aria-label={`${W.cancel} proposal ${p.index}`} data-testid={`s13-lingering-${p.index}-cancel`}>{W.cancel}</Link>
        ) : null}
      </div>
    </div>
  );
}

const rank: Record<Verdict, number> = { stop: 0, review: 1, pass: 2 };

export function Health() {
  const { multisig = "" } = useParams();
  const { identity, canSign } = useIdentity();
  const now = useNow(10_000);
  const health = useHealth({ multisig });
  const squadron = useSquadron({ multisig });
  const proposals = useDecisionProposals({ multisig });
  const queries = [health, squadron, proposals];
  const failures = queries.map(readWait);
  const failure = failures.find((q) => q.failed && rateLimit(q.error)) ?? failures.find((q) => q.failed);
  const busy = queries.some((q) => q.isFetching);
  const retry = () => { for (const q of queries) if (!q.isFetching) void q.refetch(); };

  const findings = health.data;
  const snapshot = squadron.data;
  const items = proposals.data;
  const loaded = Boolean(findings && snapshot && items);
  const pending = !loaded && !failure;
  const mismatch = Boolean(findings && snapshot && items && (snapshot.multisig !== multisig || !coherent(findings, snapshot, items)));
  const sources = findings?.flatMap((f) => f.sources) ?? [];
  const at = [...queries.map((q) => q.dataUpdatedAt), ...sources.map((r) => r.observedAt)].filter((t) => t > 0).reduce((a, b) => Math.min(a, b), now);
  const old = loaded && (oldRead(at, now) || sources.some((r) => r.stale || oldRead(r.observedAt, now)));
  const previous = !!failure || old || mismatch;
  const slot = sources.find((r) => r.slot !== undefined)?.slot ?? snapshot?.slot;
  // A clock tick can age a result without changing its records. Keep account
  // derivation and instruction checks tied to the actual evidence.
  const rows = useMemo(() => findings && !mismatch && !pending
    ? checkRows(findings, snapshot, items).sort((a, b) => rank[a.verdict] - rank[b.verdict])
    : null, [findings, snapshot, items, mismatch, pending]);
  const waiting = findings && rows ? lingering(byCheck(findings).get("H5"), items) : [];
  const base = `/s/${encodeURIComponent(multisig)}`;
  const key = identity.mode === "wallet" ? identity.key : null;
  const me = snapshot?.members.find((m) => m.key === key);
  const canCancel = !previous && canSign && me?.kind === "human" && me.vote;
  const canEdit = !previous && !!snapshot && canPropose(snapshot, key, canSign);
  const result = rows ? summary(rows) : null;
  const verdict = previous && result?.tone === "pass" ? "review" : result?.tone;

  return (
    <div className="sx-page s13" data-testid="s13">
      <KitStyles />
      {failure || mismatch ? (
        <ErrorRow message={mismatch ? "The checks and account details disagree. Refresh before acting." : W.readError} error={failure?.error}
          retrying={failure?.retrying} showingFrom={rows && loaded ? W.showingFrom(clock(at, now)) : null} onRetry={retry} testId="s13-error" />
      ) : null}
      {pending ? (
        <div className="s13-body" aria-busy="true" role="status">
          <div className="os-card s13-summary os-t-heading">Checking permissions and proposals…</div>
          <ol className="os-card s13-checks" aria-hidden="true">{ALL.map((id) => <li key={id} className="s13-check" />)}</ol>
        </div>
      ) : rows && result && verdict ? (
        <div className="s13-body">
          <header className="os-card s13-summary" data-testid="s13-summary" data-tone={verdict}>
            <div className="s13-summary__text">
              <h1 className="os-t-heading">{previous ? loaded ? "Saved checks" : "Checks incomplete" : result.text}</h1>
              <p className="os-t-caption" data-testid="s13-summary-slot">
                {old && !failure ? W.showingFrom(clock(at, now)) : slot === undefined ? "" : W.readAt(slot)}
              </p>
            </div>
            {!failure ? <Refresh busy={busy} onClick={retry} /> : null}
          </header>
          <ol className="os-card s13-checks" aria-label="Health checks">
            {rows.map((row) => <CheckItem key={row.id} row={row} base={base} canEdit={canEdit} previous={previous} />)}
          </ol>
          {waiting.length > 0 ? (
            <section className="s13-lingering" data-testid="s13-lingering" aria-labelledby="s13-lingering-title">
              <h2 className="os-t-heading" id="s13-lingering-title">{W.lingering}</h2>
              <p className="os-t-body-small">Cancellation takes a vote. Until it passes, an approved transaction may still execute.</p>
              {waiting.map((p) => <LingeringStrip key={p.index} p={p} snapshot={snapshot} now={now} cancel={!!canCancel && key !== null && !p.cancelled.includes(key)} />)}
            </section>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
