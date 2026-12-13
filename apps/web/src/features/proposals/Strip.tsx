/**
 * One proposal as a flight strip (S09, and S05 uses the same kit part).
 */
import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import type { ProposalView, SquadronSnapshot, UnixMs } from "@opensquadron/contracts";
import { isConfigRecord } from "@opensquadron/decode";
import { CheckChip, countdown, FlightStrip, Formation, Glyph, Tag, ToneTag } from "@opensquadron/ui-web";
import type { Viewer } from "./model.ts";
import { paymentReview } from "./payments.ts";
import { unlockTime } from "./timing.ts";
import { FLAG_TITLES, W } from "./words.ts";
import { chainLocked, executionBlock, formationInput, hasUnknownInstruction, isFinished, isWatchOnly, kindWord, actionHeading, memberOf, simView, stripAge, stripAmount, stripState, warningFlag } from "./model.ts";

/** Joins hyphenated names ("SOL-PERP") with a no-break hyphen so a line never breaks inside one. */
export function keepNames(text: string): string {
  return text.replace(/([A-Za-z0-9])-([A-Za-z0-9])/g, "$1\u2011$2");
}

export function proposalTitle(p: ProposalView): string {
  return keepNames(actionHeading(p));
}

function checks(p: ProposalView, snapshot: SquadronSnapshot, previousRead: boolean): ReactNode[] {
  const out: ReactNode[] = [];
  const payments = p.kind === "batch" ? null : paymentReview(p.actions);
  if (payments?.repeated && !isFinished(p)) out.push(<CheckChip key="repeat" tone="review">Repeated destination</CheckChip>);
  // A decided proposal's end chip says what happened; a warning about its instructions is for signers still deciding.
  const flag = isFinished(p) ? undefined : warningFlag(p);
  if (flag) {
    out.push(
      <span key="warn" data-testid={`s09-row-${p.index}-warning`}>
        <CheckChip tone={flag.severity === "danger" ? "stop" : "review"}>{FLAG_TITLES[flag.code]}</CheckChip>
      </span>,
    );
  }
  if (!isFinished(p) && p.stale) {
    out.push(
      <span key="stale" data-testid={`s09-row-${p.index}-stale`}>
        <CheckChip tone="none">{W.stale}</CheckChip>
      </span>,
    );
  }
  if (!isConfigRecord(p) && memberOf(snapshot, p.creator)?.kind === "agent") out.push(<ToneTag key="agent" tone="machine" glyph={null} testId={`s09-row-${p.index}-agent`}>{W.agent}</ToneTag>);
  if (p.kind !== "batch" && !isConfigRecord(p) && !isFinished(p) && p.status !== "draft") {
    if ((!p.read.match || previousRead) && p.simulation?.verdict === "confirmed") out.push(<CheckChip key="cached" tone="review">Earlier simulation</CheckChip>);
    else for (const id of simView(p).tags) out.push(<Tag key={id} id={id} />);
  }
  return out.slice(0, 3);
}

export function UnlockChip({ at, testId, locked }: { at: number; testId?: string; locked?: boolean }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = () => {
      const time = Date.now();
      setNow(time);
      const left = at - time;
      if (left > 0) timer = setTimeout(tick, left % 1000 || 1000);
    };
    tick();
    return () => clearTimeout(timer);
  }, [at]);
  return (
    <span className="os-src os-src--you" data-testid={testId} role="timer">
      <Glyph name="clock" />{now < at ? `Unlocks in\u00a0${countdown(at - now)}` : locked ? "Check unlock" : "Unlocked"}
    </span>
  );
}

function end(p: ProposalView, snapshot: SquadronSnapshot, needs: boolean): ReactNode {
  if (p.status === "executed") return <CheckChip tone="pass">{W.executed}</CheckChip>;
  if (p.status === "rejected") return <CheckChip tone="stop">{W.rejected}</CheckChip>;
  if (p.status === "cancelled") return <CheckChip tone="none">{W.cancelled}</CheckChip>;
  if (p.status === "draft") return <CheckChip tone="none">Draft</CheckChip>;
  if (p.kind === "batch") {
    if (!p.read.match) return <CheckChip tone="stop">Endpoints disagree</CheckChip>;
    return <CheckChip tone="review">{p.status === "approved" ? W.approved : p.stale ? "Voting closed" : W.voting}</CheckChip>;
  }
  if (p.status === "approved") {
    const block = executionBlock(p, snapshot);
    const at = unlockTime(p, snapshot);
    if (block || at === undefined) return <CheckChip tone="stop">{block ?? "Unlock time unverified"}</CheckChip>;
    return <UnlockChip at={at} locked={chainLocked(p)} testId={`s09-row-${p.index}-countdown`} />;
  }
  if (p.stale) return <CheckChip tone="none">Voting closed</CheckChip>;
  if (!p.read.match) return <CheckChip tone="stop">Endpoints disagree</CheckChip>;
  if (hasUnknownInstruction(p)) return <CheckChip tone="stop">Approval blocked</CheckChip>;
  return <Formation {...formationInput(p, snapshot, needs)} testId={`s09-row-${p.index}-approvals`} />;
}

function personalStatus(p: ProposalView, viewer: Viewer, needs: boolean) {
  if (isWatchOnly(viewer) || !viewer.key || isFinished(p)) return null;
  if (p.kind !== "batch" && needs && p.status === "active") return hasUnknownInstruction(p) ? "Review" : W.needs;
  if (p.cancelled.includes(viewer.key)) return "Voted to cancel";
  if (p.kind !== "batch" && needs) return "Review execution";
  if (p.approved.includes(viewer.key)) return "You approved";
  if (p.rejected.includes(viewer.key)) return "You rejected";
  return null;
}

export function ProposalStrip({ p, snapshot, needs, now, href, selected, viewer, previousRead }: { viewer: Viewer; previousRead: boolean; p: ProposalView; snapshot: SquadronSnapshot; needs: boolean; now: UnixMs; href: string; selected?: boolean }) {
  const creator = isConfigRecord(p) ? undefined : memberOf(snapshot, p.creator);
  return (
    <FlightStrip
      state={stripState(p, needs, now, snapshot)}
      index={`#${p.index}`}
      kind={kindWord(p)}
      vault={p.vaultIndex === undefined ? undefined : W.vault(p.vaultIndex)}
      agent={creator?.kind === "agent" ? (creator.label ?? undefined) : undefined}
      age={stripAge(p.statusAt, now)}
      title={proposalTitle(p)}
      amount={stripAmount(p)}
      checks={checks(p, snapshot, previousRead)}
      end={
        <>
          {end(p, snapshot, needs)}
          <span className="pp-open os-t-label">
            {personalStatus(p, viewer, needs)}
            <Glyph name="right" />
          </span>
        </>
      }
      href={href}
      selected={selected}
      testId={`s09-row-${p.index}`}
    />
  );
}

/** Stand-in strips with the real strip's rows, so nothing moves when data arrives. */
export function StripSkeleton({ n }: { n: number }) {
  return (
    <div className="os-strips pp-skel" aria-hidden="true" inert>
      {Array.from({ length: n }, (_, i) => (
        <FlightStrip
          key={i}
          state="waiting"
          index="#00"
          kind="Hedge"
          vault="Vault 0"
          age="4 min"
          title="Open a short position"
          amount="0.0000 SOL"
          end={<span className="pp-bone os-t-mono-small">0 of 0</span>}
        />
      ))}
    </div>
  );
}
