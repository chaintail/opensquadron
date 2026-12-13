/**
 * S10 proposal detail: a flight strip unfolded. Header, preflight verdict, flags, what changes,
 * the detail panels found by folder, the instructions, the signers, where it was read, the dock.
 */
import { useMemo, useState } from "react";
import type { ProposalView, SquadronSnapshot, UnixMs } from "@opensquadron/contracts";
import { DETAIL_PANEL_ORDER } from "@opensquadron/contracts";
import { isConfigRecord } from "@opensquadron/decode";
import { ReviewedSquadron } from "./venueContext.ts";
import { isMovement, isOrder } from "./venueTerms.ts";
import { Button, Formation, Gauge, Glyph, IconButton, KeyText, SectionHead, Tag, ToneTag, shortKey } from "@opensquadron/ui-web";
import { DetailPanels, ReadErrorText, explorerUrl, readFailure, useSettings } from "../../app/index.ts";
import { useProposal, useSquadron } from "../../data/api/index.ts";
import { useBehindRecheck } from "../../data/live/index.ts";
import { changedDecision } from "./history.ts";
import { Dock } from "./Dock.tsx";
import { ShareProposal } from "./Share.tsx";
import { proposalLink } from "./share.ts";
import { useNow, useReadRetry } from "./hooks.ts";
import {
  amountLine, chainLocked, approvalRows, changeRows, classifyProposalDetailReads, createdAt, formationInput, initials, isFinished, kindWord, memberOf, needsYou,
  proposalDescription, rawInstructions, simView, statusView,
} from "./model.ts";
import type { Viewer } from "./model.ts";
import { Timing } from "./Timing.tsx";
import { unlockTime } from "./timing.ts";
import { paymentReview } from "./payments.ts";
import { keepNames, proposalTitle, UnlockChip } from "./Strip.tsx";
import { ActionLines, Flags, RawIx } from "./ActionFacts.tsx";
import { NestedVote } from "./NestedVote.tsx";
import { BatchVote } from "./BatchVote.tsx";
import { BatchWalkthrough } from "./BatchWalkthrough.tsx";
import { W } from "./words.ts";

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "Endpoint unavailable";
  }
}

function Head({ p, snapshot, viewer, now, needs, link }: { link: string | null; p: ProposalView; snapshot: SquadronSnapshot; viewer: Viewer; now: UnixMs; needs: boolean }) {
  const record = isConfigRecord(p);
  const creator = record ? undefined : memberOf(snapshot, p.creator);
  const isAgent = creator?.kind === "agent";
  const isYou = viewer.key !== null && viewer.key === p.creator;
  const name = isYou ? W.you : (creator?.label ?? shortKey(p.creator));
  const status = statusView(p, needs);
  const at = p.kind === "batch" ? undefined : unlockTime(p, snapshot);
  const amount = amountLine(p);
  const payment = p.kind === "batch" ? null : paymentReview(p.actions);
  const perms = creator ? ([creator.initiate && W.permPropose, creator.vote && W.permVote, creator.execute && W.permExecute].filter(Boolean) as string[]) : [];
  return (
    <header>
      <div className="pd-meta">
        <span className="pd-idx"><ToneTag tone="ink" glyph={null}>#{p.index}</ToneTag></span>
        <span className="os-t-placard">{kindWord(p)}</span>
        {p.vaultIndex === undefined ? null : <span className="os-t-placard">{W.vault(p.vaultIndex)}</span>}
        <time className="os-t-mono-small">{createdAt(p, now)}</time>
        {status ? <ToneTag tone={status.tone} glyph={null} testId="s10-status">{status.word}</ToneTag> : null}
        {at !== undefined ? <UnlockChip at={at} locked={chainLocked(p)} testId="s10-countdown" /> : null}
      </div>
      <div className="pd-subject">
        <h1 className="os-t-title" data-testid="s10-title">{proposalTitle(p)}</h1>
        {link && <ShareProposal link={link} index={p.index} key={link} />}
      </div>
      {amount ? <p className="pd-amount os-t-body" data-testid="s10-amount">{keepNames(amount)}</p> : null}
      {payment?.notes.length ? <p className="pd-note os-t-body-small" data-testid="s10-payment-notes">
        {payment.notes.join(" ")}
      </p> : null}
      <div className="pd-who">
        <span className="pd-by os-t-caption" data-testid="s10-proposer">
          <span className={`pd-avatar os-t-mono-small${isAgent ? " pd-avatar--agent" : isYou ? " pd-avatar--you" : ""}`} aria-hidden="true">
            {isAgent ? <Glyph name="dartOpen" /> : initials(creator?.label ?? p.creator)}
          </span>
          <span>
            {W.proposedBy} {record ? <KeyText value={p.creator} full /> : <b className="os-t-label">{name}</b>}
          </span>
        </span>
        <span className="os-tags">
          {isAgent ? <Tag id="agent" /> : null}
          {perms.map((w) => (
            <ToneTag key={w} tone={isAgent ? "machine" : "ink"} glyph={null}>{w}</ToneTag>
          ))}
        </span>
      </div>
    </header>
  );
}

/** A decided proposal: what was decided and when, in place of the checks made before the decision. */
function DecidedBar({ p, now }: { p: ProposalView; now: UnixMs }) {
  const tone = p.status === "executed" ? "pass" : p.status === "rejected" ? "stop" : "review";
  const explanation = p.kind !== "config" ? W.decidedLine : p.status === "executed"
    ? "These settings took effect at execution. They may have changed since then."
    : "This proposal did not change the squadron’s settings.";
  return (
    <div className={`pd-verdict pd-verdict--${tone}`} data-testid="s10-decided">
      <Glyph name={tone === "pass" ? "check" : tone === "stop" ? "x" : "dash"} />
      <p>
        <b className="os-t-label">{`${statusView(p, false)?.word ?? ""} ${createdAt(p, now)}`}</b>
        <span className="os-t-caption">{explanation}</span>
      </p>
    </div>
  );
}

function VerdictBar({ p, previous }: { p: ProposalView; previous: boolean }) {
  const initial = simView(p);
  const sim = previous && initial.verdict === "pass"
    ? { ...initial, title: "Earlier simulation", verdict: "review", lines: ["This result uses an earlier read. It cannot confirm execution now."] }
    : initial;
  const glyph = sim.verdict === "pass" ? "check" : sim.verdict === "stop" ? "x" : "bang";
  return (
    <>
      <div className={`pd-verdict pd-verdict--${sim.verdict}`} data-testid="s10-sim-tag" data-verdict={sim.verdict}>
        <Glyph name={glyph} />
        <p>
          <b className="os-t-label">{sim.title}</b>
          <span className="os-t-caption">{sim.lines.join(" ")}</span>
        </p>
      </div>
      {/* The verdict title already names the simulation. Keep the separate keeper warning. */}
      {sim.tags.includes("fillByKeeper") ? <div className="pd-tagrow"><Tag id="fillByKeeper" /></div> : null}
    </>
  );
}

function Changes({ p, snapshot }: { p: ProposalView; snapshot: SquadronSnapshot }) {
  const rows = useMemo(() => changeRows(p, snapshot), [p, snapshot]);
  if (rows.length === 0) return null;
  return (
    <section className="pd-sec" aria-labelledby="pd-changes">
      <SectionHead title={p.actions.some(a => isOrder(a) || isMovement(a)) ? "Simulated balance changes" : W.secChanges} id="pd-changes" />
      <div className="os-card pd-rows" data-testid="s10-changes">
        {rows.map((r) => (
          <div key={r.key} className="pd-row pd-chg">
            <span className="pd-chg__l">
              <span className="pd-chg__a os-t-caption">{r.account}</span>
              <span className="os-t-label">{keepNames(r.asset)}</span>
            </span>
            <span className={`pd-chg__d os-t-label${r.up ? " is-up" : ""}`}>{r.change}</span>
            {r.before && r.after ? (
              <span className="pd-chg__ba os-t-mono">
                <span>{r.before}</span>
                <Glyph name="right" />
                <b>{r.after}</b>
              </span>
            ) : null}
            {r.gauge ? <Gauge value={r.gauge.after} before={r.gauge.before} label={`${r.before} to ${r.after}`} /> : null}
          </div>
        ))}
      </div>
    </section>
  );
}

function Instructions({ p }: { p: ProposalView }) {
  const [raw, setRaw] = useState(false);
  const message = useMemo(() => rawInstructions(p.innerMessageB64), [p.innerMessageB64]);
  const record = isConfigRecord(p);
  const showRaw = raw && !record;
  const toggle = (
    <span className="pp-seg" role="group" aria-label={W.secInstructions} data-testid="s10-raw-toggle">
      <button type="button" className="os-t-label" aria-pressed={!raw} onClick={() => setRaw(false)}>{W.decoded}</button>
      <button type="button" className="os-t-label" aria-pressed={raw} onClick={() => setRaw(true)}>{W.raw}</button>
    </span>
  );
  return (
    <section className="pd-sec" aria-labelledby="pd-ix">
      <SectionHead title={record ? "Original instructions" : W.secInstructions} id="pd-ix" action={record ? undefined : toggle} />
      {p.memo && <p className="pd-memo os-t-body-small">Memo · <bdi>{p.memo}</bdi></p>}
      <div data-testid={showRaw ? "s10-raw" : "s10-actions"}>
        {!p.actions.length && !message?.length && <p className="pd-note os-t-body-small">Instruction data unavailable</p>}
        {showRaw && message
          ? message.map((ix, i) => (
              <div key={i} className="pd-ix os-card">
                <div className="pd-ix__top">
                  <span className="pd-ix__n os-t-mono-small">{i + 1}</span>
                  <span>
                    <b className="os-t-label">{"pubkey" in ix.programId ? shortKey(ix.programId.pubkey) : W.tableEntry(shortKey(ix.programId.table), ix.programId.entry)}</b>
                  </span>
                </div>
                <RawIx ix={ix} />
              </div>
            ))
          : p.actions.map((a, i) => (
              <div key={i} className={`pd-ix os-card${a.kind === "unknown" ? " pd-ix--unknown" : ""}`}>
                <div className="pd-ix__top">
                  <span className="pd-ix__n os-t-mono-small">{i + 1}</span>
                  <span>
                    <b className="os-t-label">{keepNames(proposalDescription(a).title)}</b>
                  </span>
                </div>
                {record && a.kind === "config" && (a.before !== "" || !a.after)
                  ? <p className="pd-unavailable os-t-body-small">Original terms unavailable</p>
                  : showRaw ? (a.kind === "unknown" ? <RawIx ix={{ programId: { pubkey: a.programId, isSigner: false, isWritable: false }, keys: a.accounts, dataHex: a.dataHex }} /> : <p className="pd-unavailable os-t-body-small">Raw instruction unavailable</p>) : <ActionLines p={p} a={a} />}
              </div>
            ))}
      </div>
    </section>
  );
}

/** Proposal accounts retain the voters, but not the former roster or its quorum.
 * An approval and a later cancellation vote by the same key are both meaningful. */
function RecordedVotes({ p }: { p: ProposalView }) {
  const votes = [
    ...p.approved.map(key => ({ key, label: W.approved })),
    ...p.rejected.map(key => ({ key, label: W.rejected })),
    ...p.cancelled.map(key => ({ key, label: "Voted to cancel" })),
  ];
  return (
    <section className="pd-sec" aria-labelledby="pd-ap">
      <SectionHead title="Recorded votes" id="pd-ap" />
      <div className="os-card pd-rows" data-testid="s10-approvals">
        {votes.length === 0 && <p className="pd-row os-t-body-small">No votes recorded</p>}
        {votes.map(({ key, label }) => (
          <div key={label + key} className="pd-row pd-signer">
            <Glyph name="dart" />
            <KeyText value={key} full />
            <span className="pd-st os-t-caption">{label}</span>
          </div>
        ))}
      </div>
    </section>
  );
}

function Approvals({ p, snapshot, viewer, needs }: { p: ProposalView; snapshot: SquadronSnapshot; viewer: Viewer; needs: boolean }) {
  if (isConfigRecord(p)) return <RecordedVotes p={p} />;
  const rows = approvalRows(p, snapshot, viewer);
  const word = { approved: W.approved, rejected: W.rejected, you: W.waitingOnYou, notYet: W.notYet } as const;
  return (
    <section className="pd-sec" aria-labelledby="pd-ap">
      <SectionHead title={W.secApprovals} id="pd-ap" action={<Formation {...formationInput(p, snapshot, needs)} />} />
      <div className="os-card pd-rows" data-testid="s10-approvals">
        {rows.map((r) => (
          <div key={r.key} className="pd-row pd-signer" data-vote={r.state}>
            <span className={`pd-dart--${r.state}`} style={{ display: "contents" }}>
              <Glyph name={r.state === "approved" || r.state === "rejected" ? "dart" : "dartOpen"} />
            </span>
            <span>
              <b className="os-t-label">{r.isYou ? `${r.label}, ${W.you}` : r.label}</b>
              <small className="os-t-mono-small">{shortKey(r.key)}</small>
            </span>
            <span className={`pd-st pd-st--${r.state} os-t-mono-small`}>{word[r.state]}</span>
          </div>
        ))}
      </div>
    </section>
  );
}

function ReadFrom({ p }: { p: ProposalView }) {
  const { settings } = useSettings();
  const slot = p.read.accounts.reduce((m, a) => Math.max(m, a.slot), 0);
  const slotText = slot > 0 ? W.slot(new Intl.NumberFormat("en-US").format(slot)) : null;
  return (
    <section className="pd-sec" aria-labelledby="pd-read">
      <SectionHead title={p.kind === "batch" ? "Proposal account sources" : W.secReadFrom} id="pd-read" />
      <div className="os-card pd-pad" data-testid="s10-endpoints">
        {p.read.endpoints.map((e, i) => (
          <div key={`${e}-${i}`} className="pd-ep os-t-mono-small">
            <span>{hostOf(e)}</span>
            {slotText ? <span>{slotText}</span> : null}
          </div>
        ))}
        <p className={`pd-match os-t-label ${p.read.match ? "pd-match--ok" : "pd-match--bad"}`} data-match={p.read.match}>
          <Glyph name={p.read.match ? "check" : "x"} />
          {p.read.match ? W.accountsMatch : W.accountsDiffer}
        </p>
        <p className="pd-links os-t-label" style={{ margin: 0 }}>
          <a href={explorerUrl(settings, "address", p.pdas.proposal)} target="_blank" rel="noopener noreferrer" data-testid="s10-explorer-proposal">{W.proposalOnExplorer}</a>
          <a href={explorerUrl(settings, "address", p.pdas.transaction)} target="_blank" rel="noopener noreferrer">{W.transactionOnExplorer}</a>
        </p>
      </div>
    </section>
  );
}

export function DetailSkeleton() {
  return (
    <div className="pd pd-skel" aria-hidden="true" data-testid="s10-loading">
      <div className="pd-meta">
        <span className="pp-bone os-t-placard">#00 Hedge Vault 0</span>
      </div>
      <span className="pp-bone pd-skel__title" />
      <span className="pp-bone pd-skel__line" />
      {[0, 1, 2].map((i) => (
        <span key={i} className="pp-bone pd-skel__card" />
      ))}
    </div>
  );
}

export function ProposalDetail({ multisig, index, viewer, walletName, onBack, listRow, refreshList, readOnly = false }: {
  multisig: string; index: string; viewer: Viewer; walletName: string | null; onBack?: () => void;
  readOnly?: boolean; listRow?: ProposalView | undefined; refreshList?: () => Promise<unknown>;
}) {
  const squad = useSquadron({ multisig });
  const prop = useProposal({ multisig, index });
  const { settings } = useSettings();
  const mismatch = (prop.data && (prop.data.index !== index || prop.data.multisig !== multisig)) ||
    (squad.data && squad.data.multisig !== multisig);
  const p = mismatch ? undefined : prop.data;
  const squadFailure = readFailure(squad);
  const propFailure = readFailure(prop);
  const shownFailure = squadFailure.failed ? squadFailure : propFailure;
  const readState = classifyProposalDetailReads({
    hasSnapshot: Boolean(squad.data),
    hasProposal: Boolean(p),
    squadError: squadFailure.error,
    proposalError: propFailure.error,
  });
  useBehindRecheck(readState.autoRecheck, () => {
    const jobs: Promise<unknown>[] = [];
    if (readState.squadBehind) jobs.push(squad.refetch());
    if (readState.proposalBehind) jobs.push(prop.refetch());
    return Promise.all(jobs);
  });
  const paused = prop.isPaused || squad.isPaused;
  const retryFocus = useReadRetry(prop.isFetching || squad.isFetching);
  const now = useNow(30_000, p?.executableAt);
  const back = onBack ? (
    <div className="pd-back">
      <IconButton glyph="back" label={W.back} onClick={onBack} />
      <span className="pd-back__idx os-t-mono">#{index}</span>
      <span className="pd-sp" />
      {p && squad.data && !isConfigRecord(p) ? <Formation {...formationInput(p, squad.data, needsYou(p, squad.data, viewer, now))} /> : null}
    </div>
  ) : null;

  if (!p || !squad.data) {
    if (readState.failed || mismatch) {
      return (
        <article className="pd" data-testid="s10" aria-label={`Proposal ${index}`} ref={retryFocus.root} tabIndex={-1}>
          {back}
          <div className="pp-note" role="alert" data-testid="s10-error">
            <Glyph name="bang" />
            <p className="os-t-body">{mismatch ? "This read belongs to a different proposal. Check again." :
                <ReadErrorText error={shownFailure.error} retrying={shownFailure.retrying} fallback={W.readError} />}</p>
            <button type="button" className="os-btn os-btn--secondary os-btn--small" onClick={() => {
              retryFocus.remember();
              void Promise.all([prop.refetch(), squad.refetch()]);
            }}>{W.tryAgain}</button>
          </div>
        </article>
      );
    }
    return (
      <>
        {!paused && <span className="os-sr" role="status">{`Loading proposal #${index}…`}</span>}
        <article className="pd" data-testid="s10" aria-label={`Proposal ${index}`} aria-busy={!paused || undefined}>
          {back}
          {paused ? <p className="pp-note" role="status">{`Offline. Reconnect to load proposal #${index}.`}</p> : <DetailSkeleton />}
        </article>
      </>
    );
  }

  const snapshot = squad.data;
  const inconsistent = snapshot.threshold !== p.threshold;
  const changed = changedDecision(listRow, p);
  const failed = readState.failed || readState.autoRecheck || inconsistent || changed;
  const batch = p.kind === "batch";
  const retry = () => Promise.all([prop.refetch(), squad.refetch(), (changed || batch) && refreshList?.()]);
  const previous = failed || prop.isStale || !p.read.match;
  const link = readOnly || batch || failed || !p.read.match ? null : proposalLink({ network: settings.network, multisig, index, snapshot, proposal: p });
  const needs = needsYou(p, snapshot, viewer, now);
  const reviewed = previous || prop.isPaused || squad.isPaused || squad.isStale ? null : snapshot;
  return (
    <article className="pd" aria-label={`Proposal ${p.index}`} data-testid="s10" data-status={p.status} ref={retryFocus.root} tabIndex={-1}>
      {back}
      {paused && !failed && <p className="pp-note" role="status">Offline. Showing the last read of this proposal.</p>}
      <Head link={link} p={p} snapshot={snapshot} viewer={viewer} now={now} needs={needs} />
      {failed ? (
        <div className="pp-note" role="alert" data-testid="s10-cached">
          <p className="os-t-body-small">{batch ? "The batch or its members could not be verified. Refresh to review the items." : changed
            ? "The list and proposal show different decisions. Refresh both before signing."
            : "Showing an earlier read. Refresh the proposal and members before signing."}</p>
          <Button tone="secondary" small onClick={retry}>{W.tryAgain}</Button>
        </div>
      ) : null}
      {isFinished(p) ? <DecidedBar p={p} now={now} /> : <>
        {!batch && !isConfigRecord(p) && <VerdictBar p={p} previous={previous} />}
        <Timing p={p} snapshot={snapshot} viewer={viewer} now={now} />
      </>}
      {isFinished(p) && !batch ? null : <Flags p={p} />}
      {batch ? !failed && <BatchWalkthrough proposal={p} refreshing={prop.isFetching || squad.isFetching} onRefresh={retry}
        vote={!readOnly && <BatchVote p={p} snapshot={snapshot} viewer={viewer}
          expired={previous || squad.isStale || prop.isPaused || squad.isPaused} />} /> : <>
        {!readOnly && !failed && !prop.isFetching && !squad.isFetching && !prop.isPaused && !squad.isPaused &&
          <NestedVote p={p} snapshot={snapshot} />}
        <Changes p={p} snapshot={snapshot} />
        <ReviewedSquadron.Provider value={reviewed}>
          <DetailPanels order={DETAIL_PANEL_ORDER} input={{ proposal: p }} />
        </ReviewedSquadron.Provider>
        <Instructions p={p} />
      </>}
      <Approvals p={p} snapshot={snapshot} viewer={viewer} needs={needs} />
      <ReadFrom p={p} />
      {!batch && !failed && <Button tone="secondary" className="pd-refresh" small onClick={retry} disabled={prop.isFetching || squad.isFetching}>Refresh proposal</Button>}
      {!readOnly && !batch && !failed && <Dock p={p} snapshot={snapshot} viewer={viewer} walletName={walletName} now={now} checkedAt={prop.dataUpdatedAt} previous={previous} refresh={retry} />}
    </article>
  );
}
