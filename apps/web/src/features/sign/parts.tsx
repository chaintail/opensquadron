/**
 * S11 layout styles and wrappers on Onyx's token roles and kit parts.
 * Every colour, size, radius and motion value comes from @opensquadron/ui-tokens / @opensquadron/ui-web.
 */
import type { ReactNode } from "react";
import { Skeleton as KitSkeleton, StatusBlock } from "@opensquadron/ui-web";

export { StatusBlock };

const signCss = String.raw`
.sg-page{display:flex;flex-direction:column;gap:var(--spacing-5);padding:var(--spacing-4) var(--layout-gutter) var(--spacing-7);max-width:var(--layout-detail-max);margin:0 auto;box-sizing:border-box}
.sg-page>.os-strip{border-radius:var(--radius-md);box-shadow:var(--elevation-card);overflow:hidden}
.sg-page>.os-strip .os-strip__title{display:block;overflow:visible}
.sg-page>.os-strip:has(.sg-term){grid-template-columns:40px minmax(0,1fr) minmax(0,1fr)}
.sg-page>.os-strip .os-strip__amt{min-width:0;white-space:normal;overflow-wrap:anywhere}
.sg-term{display:block}
.sg-term>.os-t-caption{color:var(--color-text-secondary)}
@media(max-width:640px){
  .sg-page>.os-strip:has(.sg-term) :is(.os-strip__title,.os-strip__amt){grid-column:2/span 2;text-align:left}
}
.sg-dock{display:flex;flex-direction:column;gap:var(--spacing-3)}
.sg-dock__row{display:flex;gap:var(--spacing-3)}
.sg-dock__row>*{flex:1}
.sg-dock__row>.os-btn--secondary{flex:0 0 auto}
.sg-dock__meta{display:flex;align-items:center;gap:var(--spacing-2);flex-wrap:wrap}
.sg-stack{display:flex;flex-direction:column;gap:var(--spacing-4)}
.sg-expand{display:none}
.sg-review__details{min-width:0}
@media(max-width:719px) and (orientation:portrait){
  .os-sheet__panel:has(.sg-review){
    --sg-space:min(92dvh,max(26rem,52dvh));
    max-height:var(--sg-space);
    overflow:hidden
  }
  .os-sheet__panel:has(.sg-review[data-expanded=true]){--sg-space:92dvh}
  .os-sheet__panel:has(.sg-review)>.os-sheet__lead{flex:none;overflow-wrap:anywhere}
  .os-sheet__panel:has(.sg-review)>.os-sheet__body{
    display:flex;flex-direction:column;min-height:0;padding-block:0 var(--spacing-2)
  }
  .sg-fade:has(>.sg-review){display:flex;flex-direction:column;min-height:0}
  .sg-review{min-height:0;gap:0}
  .sg-review__details{
    overflow:auto;overscroll-behavior:contain;scroll-padding-block:var(--spacing-2);
    padding:var(--spacing-2) var(--spacing-1) var(--spacing-3);
    margin-inline:calc(-1 * var(--spacing-1));
    gap:var(--spacing-3)
  }
  .sg-review__details>*{flex:none}
  .sg-review__details:focus-visible,.sg-expand:focus-visible{outline:var(--stroke-focus) solid var(--color-focus);outline-offset:calc(-1 * var(--stroke-focus))}
  .sg-expand{
    display:flex;align-items:center;justify-content:space-between;gap:var(--spacing-2);
    min-height:var(--layout-control-height-small);padding:var(--spacing-1) 0;flex:none;cursor:pointer;
    border:0;border-bottom:var(--stroke-hairline) solid var(--color-line-subtle);background:transparent;
    color:var(--color-text-primary);text-align:start
  }
  .sg-expand>span+span{color:var(--color-text-secondary);text-align:end}
  .sg-expand>.sg-expand__warning{color:var(--color-text-primary);background:var(--color-verdict-review-wash);border-radius:var(--radius-segment);padding:var(--spacing-1) var(--spacing-2)}
  .sg-review>.sg-foot{flex:none;padding-top:var(--spacing-2);border-top:var(--stroke-hairline) solid var(--color-line-subtle)}
}
.sg-kvl{margin:0;overflow:hidden}
.sg-kvl :is(dt,dd){min-width:0;overflow-wrap:anywhere}
.sg-kvl dt{flex-shrink:0;max-width:46%}
.sg-tags{display:flex;flex-wrap:wrap;gap:var(--spacing-2)}
.sg-foot{display:flex;flex-direction:column}
.sg-foot .os-keyline{justify-content:center}
.sg-holdwrap{display:flex;flex-direction:column}
.sg-fade .os-sig .os-link{min-inline-size:var(--layout-touch-target);justify-content:center}
.sg-sigkey{margin:0;text-align:center;color:var(--color-text-secondary)}
.sg-glyph{width:var(--layout-icon-small);height:var(--layout-icon-small);flex:none}
.sg-fade{animation:sg-in var(--motion-normal) var(--motion-ease-out) both}
@media (prefers-reduced-motion:reduce){.sg-fade{animation-duration:var(--motion-fast)}}
@keyframes sg-in{from{opacity:0}to{opacity:1}}
.sg-error{display:flex;flex-direction:column;gap:var(--spacing-3);align-items:stretch}
.sg-note{margin:0;color:var(--color-text-secondary)}
.sg-acts{display:flex;flex-direction:column;gap:var(--spacing-2);min-width:0}
.sg-mints{color:var(--color-text-secondary);min-width:0;overflow-wrap:anywhere}
.sg-mints summary{display:list-item;cursor:pointer;min-height:var(--layout-control-height);align-content:center}
.sg-mints>span{display:block;overflow-wrap:anywhere;padding-block:var(--spacing-1)}
.sg-acts__head{margin:0;color:var(--color-text-secondary)}
.sg-acts__list{list-style:none;margin:0;padding:0;overflow:hidden}
.sg-act{display:flex;flex-direction:column;gap:var(--spacing-2);padding:var(--spacing-3) var(--spacing-4);min-width:0}
.sg-acts__list>.sg-act+.sg-act{box-shadow:inset 0 var(--stroke-hairline) 0 var(--color-line-subtle)}
.sg-act:is([data-kind=transfer],[data-kind=grant]) .os-key--full{display:flex;width:100%;min-width:0;justify-content:space-between}
.sg-act:is([data-kind=transfer],[data-kind=grant]) .os-copy{width:44px;height:44px;margin:0}
.sg-act:is([data-kind=transfer],[data-kind=grant]) .os-copy::after{inset:0}
.sg-act__title{color:var(--color-text-primary);overflow-wrap:anywhere}
.sg-act__lines{margin:0;padding:0;list-style:none;display:flex;flex-direction:column;gap:var(--spacing-1);color:var(--color-text-secondary);overflow-wrap:anywhere}
.sg-raw{display:grid;grid-template-columns:auto minmax(0,1fr);gap:var(--spacing-2) var(--spacing-3);margin:0;padding:var(--spacing-3);border-radius:var(--radius-inner);background:var(--color-surface-inset);min-width:0}
.sg-raw dt{color:var(--color-text-muted)}
.sg-raw dd{margin:0;min-width:0;overflow-wrap:anywhere}
.sg-raw ol{margin:0;padding:0;list-style:none;display:flex;flex-direction:column;gap:var(--spacing-1)}
.sg-raw li{display:flex;align-items:center;flex-wrap:wrap;gap:var(--spacing-1) var(--spacing-2);min-width:0}
.sg-raw li>span:first-child{color:var(--color-text-muted)}
.sg-raw__data{margin:0;max-height:calc(var(--layout-control-height) * 4);overflow:auto;overflow-wrap:anywhere;word-break:break-all;user-select:all}
.sg-warns{display:flex;flex-direction:column;gap:var(--spacing-2)}
.sg-warn{display:flex;gap:var(--spacing-3);align-items:flex-start;padding:var(--spacing-3) var(--spacing-4);border-radius:var(--radius-segment);background:var(--color-surface-field);box-shadow:var(--elevation-card);min-width:0}
.sg-warn--danger{background:var(--color-verdict-stop-wash);box-shadow:inset 0 0 0 var(--stroke-hairline) var(--color-verdict-stop)}
.sg-warn--danger .sg-glyph{color:var(--color-verdict-stop)}
.sg-warn--warn{background:var(--color-verdict-review-wash);box-shadow:inset 0 0 0 var(--stroke-hairline) var(--color-verdict-review)}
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

/** Exact proposal terms and the effect of this vote. */
export function KvRows({ rows, testId }: { rows: [string, ReactNode][]; testId?: string }) {
  return (
    <dl className="os-card os-kvl sg-kvl" data-testid={testId}>
      {rows.map(([k, v]) => (
        <div key={k}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  );
}

export function Skeleton({ kind, label }: { kind: "line" | "block" | "strip"; label?: string }) {
  if (label) {
    return (
      <span className={`os-sk os-sk--${kind}`}>
        {label}
      </span>
    );
  }
  return <KitSkeleton kind={kind} />;
}
