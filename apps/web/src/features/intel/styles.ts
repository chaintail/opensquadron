/**
 * Layout for the intelligence panel and S18, on token roles only. Colours, sizes, radii, strokes and
 * motion are CSS variables written from @opensquadron/ui-tokens; type comes from the kit's role
 * classes (`os-t-*`), parts from the kit (`os-*`). The breakpoint is read from the same token file.
 */
import { createElement as h } from "react";
import type { ReactElement } from "react";
import { tokens } from "@opensquadron/ui-tokens";

const DESK = `(min-width:${tokens.layout.desktopMin}px)`;
const line = "var(--stroke-hairline) solid var(--color-line-subtle)";
const ease = "var(--motion-ease-out)";
const rowMin = "calc(var(--layout-touch-target) + var(--spacing-2))";

export const intelCss = String.raw`
/* ---------- shared ---------- */
.ck-verdict{position:relative;display:inline-flex;flex:none;--ck-wash:var(--color-verdict-pass-wash)}
.ck-verdict[data-verdict="review"]{--ck-wash:var(--color-verdict-review-wash)}
.ck-verdict[data-verdict="stop"]{--ck-wash:var(--color-verdict-stop-wash)}
.ck-verdict[data-tint]::after{content:"";position:absolute;inset:calc(-1 * var(--spacing-1));border-radius:var(--radius-md);background:var(--ck-wash);pointer-events:none;
  animation:ck-tint var(--motion-highlight) ${ease} both}
@keyframes ck-tint{from{opacity:1}to{opacity:0}}
.ck-row{display:grid;grid-template-columns:var(--layout-icon-small) minmax(0,1fr) fit-content(50%);column-gap:var(--spacing-3);row-gap:var(--spacing-1);align-items:center;
  min-height:${rowMin};padding:var(--spacing-3) var(--spacing-4);border-top:${line};box-sizing:border-box}
.ck-row:first-child{border-top:0}
.ck-row[data-verdict="stop"]{background:var(--color-verdict-stop-wash)}
.ck-row__glyph{display:inline-grid;place-items:center;color:var(--color-verdict-pass)}
.ck-row[data-verdict="review"] .ck-row__glyph,.ck-block[data-verdict="review"] .ck-row__glyph{color:var(--color-verdict-review)}
.ck-row[data-verdict="stop"] .ck-row__glyph,.ck-block[data-verdict="stop"] .ck-row__glyph{color:var(--color-verdict-stop)}
.ck-row__title{margin:0;color:var(--color-text-primary);overflow-wrap:anywhere;}
.ck-row__fig{text-align:right;color:var(--color-text-primary);overflow-wrap:anywhere}
.ck-row[data-verdict="review"] .ck-row__fig,.ck-block[data-verdict="review"] .ck-row__fig{color:var(--color-verdict-review)}
.ck-row[data-verdict="stop"] .ck-row__fig,.ck-block[data-verdict="stop"] .ck-row__fig{color:var(--color-verdict-stop)}
.ck-row__sub{grid-column:2 / -1;display:flex;flex-wrap:wrap;align-items:center;gap:var(--spacing-1) var(--spacing-2);color:var(--color-text-secondary)}
.ck-list{list-style:none;margin:0;padding:0}
.ck-attr{margin:0;padding:0 var(--spacing-4);color:var(--color-text-secondary)}
.ck-attr a{display:inline-flex;align-items:center;gap:var(--spacing-1);min-height:var(--layout-touch-target);color:var(--color-text-secondary);text-decoration:underline;text-underline-offset:var(--spacing-1)}
.ck-attr a:focus-visible,.ck-all:focus-visible{outline:var(--stroke-focus) solid var(--color-focus);outline-offset:var(--stroke-focus-offset)}
.ck-icon{stroke-width:var(--stroke-icon)}
.ck-bone{display:block;border-radius:var(--radius-sm);background:var(--color-surface-inset)}
.ck-note{display:flex;align-items:center;flex-wrap:wrap;gap:var(--spacing-2) var(--spacing-3);padding:var(--spacing-3);border-radius:var(--radius-sm);background:var(--color-verdict-review-wash);color:var(--color-text-primary)}
.ck-note .os-glyph{color:var(--color-verdict-review)}
.ck-note p{margin:0;flex:1 1 0;min-width:0}

/* ---------- panel in S10 ---------- */
/* html already sets scroll-padding-top: var(--layout-top-bar); keep only breathing room here. */
.ik{margin-top:var(--spacing-5);scroll-margin-top:var(--spacing-4)}
.ik-card{padding:0;overflow:hidden}
.ik-verdict{display:flex;flex-wrap:wrap;align-items:center;gap:var(--spacing-2) var(--spacing-3);padding:var(--spacing-4)}
.ck-sec .price-comparison{margin-top:var(--spacing-3)}
.ik-card .price-warning{margin:0 var(--spacing-3) var(--spacing-2)}
.ik-verdict__fig{overflow-wrap:anywhere;margin:0;min-width:0;color:var(--color-text-primary)}
.ik-verdict[data-verdict="review"] .ik-verdict__fig{color:var(--color-verdict-review)}
.ik-verdict[data-verdict="stop"] .ik-verdict__fig{color:var(--color-verdict-stop)}
.ik-verdict__tol{flex-basis:100%;margin:0;color:var(--color-text-secondary)}
.ik-foot{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:0 var(--spacing-3);border-top:${line};padding:0 var(--spacing-4)}
.ik-foot .ck-attr{padding:0}
.ck-all{display:inline-flex;align-items:center;gap:var(--spacing-1);min-height:var(--layout-touch-target);margin-left:auto;color:var(--color-text-primary);text-decoration:underline;text-underline-offset:var(--spacing-1)}
.ik-skel{padding:var(--spacing-4)}
.ik-skel .ck-row{padding-left:0;padding-right:0}
.ik-skel .ck-bone--head{height:calc(var(--type-figure-size) * 1.2);width:60%}
.ik .ck-note{margin:var(--spacing-3) var(--spacing-4)}
.ik-card .ck-note{border-radius:var(--radius-sm)}

/* ---------- S18 ---------- */
.ck{display:flex;flex-direction:column;min-width:0;padding-bottom:var(--spacing-5)}
.ck-head{display:grid;grid-template-columns:auto auto minmax(0,1fr) auto;grid-template-areas:"back idx . meta" "title title title title" "run run run run";align-items:center;column-gap:var(--spacing-2);
  margin:calc(-1 * var(--spacing-4)) 0 0 calc(-1 * var(--spacing-2))}
.ck-head>.os-iconbtn{grid-area:back}
.ck-head__idx{grid-area:idx;color:var(--color-text-primary)}
.ck-head h1{grid-area:title;margin:0 0 0 var(--spacing-2);color:var(--color-text-primary)}
.ck-meta{grid-area:meta;display:flex;align-items:center;gap:var(--spacing-3);margin-right:var(--spacing-2)}
.ck-ran{color:var(--color-text-secondary)}
.ck-head__run{grid-area:run;display:none}
.ck-tol{margin-top:var(--spacing-3)}
.ck-tol__body{padding:var(--spacing-3) var(--spacing-4)}
.ck-tol__foot{display:flex;align-items:baseline;justify-content:space-between;flex-wrap:wrap;gap:0 var(--spacing-3);margin-top:var(--spacing-2)}
.ck-tol__foot h2{margin:0;color:var(--color-text-primary)}
.ck-tol__hint{margin:0;color:var(--color-text-secondary)}
.ck-seg{position:relative;display:grid;grid-template-columns:repeat(4,minmax(0,1fr));padding:var(--spacing-1);border-radius:var(--radius-segment);background:var(--color-surface-inset);box-sizing:border-box}
.ck-seg__thumb{position:absolute;top:var(--spacing-1);bottom:var(--spacing-1);left:var(--spacing-1);width:calc((100% - 2 * var(--spacing-1)) / 4);border-radius:var(--radius-segment-thumb);
  background:var(--color-surface-field);box-shadow:0 0 0 var(--stroke-hairline) var(--color-line-emphasis);transform:translateX(calc(var(--i, 1) * 100%));
  transition:transform var(--motion-normal) ${ease}}
.ck-seg__opt{position:relative;display:inline-flex;align-items:center;justify-content:center;min-width:var(--layout-touch-target-ios);min-height:var(--layout-touch-target-ios);margin:0;padding:0 var(--spacing-2);
  border:0;background:none;color:var(--color-text-secondary);cursor:pointer;-webkit-tap-highlight-color:transparent;touch-action:manipulation;white-space:nowrap;
  transition:transform var(--motion-press) ${ease},color var(--motion-fast) ${ease}}
.ck-seg__opt:active{transform:scale(var(--motion-press-scale-chip))}
.ck-seg__opt[aria-checked="true"]{color:var(--color-text-primary)}
.ck-seg__opt:focus-visible{outline:var(--stroke-focus) solid var(--color-focus);outline-offset:var(--stroke-focus-offset);border-radius:var(--radius-segment-thumb)}
.ck-tol-value{color:var(--color-text-primary)}

.ck-sec{margin-top:var(--spacing-5)}
.ck-sec>.os-card{overflow:hidden}
.ck-block{border-top:${line}}
.ck-block:first-child{border-top:0}
.ck-block__head{display:grid;grid-template-columns:var(--layout-icon-small) minmax(0,1fr) auto var(--layout-icon-small);column-gap:var(--spacing-3);row-gap:var(--spacing-1);align-items:center;width:100%;min-height:${rowMin};
  margin:0;padding:var(--spacing-3) var(--spacing-4);border:0;background:none;color:inherit;text-align:left;cursor:pointer;box-sizing:border-box;-webkit-tap-highlight-color:transparent;touch-action:manipulation}
.ck-block__head:focus-visible{outline:var(--stroke-focus) solid var(--color-focus);outline-offset:calc(-1 * var(--stroke-focus))}
.ck-block__head .ck-row__glyph{grid-row:1}
.ck-block__sub{grid-column:2 / 3;display:flex;flex-wrap:wrap;align-items:center;gap:var(--spacing-1) var(--spacing-2);color:var(--color-text-secondary)}
.ck-block__chev{grid-row:1;grid-column:4;color:var(--color-text-muted);transition:transform var(--motion-normal) ${ease}}
.ck-block[data-open="true"] .ck-block__chev{transform:rotate(90deg)}
.ck-block[data-verdict="stop"]>.ck-block__head{background:var(--color-verdict-stop-wash)}
.ck-block__body{display:grid;grid-template-rows:0fr;transition:grid-template-rows var(--motion-normal) ${ease}}
.ck-block[data-open="true"] .ck-block__body{grid-template-rows:1fr}
.ck-block__clip{min-height:0;overflow:hidden}
.ck-block__in{padding:0 var(--spacing-4) var(--spacing-3);opacity:0;transition:opacity var(--motion-fast) ${ease}}
.ck-block[data-open="true"] .ck-block__in{opacity:1;transition-delay:calc(var(--motion-fast) / 3)}
.ck-rule{margin:var(--spacing-2) 0 0;color:var(--color-text-secondary)}

.ck-inputs{display:grid;grid-template-columns:minmax(0,1fr) fit-content(60%)}
.ck-in{display:grid;grid-column:1 / -1;grid-template-columns:subgrid;column-gap:var(--spacing-3);padding:var(--spacing-2) 0;border-top:${line};align-items:baseline}
.ck-in:first-of-type{border-top:0}
.ck-in__l{color:var(--color-text-secondary);min-width:0;overflow-wrap:anywhere}
.ck-in__v{text-align:right;color:var(--color-text-primary);overflow-wrap:anywhere}
.ck-in__r{grid-column:1 / -1;display:flex;gap:var(--spacing-2);color:var(--color-text-secondary)}
.ck-in__a--old{color:var(--color-verdict-review)}
.ck-in__r--none{display:none}
.ck-in__s,.ck-in__a{white-space:nowrap}
.ck-in--head{display:none}

.ck-dock{position:sticky;bottom:var(--ck-dock-lift,0);z-index:5;margin:var(--spacing-5) calc(-1 * var(--layout-gutter)) 0;padding:var(--spacing-3) var(--layout-gutter) calc(var(--spacing-3) + env(safe-area-inset-bottom));
  background:var(--color-surface-glass);-webkit-backdrop-filter:blur(var(--spacing-4));backdrop-filter:blur(var(--spacing-4));border-top:${line}}
.ck-dock .os-btn{width:100%}
.ck .os-btn[aria-busy="true"]{opacity:.7}

.ck-skel .ck-bone--title{height:calc(var(--type-title-size) * var(--type-title-line-height));width:70%}
.ck-skel .ck-bone--line{height:calc(var(--type-body-size) * var(--type-body-line-height));width:50%}
.ck-skel .ck-bone--block{height:calc(${rowMin} * 3)}

@media (prefers-reduced-motion:reduce){
  .ck-seg__thumb,.ck-block__body,.ck-block__in,.ck-block__chev{transition:none}
  .ck-verdict[data-tint]::after{animation:none}
}

@media ${DESK}{
  .ck{max-width:var(--layout-detail-max)}
  .ck-head{grid-template-columns:auto minmax(0,1fr) auto auto;grid-template-areas:"back title meta run";column-gap:var(--spacing-3);margin:0}
  .ck-head__idx{display:none}
  .ck-head h1{font-size:var(--type-title-size-desktop);margin:0}
  .ck-head__run{display:inline-flex}
  .ik-verdict__tol{flex-basis:auto}
  .ck-dock{display:none}
  .ck-row{min-height:var(--layout-touch-target)}
  .ck-block__head{min-height:var(--layout-touch-target)}
  .ck-inputs{grid-template-columns:minmax(0,1fr) fit-content(40%) auto auto;column-gap:var(--spacing-4)}
  .ck-in{column-gap:var(--spacing-4)}
  .ck-in__r,.ck-in__r--none{display:contents}
  .ck-in--head{display:grid;color:var(--color-text-muted)}
  .ck-in__s,.ck-in__a,.ck-in--head span:nth-child(2){text-align:right}
}
`;

/** Puts the stylesheet in the document once; React hoists and dedupes it by href. */
export function IntelStyles(): ReactElement {
  return h("style", { href: "opensquadron-intel", precedence: "default" }, intelCss);
}
