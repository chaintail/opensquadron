/**
 * Layout for S09 and S10, on token roles only. Widths, gaps, radii and colours are CSS variables
 * written from @opensquadron/ui-tokens; the breakpoints are read from the same token file here.
 * Type comes from the kit's role classes (`os-t-*`), parts from the kit (`os-*`).
 */
import { createElement as h } from "react";
import type { ReactElement } from "react";
import { tokens } from "@opensquadron/ui-tokens";

const L = tokens.layout;
/** Rail layout with one content column (the reference entry's rule). */
export const DESK = `(min-width:${L.desktopMin}px)`;
/** Wide enough for the list and the detail side by side. */
export const WIDE = `(min-width:${L.wideMin}px)`;
const NARROW = `(max-width:${L.wideMin - 1}px)`;
const SMALL = `(max-width:${L.narrowMax}px)`;

const line = "var(--stroke-hairline) solid var(--color-line-subtle)";
const ease = "var(--motion-ease-out)";
const hatch = "repeating-linear-gradient(135deg, var(--color-machine-hatch) 0 1px, transparent 1px 5px)";

export const proposalsCss = String.raw`
.pp{display:flex;flex-direction:column;min-width:0;padding-bottom:var(--spacing-5)}
.pp-head{display:flex;align-items:center;justify-content:space-between;gap:var(--spacing-2)}
.pp-head>div{display:grid;gap:var(--spacing-1)}
.pp-head .pp-head-actions{display:flex;align-items:center;gap:var(--spacing-2)}
.pp-search-toggle{flex:none;cursor:pointer;min-height:44px;padding:0 var(--spacing-3);color:var(--color-you-text);background:var(--color-you-wash);border:0;border-radius:var(--radius-pill)}
.pp-search:not([hidden]){display:grid;gap:var(--spacing-1);margin-top:var(--spacing-3);color:var(--color-text-secondary)}
.pp-search input{box-sizing:border-box;width:100%;max-width:36rem;min-height:48px;padding:var(--spacing-2) var(--spacing-3);background:var(--color-surface-field);color:var(--color-text-primary);border:var(--stroke-hairline) solid var(--color-line-emphasis);border-radius:var(--radius-segment)}
.pp-jump{display:flex;align-items:center;flex-wrap:wrap;gap:var(--spacing-1) var(--spacing-3);padding-top:var(--spacing-1)}
.pp-jump a{box-sizing:border-box;display:flex;align-items:center;min-height:44px;max-width:100%;overflow-wrap:anywhere;color:var(--color-you-text);background:var(--color-you-wash);padding:var(--spacing-2) var(--spacing-3);border-radius:var(--radius-segment);text-decoration:none}
.pp-jump a:hover{text-decoration:underline}
.pp-search input:focus-visible,.pp-jump a:focus-visible,.pp-search-toggle:focus-visible,.pp-filters select:focus-visible{outline:var(--stroke-focus) solid var(--color-focus);outline-offset:2px}
.pp-head h1{margin:0;color:var(--color-text-primary)}
.pp-sub{margin:0;color:var(--color-text-secondary)}
.pp-tabrow{display:flex;align-items:center;flex-wrap:wrap;gap:var(--spacing-3);margin-top:var(--spacing-3)}
.pp-tabrow .os-tabs{flex:1 1 auto;min-width:0}
.pp-seg{position:relative;display:inline-flex;gap:2px;padding:var(--spacing-1);border-radius:var(--radius-segment);background:var(--color-surface-inset);box-sizing:border-box}
.pp-seg button{position:relative;display:inline-flex;align-items:center;justify-content:center;gap:var(--spacing-2);min-height:44px;padding:0 var(--spacing-3);margin:0;border:0;border-radius:var(--radius-segment-thumb);
  background:none;color:var(--color-text-secondary);cursor:pointer;-webkit-tap-highlight-color:transparent;touch-action:manipulation;white-space:nowrap;
  transition:transform var(--motion-press) ${ease},background-color var(--motion-fast) ${ease},color var(--motion-fast) ${ease}}
.pp-seg button:active{transform:scale(var(--motion-press-scale-chip))}
.pp-seg button[aria-selected="true"],.pp-seg button[aria-pressed="true"]{background:var(--color-surface-field);color:var(--color-text-primary);box-shadow:0 0 0 var(--stroke-hairline) var(--color-line-emphasis)}
.pp-seg button:focus-visible{outline:var(--stroke-focus) solid var(--color-focus);outline-offset:0}
.pp-filters{display:flex;min-width:0;max-width:100%;gap:var(--spacing-2);margin-left:auto}
.pp-filters select{min-width:0;min-height:44px;appearance:auto;background:var(--color-surface-field);color:var(--color-text-primary);box-shadow:inset 0 0 0 var(--stroke-hairline) var(--color-line-emphasis);padding:0 var(--spacing-2)}
@media(max-width:560px){
  .pp-filters{width:100%;display:grid;grid-template-columns:repeat(3,minmax(0,1fr))}
  .pp-filters select{width:100%;padding:0 var(--spacing-1);text-overflow:ellipsis}
}
@media(max-width:360px){.pp-filters{gap:var(--spacing-1)}}
.pp-board{margin-top:var(--spacing-3);min-width:0}
.pp-groups{display:flex;flex-direction:column;gap:var(--spacing-4);min-width:0}
.pp-group{display:flex;flex-direction:column;min-width:0}
.pp-day{margin:0 0 var(--spacing-2);color:var(--color-text-secondary)}
.pp-note{display:flex;align-items:center;flex-wrap:wrap;gap:var(--spacing-2) var(--spacing-3);margin-bottom:var(--spacing-3);padding:var(--spacing-3) var(--spacing-4);border-radius:var(--radius-segment);
  background:var(--color-verdict-review-wash);box-shadow:inset 0 0 0 var(--stroke-hairline) var(--color-verdict-review);color:var(--color-text-primary)}
.pp-note .os-glyph{color:var(--color-verdict-review)}
.pp-note p{margin:0;flex:1 1 0;min-width:0}
/* Group each proposal's summary, decision and simulation checks in one link. */
.pp .os-strips{gap:var(--spacing-3);background:transparent;box-shadow:none;overflow:visible}
.pp .os-strip{grid-template-columns:auto minmax(0,1fr);gap:var(--spacing-1) var(--spacing-3);
  padding:var(--layout-card-padding);border-radius:var(--radius-md);box-shadow:var(--elevation-card)}
.pp .os-strip.is-selected{box-shadow:inset 0 0 0 var(--stroke-focus) var(--color-you-base)}
.pp .os-strip__ik{grid-row:1/3;border-radius:var(--radius-pill);color:var(--color-you-text);background:var(--color-you-wash)}
.pp .os-strip--flagged .os-strip__ik{color:var(--color-verdict-review);background:var(--color-verdict-review-wash)}
.pp .os-strip__me{grid-area:1/2;flex-wrap:wrap;gap:var(--spacing-1) var(--spacing-2);white-space:normal;overflow:visible}
.pp .os-strip__me>*{max-width:100%;overflow-wrap:anywhere}
.pp .os-strip__age{margin-left:auto}
.pp .os-strip__title{grid-area:2/2;display:block;overflow:visible}
.pp .os-strip__amt{grid-column:2;text-align:left;white-space:normal;overflow-wrap:anywhere}
.pp .os-strip__title+span:empty{display:none}
.pp .os-strip__tg{grid-column:1/-1;gap:var(--spacing-2);margin-top:var(--spacing-2);padding-top:var(--spacing-3);border-top:${line}}
.pp .os-strip__end{width:100%;flex-wrap:wrap;gap:var(--spacing-2)}
.pp .os-strip__end .os-form{flex-wrap:wrap;max-width:100%}
.pp .os-strip__end .os-pips{flex-wrap:wrap;min-width:0}
.pp-open{display:inline-flex;align-items:center;gap:var(--spacing-1);margin-left:auto;color:var(--color-you-text)}
.pp-open .os-glyph{width:var(--layout-icon-small);height:var(--layout-icon-small)}
.pp-skel .os-strip{pointer-events:none}
.pp-skel .os-strip__idx,.pp-skel .os-strip__me>*,.pp-skel .os-t-placard,.pp-skel .os-strip__title,.pp-skel .os-strip__amt,.pp-skel .os-strip__age,.pp-skel .pp-bone{color:transparent;border-radius:var(--radius-tag);background:var(--color-surface-inset)}
.pp-skel .os-strip__title{-webkit-line-clamp:1}
.pp-detail{min-width:0}

/* ---------- S10 ---------- */
.pd{display:flex;flex-direction:column;min-width:0}
/* phones: the back bar takes the shell's top padding, so the title sits in the top sixth */
.pd-price{margin:0;color:var(--color-text-secondary);overflow-wrap:anywhere}
.pd-price[data-level="stop"]{color:var(--color-verdict-stop)}
.pd-price[data-level="review"]{color:var(--color-verdict-review)}
.pd-back{display:flex;align-items:center;gap:var(--spacing-2);min-height:var(--layout-touch-target-ios);margin:calc(-1 * var(--spacing-4)) 0 0 calc(-1 * var(--spacing-2))}
.pd-back+header .pd-idx{display:none}
.pd-back .pd-back__idx{color:var(--color-text-primary)}
.pd-back .pd-sp{flex:1}
.pd-meta{display:flex;align-items:center;flex-wrap:wrap;gap:var(--spacing-1) var(--spacing-3);min-height:var(--layout-tag-height)}
.pd-meta .os-t-placard{color:var(--color-text-secondary)}
.pd-meta time{color:var(--color-text-muted)}
.pd-subject{display:flex;align-items:flex-start;justify-content:space-between;gap:var(--spacing-2);min-width:0}
.pd-subject h1{min-width:0}
.pd-subject button{flex-shrink:0;min-width:44px;min-height:44px;color:var(--color-text-secondary)}
.pd-share{display:flex;align-items:stretch;flex-direction:column;gap:var(--spacing-4);min-width:0;text-align:center}
.pd-share h2,.pd-share p{margin:0;overflow-wrap:anywhere}
.pd-share p{color:var(--color-text-secondary)}
.pd-share__intro,.pd-share__target{display:grid;gap:var(--spacing-2);min-width:0}
.pd-share__target code{display:block;user-select:all;-webkit-user-select:all;overflow-wrap:anywhere;text-align:left;white-space:normal;
  color:var(--color-text-primary);background:var(--color-surface-base);padding:var(--spacing-3);border-radius:var(--radius-sm)}
.pd-share .ob-qr{display:block;width:min(224px,100%);height:auto;aspect-ratio:1;background:#fff;color:#101412;
  margin-inline:auto;border-radius:var(--radius-sm);forced-color-adjust:none}
.pd-share__actions{display:flex;gap:var(--spacing-2);flex-wrap:wrap}
.pd-share__actions button{flex:1 1 120px;min-height:48px}
.pd-share [role=status]:empty{position:absolute;inline-size:1px;block-size:1px;overflow:hidden;clip-path:inset(50%)}
.pd h1,.pd-amount,.pd-by{overflow-wrap:anywhere;white-space:normal}
.pd h1{margin:var(--spacing-2) 0 0;color:var(--color-text-primary);text-wrap:balance}
.pd-amount{margin:var(--spacing-2) 0 0;color:var(--color-text-secondary)}
.pd-who{display:flex;align-items:center;flex-wrap:wrap;gap:var(--spacing-2) var(--spacing-3);margin-top:var(--spacing-3)}
.pd-by{display:inline-flex;align-items:center;gap:var(--spacing-2);color:var(--color-text-secondary)}
.pd-by b{color:var(--color-text-primary)}
.pd-by .os-key--full{padding-inline-end:var(--spacing-4);box-sizing:border-box}
.pd-avatar{display:inline-grid;place-items:center;flex:none;width:var(--layout-avatar);height:var(--layout-avatar);border-radius:var(--radius-pill);box-sizing:border-box;
  background:var(--color-surface-sunken);border:var(--stroke-hairline) solid var(--color-line-emphasis);color:var(--color-text-secondary)}
.pd-avatar--agent{background-color:var(--color-surface-field);background-image:${hatch};border-color:var(--color-line-emphasis);color:var(--color-text-primary)}
.pd-avatar--you{background:var(--color-you-wash);border-color:var(--color-you-base);color:var(--color-you-base)}
.pd-avatar .os-glyph{width:var(--layout-icon-small);height:var(--layout-icon-small)}
.pd-tagrow{display:flex;align-items:center;flex-wrap:wrap;gap:var(--spacing-2);margin-top:var(--spacing-2)}
.pd-verdict{display:flex;align-items:flex-start;gap:var(--spacing-3);margin-top:var(--spacing-4);padding:var(--spacing-3) var(--spacing-4);border-radius:var(--radius-md)}
.pd-verdict>.os-glyph{width:var(--layout-icon);height:var(--layout-icon);margin-top:var(--spacing-1)}
.pd-verdict p{margin:0}
.pd-verdict b{display:block}
.pd-verdict span{display:block;color:var(--color-text-secondary)}
.pd-verdict--pass{background:var(--color-verdict-pass-wash);color:var(--color-verdict-pass)}
.pd-verdict--review{background:var(--color-verdict-review-wash);color:var(--color-verdict-review)}
.pd-verdict--stop{background:var(--color-verdict-stop-wash);color:var(--color-verdict-stop)}
.pd-sec{margin-top:var(--spacing-5)}
.pd-sec .os-sec{margin-bottom:var(--spacing-3)}
.pd-rows{padding:0 var(--spacing-4)}
.pd-row{padding:var(--spacing-3) 0;border-bottom:${line}}
.pd-row:last-child{border-bottom:0}
.pd-flag{display:grid;grid-template-columns:auto 1fr auto;gap:var(--spacing-1) var(--spacing-3);align-items:start}
.pd-flag>.os-glyph{width:var(--layout-icon-small);height:var(--layout-icon-small);margin-top:var(--spacing-1)}
.pd-flag--danger>.os-glyph{color:var(--color-verdict-stop)}
.pd-flag--warn>.os-glyph{color:var(--color-verdict-review)}
.pd-flag--info>.os-glyph{color:var(--color-text-muted)}
.pd-flag dl{grid-column:2/-1;display:grid;grid-template-columns:auto 1fr;gap:0 var(--spacing-3);margin:0;color:var(--color-text-secondary)}
.pd-flag dd{margin:0;min-width:0;overflow-wrap:anywhere}
.pd-chg{display:grid;grid-template-columns:minmax(0,1fr) fit-content(64%);column-gap:var(--spacing-3);align-items:end}
.pd-chg__l{display:flex;flex-direction:column;min-width:0}
.pd-chg__a{color:var(--color-text-muted)}
.pd-chg__d{text-align:right;overflow-wrap:anywhere;color:var(--color-text-primary)}
.pd-chg__d.is-up{color:var(--color-verdict-pass)}
.pd-chg__ba{grid-column:1/-1;display:flex;align-items:center;flex-wrap:wrap;gap:var(--spacing-1) var(--spacing-2);margin-top:var(--spacing-2);color:var(--color-text-muted)}
.pd-chg__ba>*{overflow-wrap:anywhere;min-width:0}
.pd-chg__ba b{font-weight:inherit;color:var(--color-text-primary)}
.pd-chg__ba .os-glyph{width:var(--layout-icon-small);height:var(--layout-icon-small)}
.pd-chg .os-gauge{grid-column:1/-1;margin-top:var(--spacing-2)}
.pd-ix{margin-bottom:var(--spacing-2);overflow:hidden;border-radius:var(--radius-sm)}
.pd-ix__top{display:flex;align-items:flex-start;gap:var(--spacing-3);padding:var(--spacing-3)}
.pd-ix__n{display:inline-grid;place-items:center;flex:none;min-width:var(--layout-tag-height);height:var(--layout-tag-height);border-radius:var(--radius-sm);background:var(--color-text-primary);color:var(--color-text-inverse)}
.pd-ix__top>span:last-child{min-width:0;flex:1}
.pd-ix__top b{display:block;color:var(--color-text-primary)}
.pd-ix--unknown .pd-ix__top b,.pd-ix--unknown .pd-ix__lines{color:var(--color-verdict-review)}
.pd-ix--unknown .pd-ix__n{background:var(--color-verdict-review)}
.pd-ix__lines{margin:0;padding:var(--spacing-3);border-top:${line};list-style:none;display:flex;flex-direction:column;gap:var(--spacing-1);color:var(--color-text-primary)}
.pd-ix__lines li{overflow-wrap:anywhere}
.pd-raw{display:grid;grid-template-columns:auto minmax(0,1fr);gap:var(--spacing-2) var(--spacing-3);margin:0;padding:var(--spacing-3);border-top:${line}}
.pd-raw dt{color:var(--color-text-muted)}
.pd-raw dd{margin:0;min-width:0}
.pd-raw ol{margin:0;padding:0;list-style:none;display:flex;flex-direction:column;gap:var(--spacing-1)}
.pd-raw li{display:flex;align-items:center;flex-wrap:wrap;gap:var(--spacing-1) var(--spacing-2)}
.pd-raw li>span:first-child{color:var(--color-text-muted)}
.pd-well{margin:0;padding:var(--spacing-3);border-radius:var(--radius-inner);background:var(--color-surface-inset);color:var(--color-text-secondary);word-break:break-all;overflow-wrap:anywhere;max-width:64ch}
.pd-signer{display:grid;grid-template-columns:var(--layout-avatar) minmax(0,1fr) auto;gap:var(--spacing-3);align-items:center}
.pd-signer>.os-glyph{justify-self:center;width:var(--layout-icon-small);height:var(--layout-icon-small)}
.pd-signer b{display:block;color:var(--color-text-primary)}
.pd-signer small{display:block;color:var(--color-text-muted)}
.pd-signer .pd-st{white-space:nowrap;text-align:right;color:var(--color-text-muted)}
.pd-st--approved,.pd-dart--approved{color:var(--color-verdict-pass)}
.pd-dart--approved{color:var(--color-text-primary)}
.pd-st--rejected,.pd-dart--rejected{color:var(--color-verdict-stop)}
.pd-st--you,.pd-dart--you{color:var(--color-you-base)}
.pd-dart--notYet{color:var(--color-line-strong)}
.pd-note,.pd-timing,.pd-refresh,.pd .pp-note{margin-top:var(--spacing-3)}
.pd-memo{margin:0 0 var(--spacing-3);overflow-wrap:anywhere;color:var(--color-text-secondary)}
.pd-note,.pd-timing p,.pd-unavailable{color:var(--color-text-secondary)}
.pd-timing{padding:0 var(--spacing-4);overflow-wrap:anywhere}
.pd-timing>div{padding:var(--spacing-3) 0}
.pd-timing>div+div{border-top:${line}}
.pd-timing h2,.pd-timing h3{margin:0;color:var(--color-text-primary)}
.pd-timing p{margin:var(--spacing-1) 0 0}
.pd-unavailable{margin:0;padding:0 var(--spacing-3) var(--spacing-3)}
.pd-ix__lines,.pd-raw dd{overflow-wrap:anywhere}
.pd .pd-refresh{min-height:44px}
.pd-dock [data-testid="s10-cancel"]{white-space:nowrap}
.pd-pad{padding:var(--spacing-4)}
.pd-ep{display:flex;justify-content:space-between;flex-wrap:wrap;gap:var(--spacing-1) var(--spacing-3);color:var(--color-text-primary)}
.pd-ep+.pd-pad{padding:var(--spacing-4)}
.pd-ep{margin-top:var(--spacing-2)}
.pd-ep span:last-child{color:var(--color-text-muted)}
.pd-match{display:flex;align-items:center;gap:var(--spacing-2);margin-top:var(--spacing-3)}
.pd-match .os-glyph{width:var(--layout-icon-small);height:var(--layout-icon-small)}
.pd-match--ok{color:var(--color-verdict-pass)}
.pd-match--bad{color:var(--color-verdict-stop)}
.pd-links{display:flex;flex-wrap:wrap;gap:0 var(--spacing-4);margin-top:var(--spacing-2)}
.pd-links a{display:inline-flex;align-items:center;min-height:var(--layout-touch-target);color:var(--color-you-text);text-decoration:none}
.pd-links a:focus-visible{outline:var(--stroke-focus) solid var(--color-focus);outline-offset:var(--stroke-focus-offset)}
.pd-skel .pp-bone{display:block;color:transparent;border-radius:var(--radius-sm);background:var(--color-surface-inset)}
.pd-skel .pd-skel__title{height:calc(2 * var(--type-title-size) * var(--type-title-line-height));margin-top:var(--spacing-3)}
.pd-skel .pd-skel__line{height:var(--type-body-size);margin-top:var(--spacing-3);width:60%}
.pd-skel .pd-skel__card{height:calc(3 * var(--layout-touch-target));margin-top:var(--spacing-3)}

/* dock */
.pd-dock{position:sticky;bottom:var(--pd-dock-lift,0);z-index:5;margin:var(--spacing-5) calc(-1 * var(--layout-gutter)) 0;padding:var(--spacing-3) var(--layout-gutter) calc(var(--spacing-3) + env(safe-area-inset-bottom));
  background:var(--color-surface-base);box-shadow:0 calc(-1 * var(--stroke-hairline)) 0 var(--color-line-subtle)}
.pd-dock .os-row{align-items:center}
.pd-dock .os-row>.os-block{min-height:var(--layout-control-height)}
.pd-dock .os-row>.os-btn{flex:none}
.pd-dock .os-row>.os-btn--wide,.pd-dock .os-row>.os-btn--primary,.pd-dock .os-row>.os-btn--danger,.pd-dock .os-row>.os-btn--pass,.pd-dock .os-row>.os-block{flex:1}
.pd-dock .os-row>.pd-fit{flex:none}
.pd-dock .os-ack{margin-bottom:var(--spacing-2)}
.pd-dock .os-block{color:var(--color-text-secondary)}
.pd-dock .os-block--plain .os-glyph{color:var(--color-text-secondary)}
.pd-dock .pd-unknown{min-height:var(--layout-control-height);background:var(--color-verdict-stop-wash);box-shadow:inset 0 0 0 var(--stroke-hairline) var(--color-verdict-stop);color:var(--color-text-primary)}
.pd-dock .pd-unknown .os-glyph{color:var(--color-verdict-stop)}
.pd-dock__actions{margin-top:var(--spacing-2)}
.pd-dock__tag{display:flex;justify-content:center;margin-bottom:var(--spacing-2)}
.pd-key{display:flex;justify-content:center;margin-top:var(--spacing-2)}
.pd-key .os-keyline{margin-top:0;justify-content:center}
.pd-reason{margin:var(--spacing-2) 0 0;color:var(--color-text-secondary);text-align:center;overflow-wrap:anywhere}
.pd-settle{display:flex;align-items:center;justify-content:center;flex-wrap:wrap;gap:var(--spacing-2)}

@media ${DESK}{
  .pd h1{font-size:var(--type-detail-title-size-desktop)}
  .pd-sec{margin-top:var(--spacing-6)}
  .pd-dock{bottom:var(--spacing-4);margin:var(--spacing-6) 0 0;padding:var(--spacing-3);border-radius:var(--radius-md);background:var(--color-surface-raised);box-shadow:var(--elevation-lift)}
}
@media ${NARROW}{
  .pp-board--detail .pp-list-col{display:none}
  .pp-board--list .pp-detail{display:none}
}
@media ${WIDE}{
  .pp-board{display:grid;grid-template-columns:minmax(${"var(--layout-queue-min)"},${"var(--layout-queue-max)"}) minmax(0,var(--layout-reading-max));gap:var(--layout-column-gap-wide);align-items:start}
  .pp-list-col{position:sticky;top:var(--spacing-4);max-height:calc(100dvh - 2 * var(--spacing-4));overflow:auto;scrollbar-width:thin;padding:var(--spacing-1);margin:calc(-1 * var(--spacing-1))}
  .pd-price{margin:0;color:var(--color-text-secondary);overflow-wrap:anywhere}
.pd-price[data-level="stop"]{color:var(--color-verdict-stop)}
.pd-price[data-level="review"]{color:var(--color-verdict-review)}
.pd-back{display:none}
}
@media ${SMALL}{
  .pp-tabrow .os-tabs{gap:var(--spacing-3)}
  .pp-seg button{padding:0 var(--spacing-2)}
  .pd-dock .os-row{gap:var(--spacing-2)}
  .pd-dock .os-btn{padding-inline:var(--spacing-3)}
}
`;

/** Puts the screen's stylesheet in the document once; React hoists and dedupes it by href. */
export function ProposalsStyles(): ReactElement {
  return h("style", { href: "opensquadron-proposals", precedence: "default" }, proposalsCss);
}
