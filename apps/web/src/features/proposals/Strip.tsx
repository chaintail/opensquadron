/**
 * One proposal as a flight strip (S09, and S05 uses the same kit part).
 */
import type { ReactNode } from "react";
import type { ProposalView, SquadronSnapshot, UnixMs } from "@opensquadron/contracts";
import { describe } from "@opensquadron/decode";
import { CheckChip, CountdownChip, FlightStrip, Formation, Glyph, Tag, ToneTag } from "@opensquadron/ui-web";
import { FLAG_TITLES, W } from "./words.ts";
import { formationInput, isFinished, kindWord, leadAction, memberOf, simView, stripAge, stripAmount, stripState, warningFlag } from "./model.ts";

/** Joins hyphenated names ("SOL-PERP") with a no-break hyphen so a line never breaks inside one. */
export function keepNames(text: string): string {
  return text.replace(/([A-Za-z0-9])-([A-Za-z0-9])/g, "$1\u2011$2");
}

export function proposalTitle(p: ProposalView): string {
  const a = leadAction(p);
  return keepNames(a ? describe(a).title : `#${p.index}`);
}

function checks(p: ProposalView, snapshot: SquadronSnapshot): ReactNode[] {
  const out: ReactNode[] = [];
  // A decided proposal's end chip says what happened; a warning about its instructions is for signers still deciding.
  const flag = isFinished(p) ? undefined : warningFlag(p);
  if (flag) {
    out.push(
      <span key="warn" data-testid={`s09-row-${p.index}-warning`}>
        <CheckChip tone={flag.severity === "danger" ? "stop" : "review"}>{FLAG_TITLES[flag.code]}</CheckChip>
      </span>,
    );
  }
  if (!isFinished(p)) {
    const sim = simView(p);
    for (const id of sim.tags) {
      out.push(<Tag key={id} id={id} />);
    }
  }
  if (p.stale) {
    out.push(
      <span key="stale" data-testid={`s09-row-${p.index}-stale`}>
        <CheckChip tone="none">{W.stale}</CheckChip>
      </span>,
    );
  }
  if (memberOf(snapshot, p.creator)?.kind === "agent") out.push(<ToneTag key="agent" tone="machine" glyph={null} testId={`s09-row-${p.index}-agent`}>{W.agent}</ToneTag>);
  return out.slice(0, 3);
}

function end(p: ProposalView, snapshot: SquadronSnapshot, needs: boolean): ReactNode {
  if (p.status === "executed") return <CheckChip tone="pass">{W.executed}</CheckChip>;
  if (p.status === "rejected") return <CheckChip tone="stop">{W.rejected}</CheckChip>;
  if (p.status === "cancelled") return <CheckChip tone="none">{W.cancelled}</CheckChip>;
  if (p.status === "approved") return <CountdownChip executableAt={p.executableAt ?? 0} testId={`s09-row-${p.index}-countdown`} />;
  return <Formation {...formationInput(p, snapshot, needs)} testId={`s09-row-${p.index}-approvals`} />;
}

export function ProposalStrip({ p, snapshot, needs, now, href, selected }: { p: ProposalView; snapshot: SquadronSnapshot; needs: boolean; now: UnixMs; href: string; selected?: boolean }) {
  const creator = memberOf(snapshot, p.creator);
  return (
    <FlightStrip
      state={stripState(p, needs, now)}
      index={`#${p.index}`}
      kind={kindWord(p)}
      vault={p.vaultIndex === undefined ? undefined : W.vault(p.vaultIndex)}
      agent={creator?.kind === "agent" ? (creator.label ?? undefined) : undefined}
      age={stripAge(p.statusAt, now)}
      title={proposalTitle(p)}
      amount={stripAmount(p)}
      checks={checks(p, snapshot)}
      end={
        <>
          {end(p, snapshot, needs)}
          <span className="pp-open os-t-label">
            {needs ? W.needs : null}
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
    <div className="os-strips pp-skel" aria-hidden="true">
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
