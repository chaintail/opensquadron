/**
 * S13 Health: whether the squadron's setup is safe, with the evidence for each check, read like a
 * preflight checklist: one row per check, a mark, the reason.
 *
 * Reads only through the data hooks. A check with no finding is shown as not run, never as passed.
 * The one action in Cut 1 is "Cancel" on a lingering approved proposal, for a connected voter; it
 * opens the sign sheet (S11), where the hold-to-confirm lives.
 */
import { useMemo } from "react";
import type { ReactNode } from "react";
import type { Finding, ProposalView, SquadronSnapshot } from "@opensquadron/contracts";
import { Button, CheckChip, CountdownChip, FlightStrip, Glyph, KitStyles, SectionHead, ToneTag, clock } from "@opensquadron/ui-web";
import { useHealth, useProposals, useSquadron } from "../../data/api/index.ts";
import { navigate, readFailure, useIdentity, useParams } from "../../app/index.ts";
import { ErrorRow, PageHead, useNow } from "../members/shared.tsx";
import { kindWord, stripAge, stripAmount, stripState } from "../proposals/model.ts";
import { proposalTitle } from "../proposals/Strip.tsx";
import { ALWAYS, byCheck, checkRows, lingering, summary, VERDICT_WORD } from "./model.ts";
import type { CheckRow, Summary, Verdict } from "./model.ts";
import { W } from "./words.ts";
import "./health.css";

const TAG_TONE: Record<Verdict, "pass" | "review" | "stop"> = { pass: "pass", review: "review", stop: "stop" };

/** The preflight rows the skeleton draws: the five P0 checks with their words hidden. */
const STAND_IN: CheckRow[] = ALWAYS.map((id) => ({ id, name: W.names[id], verdict: "pass", ran: true, evidence: "60 s between approval and execute." }));
const STAND_IN_SUMMARY: Summary = { tone: "pass", text: W.summaryPass(5) };

/** Circle for pass, square for look, diamond for stop: the same shapes as the S03 health dot. */
function Mark({ verdict }: { verdict: Verdict }) {
  const glyph = verdict === "pass" ? "check" : verdict === "review" ? "bang" : "x";
  return (
    <span className={`s13-mark s13-mark--${verdict}`} role="img" aria-label={VERDICT_WORD[verdict]}>
      <Glyph name={glyph} />
    </span>
  );
}

function SummaryBar({ s, line, skeleton }: { s: Summary; line: string; skeleton?: boolean }) {
  return (
    <div className={`s13-summary s13-summary--${s.tone}`} data-testid="s13-summary" data-tone={s.tone}>
      <Mark verdict={s.tone} />
      <div className="s13-summary__text">
        <span className="os-t-label s13-summary__head s13-sk">{s.text}</span>
        <span className={skeleton ? "os-t-caption s13-sk" : "os-t-caption"} data-testid="s13-summary-slot">
          {line}
        </span>
      </div>
    </div>
  );
}

function CheckItem({ row }: { row: CheckRow }) {
  const id = row.id.toLowerCase();
  return (
    <li className="s13-check" data-testid={`s13-check-${id}`} data-verdict={row.verdict} data-ran={row.ran}>
      <Mark verdict={row.verdict} />
      <div className="s13-check__body">
        <span className="os-t-label s13-check__name s13-sk">{row.name}</span>
        <span className="os-t-caption s13-check__evidence s13-sk" data-testid={`s13-check-${id}-evidence`}>
          {row.evidence}
        </span>
      </div>
      <span className="s13-check__tag">
        <ToneTag tone={TAG_TONE[row.verdict]}>{VERDICT_WORD[row.verdict]}</ToneTag>
      </span>
    </li>
  );
}

function LingeringStrip({ p, snapshot, now, onCancel }: { p: ProposalView; snapshot: SquadronSnapshot | undefined; now: number; onCancel: ((p: ProposalView) => void) | null }): ReactNode {
  const creator = snapshot?.members.find((m) => m.key === p.creator);
  const chips: ReactNode[] = [];
  if (p.stale) chips.push(<CheckChip key="stale" tone="none">Stale</CheckChip>);
  chips.push(<CountdownChip key="ready" executableAt={p.executableAt ?? 0} />);
  return (
    <FlightStrip
      state={p.stale ? "flagged" : stripState(p, false, now)}
      index={`#${p.index}`}
      kind={kindWord(p)}
      vault={p.vaultIndex === undefined ? undefined : `Vault ${p.vaultIndex}`}
      agent={creator?.kind === "agent" ? (creator.label ?? undefined) : undefined}
      age={stripAge(p.statusAt, now)}
      title={proposalTitle(p)}
      amount={stripAmount(p)}
      checks={chips}
      end={
        onCancel ? (
          <Button small onClick={() => onCancel(p)} aria-label={`${W.cancel} proposal ${p.index}`} testId={`s13-lingering-${p.index}-cancel`}>
            {W.cancel}
          </Button>
        ) : undefined
      }
      testId={`s13-lingering-${p.index}`}
    />
  );
}

export function Health() {
  const { multisig = "" } = useParams();
  const { identity, canSign } = useIdentity();
  const now = useNow(15_000);
  const health = useHealth({ multisig });
  const squadron = useSquadron({ multisig });
  const proposals = useProposals({ multisig });

  const findings: Finding[] | undefined = health.data;
  const snapshot = squadron.data;
  const slot = snapshot?.slot ?? findings?.flatMap((f) => f.sources).find((r) => r.slot !== undefined)?.slot;

  const rows = useMemo(() => (findings ? checkRows(findings, snapshot, proposals.data) : null), [findings, snapshot, proposals.data]);
  const waiting = useMemo(() => lingering(findings ? byCheck(findings).get("H5") : undefined, proposals.data), [findings, proposals.data]);

  const viewerKey = identity.mode === "none" ? null : identity.key;
  const me = snapshot?.members.find((m) => m.key === viewerKey);
  const canCancel = canSign && me?.vote === true;
  const cancel = (p: ProposalView) => navigate(`/s/${encodeURIComponent(multisig)}/proposals/${encodeURIComponent(p.index)}/sign/cancel`);

  const healthFailure = readFailure(health);
  const proposalsFailure = readFailure(proposals);
  const shownFailure = healthFailure.failed ? healthFailure : proposalsFailure;
  const skeleton = !rows && !healthFailure.failed;
  const failed = healthFailure.failed || proposalsFailure.failed;
  const retry = () => {
    for (const q of [health, squadron, proposals]) if (q.isError) void q.refetch();
  };
  const at = rows && health.dataUpdatedAt ? clock(health.dataUpdatedAt, Date.now()) : null;
  const line = W.readAt(slot ?? 0);
  const shown = rows ?? STAND_IN;
  const sum = rows ? summary(rows) : STAND_IN_SUMMARY;

  return (
    <div className="sx-page s13" data-testid="s13">
      <KitStyles />
      <PageHead title={W.title} />
      {failed ? <ErrorRow message={W.readError} error={shownFailure.error} retrying={shownFailure.retrying} showingFrom={at ? W.showingFrom(at) : null} onRetry={retry} testId="s13-error" /> : null}
      {rows || skeleton ? (
        <div className={skeleton ? "s13-body is-skel" : "s13-body"} aria-busy={skeleton || undefined}>
          <SummaryBar s={sum} line={slot === undefined && !skeleton ? "" : line} skeleton={skeleton} />
          <ol className="os-card s13-checks" aria-label="Checks">
            {shown.map((row) => (
              <CheckItem key={row.id} row={row} />
            ))}
          </ol>
          {waiting.length > 0 ? (
            <section className="s13-lingering" data-testid="s13-lingering" aria-labelledby="s13-lingering-title">
              <SectionHead title={W.lingering} id="s13-lingering-title" />
              <div className="os-strips">
                {waiting.map((p) => (
                  <LingeringStrip key={p.index} p={p} snapshot={snapshot} now={now} onCancel={canCancel ? cancel : null} />
                ))}
              </div>
            </section>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
