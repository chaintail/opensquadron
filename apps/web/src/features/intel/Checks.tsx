/**
 * S18: every check of one proposal with the inputs that decided it, their sources and ages, the
 * price tolerance applied, and "Run again". Market first, then the proposal, then the data.
 */
import { useEffect, useMemo, useState } from "react";
import type { CSSProperties, ReactElement, ReactNode } from "react";
import "@opensquadron/ui-tokens/tokens.css";
import { Button, Glyph, IconButton, KitStyles, SectionHead, age, clock } from "@opensquadron/ui-web";
import { navigate, useIdentity, useParams } from "../../app/index.ts";
import { useProposal, useSquadron } from "../../data/api/index.ts";
import { FRESH_MS, PROVIDER, SECTIONS, proposalHref, usesCoingecko } from "./model.ts";
import type { CheckView, InputRow, Section } from "./model.ts";
import { AttributionRow, Bone, Note, RefreshIcon, ToleranceControl, VERDICT_GLYPH, VerdictChip } from "./parts.tsx";
import { IntelStyles } from "./styles.ts";
import { PriceComparison } from "../market/PriceComparison.tsx";
import { useChecks, useTolerance } from "./useChecks.ts";
import type { Checks } from "./useChecks.ts";
import { W } from "./words.ts";
import type { ProposalView } from "@opensquadron/contracts";

const SECTION_WORD: Record<Section, string> = { market: W.market, proposal: W.proposal, data: W.data };

/** "14:02:11" in the reader's zone. */
function ranClock(at: number): string {
  return new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).format(new Date(at));
}

/** Height of the shell's phone tab bar, so the dock sits on top of it. */
function useTabbarLift(): number {
  const [lift, setLift] = useState(0);
  useEffect(() => {
    const bar = document.querySelector<HTMLElement>("main ~ nav");
    if (!bar) return;
    const read = () => setLift(bar.getBoundingClientRect().height);
    read();
    const ro = new ResizeObserver(read);
    ro.observe(bar);
    return () => ro.disconnect();
  }, []);
  return lift;
}

function Inputs({ view, now }: { view: CheckView; now: number }): ReactElement {
  return (
    <div className="ck-inputs" data-testid={`s18-inputs-${view.key}`} role="table" aria-label={`${view.title} ${W.input}`}>
      <div className="ck-in ck-in--head os-t-placard" role="row" aria-hidden="true">
        <span role="columnheader">{W.input}</span>
        <span role="columnheader">{W.value}</span>
        <span role="columnheader">{W.source}</span>
        <span role="columnheader">{W.age}</span>
      </div>
      {view.inputs.map((r: InputRow, i) => (
        <div className="ck-in" role="row" key={`${r.label}-${i}`}>
          <span className="ck-in__l os-t-body" role="rowheader">{r.label}</span>
          <span className="ck-in__v os-t-body os-num" role="cell">{r.value}</span>
          <span className={r.reading || r.tag ? "ck-in__r os-t-mono-small" : "ck-in__r ck-in__r--none"} role="presentation">
            {r.reading ? <ReadingCells reading={r.reading} now={now} /> : r.tag ? (
              <>
                <span className="ck-in__s" role="cell">{W.proposal}</span>
                <span className="ck-in__a" role="cell">{r.tag}</span>
              </>
            ) : (
              <>
                <span className="ck-in__s" role="cell" />
                <span className="ck-in__a" role="cell" />
              </>
            )}
          </span>
        </div>
      ))}
    </div>
  );
}

function ReadingCells({ reading, now }: { reading: NonNullable<InputRow["reading"]>; now: number }): ReactElement {
  const invalid = reading.observedAt > now || (reading.sourceAt ?? 0) > now;
  const elapsed = Math.max(0, now - Math.min(reading.observedAt, reading.sourceAt ?? reading.observedAt));
  const old = invalid || reading.stale || elapsed > FRESH_MS;
  return (
    <>
      <span className="ck-in__s" role="cell">{PROVIDER[reading.source]}</span>
      <span className={old ? "ck-in__a ck-in__a--old" : "ck-in__a"} role="cell">
        {old ? <Glyph name="bang" /> : null}
        {invalid ? "Invalid time" : `${age(elapsed)}${old ? " old" : ""}`}
      </span>
    </>
  );
}

function Block({ view, now }: { view: CheckView; now: number }): ReactElement {
  const [open, setOpen] = useState(true);
  return (
    <div className="ck-block" data-open={open} data-verdict={view.verdict} data-testid={`s18-check-${view.key}`}>
      <button type="button" className="ck-block__head" aria-expanded={open} onClick={() => setOpen(!open)} aria-label={`${view.title} ${view.words}`}>
        <span className="ck-row__glyph" role="img" aria-label={view.verdict}><Glyph name={VERDICT_GLYPH[view.verdict]} /></span>
        <span className="ck-row__title os-t-label">{view.title}</span>
        <span className="ck-row__fig os-t-body" data-verdict={view.verdict}>{view.figure ?? view.words}</span>
        <span className="ck-block__chev"><Glyph name="right" /></span>
        <span className="ck-block__sub os-t-caption" data-verdict={view.verdict}>
          {view.figure !== undefined ? view.words : null}
        </span>
      </button>
      <div className="ck-block__body">
        <div className="ck-block__clip">
          <div className="ck-block__in">
            <Inputs view={view} now={now} />
            {view.rule ? <p className="ck-rule os-t-caption">{view.rule}</p> : null}
          </div>
        </div>
      </div>
    </div>
  );
}

/** The head: back, the title, and when the checks are read their verdict, the time and "Run again". */
function Frame({ multisig, index, meta, run, children }: { multisig: string; index: string; meta?: ReactNode; run?: ReactNode; children: ReactNode }): ReactElement {
  return (
    <>
      <header className="ck-head">
        <IconButton glyph="back" label={W.back(index)} onClick={() => navigate(proposalHref(multisig, index))} data-testid="s18-back" />
        <span className="ck-head__idx os-t-mono">#{index}</span>
        <h1 className="os-t-title" data-testid="s18-title">{W.title(index)}</h1>
        {meta ? <div className="ck-meta">{meta}</div> : null}
        {run}
      </header>
      {children}
    </>
  );
}

function Skeleton(): ReactElement {
  return (
    <div className="ck-skel" aria-hidden="true" data-testid="s18-loading">
      <div className="os-card ck-tol"><Bone className="ck-bone--block" /></div>
      <div className="ck-sec">
        <span className="os-t-placard">{W.market}</span>
        <div className="os-card" style={{ marginTop: "var(--spacing-2)" }}><Bone className="ck-bone--block" /></div>
      </div>
    </div>
  );
}

function RunButton({ c, className, testId }: { c: Checks; className?: string; testId: string }): ReactElement {
  return (
    <Button tone="primary" className={className} testId={testId} aria-busy={c.running} onClick={() => void c.run()}>
      <RefreshIcon />
      {W.runAgain}
    </Button>
  );
}

function Loaded({ p, c, editable }: { p: ProposalView; c: Checks; editable: boolean }): ReactElement {
  const [, setTolerance] = useTolerance(p.multisig);
  const lift = useTabbarLift();
  const bySection = useMemo(() => SECTIONS.map((s) => [s, c.views.filter((v) => v.section === s)] as const).filter(([, v]) => v.length > 0), [c.views]);
  const style = { "--ck-dock-lift": `${lift}px` } as CSSProperties;
  const meta = (
    <>
      {c.ranAt > 0 ? <span className="ck-ran os-t-mono-small" data-testid="s18-ran">{W.ran(ranClock(c.ranAt))}</span> : null}
      <VerdictChip verdict={c.summary.verdict} testId="s18-verdict" />
    </>
  );
  return (
    <Frame multisig={p.multisig} index={p.index} meta={meta} run={<RunButton c={c} className="ck-head__run" testId="s18-run" />}>
      {c.stale ? (
        <div style={{ marginTop: "var(--spacing-3)" }}>
          <Note testId={c.initialError ? "s18-error" : "s18-stale"} action={<Button tone="secondary" small onClick={() => void c.run()}>{W.tryAgain}</Button>}>{W.couldNot}</Note>
        </div>
      ) : null}
      <section className="os-card ck-tol" aria-labelledby="ck-tol-h">
        <div className="ck-tol__body">
          <ToleranceControl value={c.toleranceBps} onChange={setTolerance} editable={editable} />
          <div className="ck-tol__foot">
            <h2 className="os-t-label" id="ck-tol-h">{W.priceTolerance}</h2>
            <p className="ck-tol__hint os-t-caption" data-testid="s18-tolerance-hint">{editable ? W.savedHere : W.readOnly}</p>
          </div>
        </div>
      </section>
      {bySection.map(([section, views]) => (
        <section className="ck-sec" key={section} data-testid={`s18-section-${section}`} aria-labelledby={`ck-${section}`}>
          <SectionHead title={SECTION_WORD[section]} id={`ck-${section}`} />
          <div className="os-card">
            {views.map((v) => <Block key={v.key} view={v} now={c.now} />)}
            {section === "market" && usesCoingecko(views) ? <AttributionRow testId="s18-attribution" /> : null}
          </div>
          {section === "market" && <PriceComparison assets={c.assets} checks={c.checks} now={c.now} credited={usesCoingecko(views)} />}
        </section>
      ))}
      <div className="ck-dock" style={style} data-testid="s18-dock">
        <RunButton c={c} testId="s18-run-dock" />
      </div>
    </Frame>
  );
}

function Failed({ multisig, index, onRetry }: { multisig: string; index: string; onRetry: () => void }): ReactElement {
  return (
    <Frame multisig={multisig} index={index}>
      <div style={{ marginTop: "var(--spacing-3)" }}>
        <Note testId="s18-error" action={<Button tone="secondary" small onClick={onRetry}>{W.tryAgain}</Button>}>{W.couldNot}</Note>
      </div>
    </Frame>
  );
}

function Body({ multisig, index }: { multisig: string; index: string }): ReactElement {
  const prop = useProposal({ multisig, index });
  const squad = useSquadron({ multisig });
  const { identity } = useIdentity();
  const p = prop.data;
  if (!p) {
    if (prop.isError) return <Failed multisig={multisig} index={index} onRetry={() => void prop.refetch()} />;
    return <Frame multisig={multisig} index={index}><Skeleton /></Frame>;
  }
  const editable = identity.mode === "wallet" && (squad.data?.members.some((m) => m.key === identity.key) ?? false);
  // A decided proposal: checks read now, after the decision, would judge a trade that is already settled.
  const decided = p.status === "executed" || p.status === "rejected" || p.status === "cancelled" ? W.decided[p.status] : null;
  if (decided) {
    return <Frame multisig={multisig} index={index}><p className="os-t-body" style={{ margin: "var(--spacing-3) 0 0" }} data-testid="s18-decided">{W.decidedLine(decided, clock(p.statusAt, Date.now()))}</p></Frame>;
  }
  return <Checked p={p} editable={editable} />;
}

function Checked({ p, editable }: { p: ProposalView; editable: boolean }): ReactElement {
  const c = useChecks(p);
  if (c.state === "loading") return <Frame multisig={p.multisig} index={p.index}><Skeleton /></Frame>;
  if (c.state === "error") return <Failed multisig={p.multisig} index={p.index} onRetry={() => void c.run()} />;
  if (c.views.length === 0) {
    return (
      <Frame multisig={p.multisig} index={p.index}>
        <p className="os-t-body os-muted" data-testid="s18-empty">{W.noChecks}</p>
      </Frame>
    );
  }
  return <Loaded p={p} c={c} editable={editable} />;
}

export function ChecksScreen(): ReactElement {
  const params = useParams();
  return (
    <div className="ck" data-testid="s18">
      <KitStyles />
      <IntelStyles />
      <Body multisig={params.multisig ?? ""} index={params.index ?? ""} />
    </div>
  );
}
