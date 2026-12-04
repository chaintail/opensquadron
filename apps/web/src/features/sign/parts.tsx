/**
 * Pieces of S11 the kit does not have yet, bridged here until D-03 adds them: key rows, the status
 * block, the result head, the signature row, settlement steps, the sending dots and the key line.
 * Every value is a token role; nothing here names a colour, a size or a font.
 */
import type { ReactNode } from "react";
import { Glyph, shortKey } from "@opensquadron/ui-web";
import type { GlyphName } from "@opensquadron/ui-web";

const signCss = String.raw`
.sg-page{display:flex;flex-direction:column;gap:var(--spacing-5);padding:var(--spacing-4) var(--layout-gutter) var(--spacing-7);max-width:var(--layout-detail-max);margin:0 auto;box-sizing:border-box}
.sg-dock{display:flex;flex-direction:column;gap:var(--spacing-3)}
.sg-dock__row{display:flex;gap:var(--spacing-3)}
.sg-dock__row>*{flex:1}
.sg-dock__row>.os-btn--secondary{flex:0 0 auto}
.sg-dock__meta{display:flex;align-items:center;gap:var(--spacing-2);flex-wrap:wrap}
.sg-kv{display:grid;grid-template-columns:1fr auto;gap:var(--spacing-2) var(--spacing-4);margin:0}
.sg-kv dt{color:var(--color-text-secondary)}
.sg-kv dd{margin:0;text-align:end;font-weight:var(--font-weight-medium);white-space:nowrap;font-variant-numeric:var(--font-numeric)}
.sg-stack{display:flex;flex-direction:column;gap:var(--spacing-4)}
.sg-tags{display:flex;flex-wrap:wrap;gap:var(--spacing-2)}
.sg-status{display:flex;align-items:center;justify-content:center;gap:var(--spacing-3);min-height:var(--layout-control-height);padding:0 var(--spacing-4);box-sizing:border-box;border-radius:var(--radius-sm);background:var(--color-surface-sunken);color:var(--color-text-primary);text-align:center}
.sg-status--stop .sg-glyph{color:var(--color-verdict-stop)}
.sg-status--wrap{padding:var(--spacing-3) var(--spacing-4)}
.sg-glyph{width:var(--layout-icon-small);height:var(--layout-icon-small);flex:none}
.sg-lglyph path{fill:none;stroke:currentColor;stroke-width:var(--stroke-icon);stroke-linecap:round;stroke-linejoin:round}
.sg-key{display:flex;align-items:center;justify-content:center;gap:var(--spacing-1);color:var(--color-text-muted);white-space:nowrap}
.sg-key .sg-glyph{width:var(--spacing-3);height:var(--spacing-3)}
.sg-res{display:flex;align-items:center;gap:var(--spacing-3)}
.sg-res__icon{display:grid;place-items:center;width:var(--layout-icon-button);height:var(--layout-icon-button);border-radius:var(--radius-pill);flex:none;background:var(--color-verdict-pass);color:var(--color-text-inverse)}
.sg-res__icon .os-glyph{width:var(--layout-icon-small);height:var(--layout-icon-small)}
.sg-res--stop .sg-res__icon{background:var(--color-verdict-stop)}
.sg-res__text{display:flex;flex-direction:column;gap:var(--spacing-1);min-width:0}
.sg-res__word{margin:0}
.sg-sig{display:flex;align-items:center;gap:var(--spacing-2);padding:var(--spacing-1) var(--spacing-1) var(--spacing-1) var(--spacing-3);border:var(--stroke-hairline) solid var(--color-line-subtle);border-radius:var(--radius-sm);background:var(--color-surface-base);min-height:var(--layout-touch-target-ios);box-sizing:border-box}
.sg-sig__text{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis}
.sg-link{display:inline-flex;align-items:center;justify-content:center;min-height:var(--layout-touch-target-ios);padding:0 var(--spacing-2);border:0;background:none;color:var(--color-text-primary);font:inherit;font-weight:var(--font-weight-semibold);text-decoration:none;cursor:pointer;border-radius:var(--radius-sm)}
.sg-link:active{transform:scale(var(--motion-press-scale))}
.sg-link:focus-visible{outline:var(--stroke-focus) solid var(--color-focus);outline-offset:0}
.sg-steps{display:flex;flex-direction:column;border-top:var(--stroke-hairline) solid var(--color-line-subtle)}
.sg-step{display:grid;grid-template-columns:var(--layout-icon) 1fr auto;column-gap:var(--spacing-3);row-gap:var(--spacing-1);align-items:center;padding:var(--spacing-3) 0 var(--spacing-3);border-bottom:var(--stroke-hairline) dashed var(--color-line-subtle)}
.sg-step__mark{display:grid;place-items:center;width:var(--layout-icon);height:var(--layout-icon);border-radius:var(--radius-pill);box-sizing:border-box;border:var(--stroke-emphasis) solid var(--color-text-muted);color:var(--color-text-inverse)}
.sg-step__mark .os-glyph{width:var(--spacing-3);height:var(--spacing-3)}
.sg-step--done .sg-step__mark{background:var(--color-verdict-pass);border-color:var(--color-verdict-pass)}
.sg-step--stop .sg-step__mark{background:var(--color-verdict-stop);border-color:var(--color-verdict-stop)}
.sg-step--now .sg-step__mark{border-color:var(--color-you-base);border-width:var(--stroke-focus)}
.sg-step--todo .sg-step__word{color:var(--color-text-muted)}
.sg-step__word{white-space:nowrap}
.sg-step__end{color:var(--color-text-muted);white-space:nowrap;font-variant-numeric:var(--font-numeric)}
.sg-step__detail{grid-column:2/-1;color:var(--color-text-muted);overflow-wrap:anywhere}
.sg-dots{display:inline-flex;gap:var(--spacing-1)}
.sg-dots i{width:var(--spacing-2);height:var(--spacing-2);border-radius:var(--radius-pill);background:var(--color-you-base);opacity:.25}
@media (prefers-reduced-motion:no-preference){
  .sg-dots i{animation:sg-dot calc(var(--motion-normal) * 4) linear infinite;animation-delay:calc(var(--sg-epoch, 0ms) + var(--sg-k) * var(--motion-normal))}
}
@keyframes sg-dot{0%,60%,100%{opacity:.25}30%{opacity:1}}
.sg-fade{animation:sg-in var(--motion-normal) var(--motion-ease-out) both}
@media (prefers-reduced-motion:reduce){.sg-fade{animation-duration:var(--motion-fast)}}
@keyframes sg-in{from{opacity:0}to{opacity:1}}
.sg-holdwrap{display:flex;flex-direction:column;gap:var(--spacing-3)}
.sg-holdwrap--execute .os-hold:not(.is-done){background:var(--color-verdict-pass)}
.sg-holdwrap--execute .os-hold__fill{background:var(--color-text-primary)}
.sg-holdwrap--cancel .os-hold:not(.is-done){background:var(--color-surface-raised);color:var(--color-verdict-stop);border-color:var(--color-verdict-stop)}
.sg-holdwrap--cancel .os-hold__fill{background:var(--color-verdict-stop-wash)}
.sg-skel{display:block;border-radius:var(--radius-sm);background:var(--color-surface-sunken);color:transparent;user-select:none}
.sg-skel--line{height:var(--type-heading-size);margin:var(--spacing-1) 0}
.sg-skel--block{height:var(--layout-control-height)}
.sg-skel--strip{height:calc(var(--layout-control-height) * 2)}
.sg-error{display:flex;flex-direction:column;gap:var(--spacing-3);align-items:stretch}
.sg-note{margin:0;color:var(--color-text-secondary)}
.sg-acts{display:flex;flex-direction:column;gap:var(--spacing-2);padding-top:var(--spacing-3);border-top:var(--stroke-hairline) solid var(--color-line-subtle)}
.sg-acts__head{margin:0;color:var(--color-text-secondary)}
.sg-acts__list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:var(--spacing-3)}
.sg-act{display:flex;flex-direction:column;gap:var(--spacing-1);min-width:0}
.sg-acts__list .sg-act+.sg-act{padding-top:var(--spacing-3);border-top:var(--stroke-hairline) dashed var(--color-line-subtle)}
.sg-act__title{overflow-wrap:anywhere}
.sg-act__lines{margin:0;padding:0;list-style:none;display:flex;flex-direction:column;gap:var(--spacing-1);color:var(--color-text-secondary);overflow-wrap:anywhere}
.sg-raw{display:grid;grid-template-columns:auto minmax(0,1fr);gap:var(--spacing-2) var(--spacing-3);margin:0;padding:var(--spacing-3);border-radius:var(--radius-sm);background:var(--color-surface-sunken);min-width:0}
.sg-raw dt{color:var(--color-text-muted)}
.sg-raw dd{margin:0;min-width:0;overflow-wrap:anywhere}
.sg-raw ol{margin:0;padding:0;list-style:none;display:flex;flex-direction:column;gap:var(--spacing-1)}
.sg-raw li{display:flex;align-items:center;flex-wrap:wrap;gap:var(--spacing-1) var(--spacing-2);min-width:0}
.sg-raw li>span:first-child{color:var(--color-text-muted)}
.sg-raw__data{margin:0;max-height:calc(var(--layout-control-height) * 4);overflow:auto;overflow-wrap:anywhere;word-break:break-all;user-select:all}
.sg-warns{display:flex;flex-direction:column;gap:var(--spacing-2)}
.sg-warn{display:flex;gap:var(--spacing-3);align-items:flex-start;padding:var(--spacing-3);border-radius:var(--radius-sm);background:var(--color-surface-sunken);min-width:0}
.sg-warn--danger{background:var(--color-verdict-stop-wash)}
.sg-warn--danger .sg-glyph{color:var(--color-verdict-stop)}
.sg-warn--warn .sg-glyph{color:var(--color-verdict-review)}
.sg-warn__text{display:flex;flex-direction:column;gap:var(--spacing-1);min-width:0}
.sg-warn__ev{display:grid;grid-template-columns:auto 1fr;gap:var(--spacing-1) var(--spacing-3);margin:0;color:var(--color-text-secondary)}
.sg-warn__ev dd{margin:0;overflow-wrap:anywhere}
`;

export function SignStyles() {
  return (
    <style href="opensquadron-sign" precedence="default">
      {signCss}
    </style>
  );
}

/** Glyphs the kit set does not draw yet: the signing device, a key and a fingerprint. */
const LOCAL: Record<"phone" | "key" | "finger", string> = {
  phone: "M8 2.5h8a1.5 1.5 0 0 1 1.5 1.5v16a1.5 1.5 0 0 1-1.5 1.5H8A1.5 1.5 0 0 1 6.5 20V4A1.5 1.5 0 0 1 8 2.5ZM11 18.5h2",
  key: "M14.5 9.5a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM13.4 12.4 20 19M17.5 16.5l2-2M15.5 14.5l1.5-1.5",
  finger: "M7 9.5a5 5 0 0 1 10 0v2.5M9.5 20a9 9 0 0 0 .5-3.5V10a2 2 0 0 1 4 0v5M13.5 20.5a14 14 0 0 0 .5-3M17 15a13 13 0 0 1-.6 4.2M5.2 15.5c.2-1 .3-2 .3-3V9.5",
};

export function LocalGlyph({ name }: { name: keyof typeof LOCAL }) {
  return (
    <svg className="sg-glyph sg-lglyph" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d={LOCAL[name]} />
    </svg>
  );
}

export function KvRows({ rows, testId }: { rows: [string, ReactNode][]; testId?: string }) {
  return (
    <dl className="sg-kv os-t-body" data-testid={testId}>
      {rows.map(([k, v]) => (
        <div key={k} style={{ display: "contents" }}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  );
}

/** The block that stands where the hold was: wallet, sending, a countdown, or why nothing can be signed. */
export function StatusBlock({ glyph, local, tone, wrap, children, testId }: { glyph?: GlyphName; local?: keyof typeof LOCAL; tone?: "stop"; wrap?: boolean; children: ReactNode; testId?: string }) {
  const cls = ["sg-status", "os-t-label", tone === "stop" && "sg-status--stop", wrap && "sg-status--wrap"].filter(Boolean).join(" ");
  return (
    <div className={cls} role="status" data-testid={testId}>
      {glyph ? <Glyph name={glyph} className="sg-glyph" /> : null}
      {local ? <LocalGlyph name={local} /> : null}
      <span>{children}</span>
    </div>
  );
}

/** Three dots on one shared clock, so every set on screen pulses in phase. */
export function SendingDots() {
  const epoch = `${-(Date.now() % 1000)}ms`;
  return (
    <span className="sg-dots" aria-hidden="true" style={{ ["--sg-epoch" as string]: epoch }}>
      {[0, 1, 2].map((k) => (
        <i key={k} style={{ ["--sg-k" as string]: k }} />
      ))}
    </span>
  );
}

export function ResultHead({ tone, word, children, testId }: { tone: "pass" | "stop"; word: string; children?: ReactNode; testId?: string }) {
  return (
    <div className={tone === "stop" ? "sg-res sg-res--stop sg-fade" : "sg-res sg-fade"} data-testid={testId}>
      <span className="sg-res__icon">
        <Glyph name={tone === "stop" ? "x" : "check"} />
      </span>
      <div className="sg-res__text">
        <p className="sg-res__word os-t-figure">{word}</p>
        {children}
      </div>
    </div>
  );
}

export function SigRow({ signature, explorer, testId }: { signature: string; explorer: string; testId?: string }) {
  const copy = () => void navigator.clipboard?.writeText(signature).catch(() => undefined);
  return (
    <div className="sg-sig" data-testid={testId}>
      <span className="sg-sig__text os-mono" title={signature}>
        {shortKey(signature)}
      </span>
      <button type="button" className="sg-link os-t-label" onClick={copy} data-testid="s11-copy" aria-label="Copy signature">
        Copy
      </button>
      <a className="sg-link os-t-label" href={explorer} target="_blank" rel="noreferrer" data-testid="s11-explorer">
        Explorer
      </a>
    </div>
  );
}

export type StepState = "done" | "now" | "todo" | "stop";

export function Step({ state, word, end, detail, testId }: { state: StepState; word: string; end?: ReactNode; detail?: ReactNode; testId?: string }) {
  return (
    <div className={`sg-step sg-step--${state}`} data-testid={testId} data-state={state}>
      <span className="sg-step__mark" aria-hidden="true">
        {state === "done" ? <Glyph name="check" /> : state === "stop" ? <Glyph name="x" /> : null}
      </span>
      <span className="sg-step__word os-t-label">{word}</span>
      <span className="sg-step__end os-t-mono-small">{end}</span>
      {detail ? <span className="sg-step__detail os-t-mono-small">{detail}</span> : null}
    </div>
  );
}

export function Steps({ children, testId }: { children: ReactNode; testId?: string }) {
  return (
    <div className="sg-steps" data-testid={testId}>
      {children}
    </div>
  );
}

/** "Signs with Solflare, key 5Fq2…Wd8K": who signs, in the mono small role. */
export function KeyLine({ wallet, keyText, coarse }: { wallet: string; keyText: string; coarse: boolean }) {
  return (
    <div className="sg-key os-t-mono-small" data-testid="s11-key">
      <LocalGlyph name={coarse ? "phone" : "key"} />
      <span>
        Signs with {wallet}, key {shortKey(keyText)}
      </span>
    </div>
  );
}

export function Skeleton({ kind, label }: { kind: "line" | "block" | "strip"; label?: string }) {
  return (
    <span className={`sg-skel sg-skel--${kind}`} aria-hidden={label ? undefined : true}>
      {label ?? ""}
    </span>
  );
}
