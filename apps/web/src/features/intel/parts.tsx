/**
 * Pieces the intelligence panel and S18 share. The verdict chip, the reading chip with the "old"
 * form, the check row, the attribution row and the tolerance control are listed for the kit
 * (D-03 change request) and built here until they land there, from kit parts and token roles.
 * The refresh and outside-link glyphs are drawn here with the kit's stroke role.
 */
import { useEffect, useRef, useState } from "react";
import type { ReactElement, ReactNode } from "react";
import type { FindingVerdict, Reading, UnixMs } from "@opensquadron/contracts";
import { Glyph, ToneTag, age } from "@opensquadron/ui-web";
import type { GlyphName } from "@opensquadron/ui-web";
import { FRESH_MS, PROVIDER, TOLERANCES, bpsText, chipSources } from "./model.ts";
import type { CheckView } from "./model.ts";
import { W } from "./words.ts";

const NBSP = " ";
const VERDICT_WORD: Record<FindingVerdict, string> = { pass: W.pass, review: W.review, stop: W.stop };
export const VERDICT_GLYPH: Record<FindingVerdict, GlyphName> = { pass: "check", review: "bang", stop: "x" };

/**
 * Verdict chip: the glyph first, the fixed word, a wash of its hue. A verdict that changes after a
 * re-run swaps in place and its wash fades out over the highlight duration; no movement.
 */
export function VerdictChip({ verdict, testId }: { verdict: FindingVerdict; testId?: string }): ReactElement {
  const shown = useRef(verdict);
  const [tint, setTint] = useState(false);
  useEffect(() => {
    if (shown.current === verdict) return;
    shown.current = verdict;
    setTint(true);
  }, [verdict]);
  return (
    <span className="ck-verdict" data-verdict={verdict} data-tint={tint || undefined} onAnimationEnd={() => setTint(false)} data-testid={testId}>
      <ToneTag tone={verdict}>{VERDICT_WORD[verdict]}</ToneTag>
    </span>
  );
}

/** "CMC 8 s"; after the freshness limit, or when the reading says so, "CMC 6 min old". */
export function ReadingChip({ reading, now, testId }: { reading: Pick<Reading<unknown>, "source" | "observedAt" | "sourceAt" | "stale">; now: UnixMs; testId?: string }): ReactElement {
  const invalid = reading.observedAt > now || (reading.sourceAt ?? 0) > now;
  const elapsed = Math.max(0, now - Math.min(reading.observedAt, reading.sourceAt ?? reading.observedAt));
  const old = invalid || reading.stale || elapsed > FRESH_MS;
  return (
    <span className={old ? "os-src os-src--old" : "os-src"} data-testid={testId}>
      {old ? <Glyph name="bang" /> : null}
      {`${PROVIDER[reading.source]}${NBSP}${invalid ? "invalid time" : age(elapsed)}${old && !invalid ? `${NBSP}old` : ""}`}
    </span>
  );
}

/** One check: glyph, title, the number that decided it, then its words and the readings behind it. */
export function CheckRow({ view, now, testId }: { view: CheckView; now: UnixMs; testId?: string }): ReactElement {
  const chips = chipSources(view);
  return (
    <li className="ck-row" data-verdict={view.verdict} data-testid={testId}>
      <span className="ck-row__glyph" role="img" aria-label={VERDICT_WORD[view.verdict]}>
        <Glyph name={VERDICT_GLYPH[view.verdict]} />
      </span>
      <span className="ck-row__title os-t-label">{view.title}</span>
      <span className="ck-row__fig os-t-body">{view.figure ?? view.words}</span>
      {view.figure !== undefined || chips.length > 0 ? (
        <span className="ck-row__sub">
          {view.figure !== undefined ? <span className="os-t-caption">{view.words}</span> : null}
          {chips.map((r) => (
            <ReadingChip key={r.source} reading={r} now={now} />
          ))}
        </span>
      ) : null}
    </li>
  );
}

/** Outside-link and refresh glyphs: outline, in the kit's icon stroke. */
function Icon({ d }: { d: string }): ReactElement {
  return (
    <svg className="os-glyph ck-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d={d} fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
export const RefreshIcon = (): ReactElement => <Icon d="M19.5 12a7.5 7.5 0 1 1-2.4-5.5M19.5 4.5v4.2h-4.2" />;
export const OutIcon = (): ReactElement => <Icon d="M9 5.5h9.5V15M18.5 5.5 6 18" />;

/** The Coingecko attribution, line form, under the data it credits. */
export function AttributionRow({ testId }: { testId?: string }): ReactElement {
  return (
    <p className="ck-attr os-t-caption" data-testid={testId}>
      <a href={W.attributionUrl} target="_blank" rel="noopener noreferrer">
        {W.attribution}
        <OutIcon />
        <span className="os-sr">{W.opensOutside}</span>
      </a>
    </p>
  );
}

/** Price tolerance: four presets, a thumb that slides between them. Read-only draws the value alone. */
export function ToleranceControl({ value, onChange, editable }: { value: number; onChange: (bps: number) => void; editable: boolean }): ReactElement {
  const i = Math.max(0, TOLERANCES.findIndex((t) => t === value));
  if (!editable) {
    return (
      <span className="ck-tol-value os-t-figure" data-testid="s18-tolerance" data-value={value}>
        {bpsText(value)}
      </span>
    );
  }
  return (
    <div className="ck-seg" role="radiogroup" aria-label={W.priceTolerance} style={{ "--i": i } as React.CSSProperties} data-testid="s18-tolerance" data-value={value}>
      <span className="ck-seg__thumb" aria-hidden="true" />
      {TOLERANCES.map((t) => (
        <button key={t} type="button" role="radio" aria-checked={t === value} className="ck-seg__opt os-t-label" data-testid={`s18-tolerance-${t}`} onClick={() => onChange(t)}>
          {bpsText(t)}
        </button>
      ))}
    </div>
  );
}

/** A skeleton bone at the size of the text it stands for. */
export function Bone({ className }: { className?: string }): ReactElement {
  return <span className={className ? `ck-bone ${className}` : "ck-bone"} aria-hidden="true" />;
}

export function Note({ children, action, testId }: { children: ReactNode; action?: ReactNode; testId?: string }): ReactElement {
  return (
    <div className="ck-note" role="alert" data-testid={testId}>
      <Glyph name="bang" />
      <p className="os-t-body">{children}</p>
      {action}
    </div>
  );
}
