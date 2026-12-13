/**
 * S20 layout, and local bridges for kit pieces the screen needs that packages/ui-web does not have
 * yet: the ratio tape, the plain range, the key-value list, the plan card, venue cards, the scenario
 * strip, the bottom dock, skeleton text and the toast (change request to D-03). Token roles only,
 * through the kit's `roleVar`; no colour, size or font value is written here.
 *
 * Type-role bridge: the web theme writes `type.*.family` as "sans"/"mono" and `type.*.case` as
 * "upper", which CSS cannot read (change request to WEB-01's tokens.ts, which should map them as
 * packages/ui-tokens' own CSS generator does). The screen root maps them for its own subtree.
 */
import { roleVar as v } from "@opensquadron/ui-web";

const ROLES: [string, "sans" | "mono", boolean][] = [
  ["display", "sans", false], ["title", "sans", false], ["figure", "sans", false], ["heading", "sans", false],
  ["placard", "sans", true], ["body", "sans", false], ["label", "sans", false], ["caption", "sans", false],
  ["mono", "mono", false], ["mono-small", "mono", false], ["tag", "sans", true],
];
const typeBridge = ROLES.map(([r, f, upper]) => `--type-${r}-family:var(--font-${f});--type-${r}-case:${upper ? "uppercase" : "none"};`).join("");

const hair = "var(--stroke-hairline)";
const ease = v("motion.ease.out");
const fast = v("motion.fastMs");
const desk = "(min-width:900px)";

export const hedgeCss = String.raw`
.s20{${typeBridge}display:flex;flex-direction:column;gap:${v("space.6")};padding-bottom:${v("space.6")};color:${v("color.text.primary")}}
.s20 .os-t-placard, .s20 .os-t-tag {text-transform:none;letter-spacing:normal}
.s20 .os-tag{font-family:var(--font-sans);font-size:var(--type-tag-size);font-weight:var(--type-tag-weight);font-stretch:var(--type-tag-width);letter-spacing:var(--type-tag-tracking)}
.s20 :where(button,input){font-family:var(--font-sans)}
.s20-head{display:flex;flex-direction:column;gap:${v("space.2")}}
.s20-head h1,.s20-head p{margin:0}
.s20-cols{display:flex;flex-direction:column;gap:${v("space.6")};min-width:0}
.s20-col{display:flex;flex-direction:column;gap:${v("space.6")};min-width:0}
.s20-sec{display:flex;flex-direction:column;min-width:0}
@media ${desk}{
  .s20-cols{display:grid;grid-template-columns:minmax(0,58fr) minmax(0,42fr);gap:${v("space.6")};align-items:start}
  .s20-sticky{position:sticky;top:${v("space.5")}}
}

/* cards */
.s20-card{padding:${v("space.4")}}
.s20-plan{overflow:hidden}
.s20-plan__head{display:flex;align-items:center;gap:${v("space.3")};flex-wrap:wrap;min-height:${v("layout.touchTarget")};padding:${v("space.2")} ${v("space.4")};
  border-bottom:${hair} solid ${v("color.line.subtle")};background:var(--color-you-wash)}
.s20-plan__head .os-t-placard{color:${v("color.text.primary")}}
.s20-plan__head .s20-held{font-family:var(--font-sans);font-size:var(--type-heading-size);font-weight:var(--type-heading-weight);font-stretch:var(--type-heading-width);min-width:0;white-space:normal;overflow-wrap:anywhere}
.s20-funds{display:grid;gap:var(--spacing-3);padding:var(--spacing-3) var(--spacing-4);border-top:var(--stroke-hairline) solid var(--color-line-subtle);min-width:0;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
.s20-funds>div{display:grid;gap:var(--spacing-1);min-width:0}
.s20-funds p,.s20-funds ul{margin:0}
.s20-funds ul{display:flex;flex-wrap:wrap;gap:var(--spacing-1) var(--spacing-4);padding:0;list-style:none}
.s20-funds summary{cursor:pointer;min-height:var(--layout-touch-target);align-content:center}
.s20-funds .s20-funds__actions{display:flex;gap:var(--spacing-4);flex-wrap:wrap}
.s20-funds .s20-link{display:inline-flex;align-items:center;min-width:0;max-width:100%}
.s20-plan__end{margin-left:auto;display:flex;align-items:center;gap:${v("space.3")}}
.s20-plan__body{padding:${v("space.4")} ${v("space.4")} ${v("space.2")}}
.s20-between{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:${v("space.2")} ${v("space.3")};min-width:0}
.s20-between>*{white-space:nowrap}
.s20-ratio-line{display:flex;flex-wrap:wrap;align-items:baseline;gap:var(--spacing-2)}
.s20-ratio{font-family:var(--font-sans);font-size:var(--type-heading-size);color:${v("color.you.base")};font-weight:var(--font-weight-semibold)}
.s20-link{position:relative;margin:0;padding:0;border:0;background:none;color:${v("color.text.primary")};cursor:pointer;
  font-family:var(--font-sans);font-size:var(--type-label-size);font-weight:var(--type-label-weight);
  text-decoration:underline;text-decoration-thickness:${hair};text-underline-offset:var(--spacing-1)}
.s20-link{min-height:var(--layout-touch-target)}
.s20-link:disabled{color:${v("color.text.muted")};cursor:default;text-decoration-color:transparent}
.s20-input{box-sizing:border-box;width:calc(${v("space.7")} * 2.5);height:${v("layout.controlHeightSmall")};padding:0 ${v("space.2")};
  border:${hair} solid ${v("color.line.strong")};border-radius:${v("radius.sm")};background:${v("color.surface.raised")};color:${v("color.text.primary")};
  font-family:var(--font-mono);font-variant-numeric:${v("font.numeric")}}
.s20-input:focus-visible{outline:var(--stroke-focus) solid ${v("color.focus")};outline-offset:var(--stroke-focus-offset)}

/* the ratio tape */
.s20-tape{position:relative;height:${v("layout.touchTarget")};margin:${v("space.3")} 0 ${v("space.1")}}
.s20-tape__track{position:absolute;left:0;right:0;top:calc(50% - ${v("space.2")});height:${v("space.4")};box-sizing:border-box;border:${hair} solid ${v("color.line.strong")};
  border-radius:${v("radius.sm")};background:${v("color.surface.inset")};overflow:hidden}
.s20-tape__fill{position:absolute;left:0;top:0;bottom:0;background:var(--color-you-base)}
.s20-tape__ticks{position:absolute;left:0;right:0;top:calc(50% + ${v("space.2")});height:${v("space.2")};
  background:repeating-linear-gradient(90deg,${v("color.line.tick")} 0 ${hair},transparent ${hair} 10%)}
.s20-tape__ticks::after{content:"";position:absolute;right:0;top:0;bottom:0;border-right:${hair} solid ${v("color.line.tick")}}
.s20-tape__mk{position:absolute;top:calc(50% - ${v("space.4")});height:${v("space.6")};width:0;border-left:var(--stroke-focus) solid ${v("color.you.base")};
  transform:translateX(calc(-1 * var(--stroke-hairline)));pointer-events:none}
.s20-tape__mk::before{content:"";position:absolute;top:calc(-1 * ${v("space.1")});left:calc(-1 * ${v("space.2")} + var(--stroke-hairline) * -1);
  border:${v("space.2")} solid transparent;border-top-color:${v("color.you.base")};border-bottom-width:0}
.s20-tape__mk::after{content:"";position:absolute;bottom:calc(-1 * ${v("space.1")});left:calc(-1 * ${v("space.2")} + var(--stroke-hairline) * -1);
  box-sizing:border-box;width:calc(${v("space.3")} + var(--stroke-hairline));height:calc(${v("space.3")} + var(--stroke-hairline));transform:rotate(45deg);
  background:${v("color.surface.raised")};border:var(--stroke-focus) solid ${v("color.you.base")}}
.s20-tape:has(input:focus-visible) .s20-tape__mk::after{background:${v("color.you.base")}}
.s20-tape.is-settling .s20-tape__mk,.s20-tape.is-settling .s20-tape__fill{transition:left ${fast} ${ease},width ${fast} ${ease}}
.s20-tape input{position:absolute;inset:0;width:100%;height:100%;margin:0;opacity:0;cursor:ew-resize;touch-action:none}
.s20-scale{display:flex;justify-content:space-between;color:${v("color.text.muted")}}

/* the price-move range */
.s20-range{display:block;width:100%;height:${v("layout.touchTarget")};margin:0;accent-color:${v("color.you.base")};cursor:pointer}
.s20-out{display:flex;gap:${v("space.4")};flex-wrap:wrap;color:${v("color.text.secondary")}}
.s20-out b{color:${v("color.text.primary")};font-weight:var(--font-weight-semibold);white-space:nowrap}

/* venue table and cards */
.s20-vname{display:flex;flex-direction:column;align-items:flex-start;gap:${v("space.1")}}
.s20-vname b{font-weight:var(--font-weight-semibold);white-space:nowrap}
.s20-off{color:${v("color.text.muted")}}
.s20-off b{color:${v("color.text.secondary")}}
.s20-cost{color:${v("color.verdict.stop")}}
/* The reason wraps to the width the status word gives its column; it never widens the table. */
.s20-why{display:block;align-self:stretch;contain:inline-size;text-wrap:pretty;margin-top:${v("space.1")};white-space:normal;color:${v("color.text.muted")}}
.s20-status{display:flex;flex-direction:column;align-items:flex-start}
/* The venue table fits its column at 1280: the card's side padding moves into the outer cells (as the
   risk stress table does), inner cells keep a token gap, and a head wraps before the table scrolls. */
.s20-vtable{padding-inline:0}
.s20-vtable .os-table th,.s20-vtable .os-table td{padding-inline:${v("space.2")}}
.s20-vtable .os-table .os-end{padding-left:${v("space.1")}}
.s20-vtable .os-table th:first-child,.s20-vtable .os-table td:first-child{padding-left:${v("space.4")}}
.s20-vtable .os-table th:last-child,.s20-vtable .os-table td:last-child{padding-right:${v("space.4")}}
.s20-vtable .os-table th{white-space:normal}
.s20-vcards{padding:0 ${v("space.4")}}
.s20-vc{display:flex;flex-direction:column;gap:${v("space.2")};padding:${v("space.4")} 0;border-bottom:${hair} solid ${v("color.line.subtle")}}
.s20-vc:last-child{border-bottom:0}
.s20-vc.is-best{margin:0 calc(-1 * ${v("space.4")});padding:${v("space.4")};box-shadow:inset var(--stroke-indicator) 0 0 ${v("color.you.base")};
  background:linear-gradient(90deg,${v("color.you.wash")},transparent 85%)}
.s20-vc__name{display:flex;align-items:center;gap:${v("space.2")};flex-wrap:wrap}
.s20-facts{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:${v("space.2")}}
.s20-facts div{display:flex;flex-direction:column;gap:${v("space.1")};min-width:0}
.s20-facts span{color:${v("color.text.muted")}}

/* result */
.s20-res{display:flex;flex-direction:column;gap:${v("space.4")}}
.s20-res .os-display{font-size:var(--type-display-size-narrow);margin:${v("space.2")} 0 0}
@media ${desk}{.s20-res .os-display{font-size:var(--type-display-size)}}
.s20-kv{display:grid;grid-template-columns:minmax(0,43fr) minmax(0,57fr);gap:${v("space.2")} ${v("space.4")};margin:0;align-items:center}
.s20-kv dt{color:var(--color-text-secondary);white-space:normal;overflow-wrap:anywhere}
.s20-kv dd{margin:0;text-align:right;font-weight:var(--font-weight-medium);font-variant-numeric:${v("font.numeric")};white-space:normal;overflow-wrap:anywhere;min-width:0}
.s20-kv dd .s20-faint{color:${v("color.text.muted")};font-weight:var(--font-weight-regular)}
.s20-lev{display:inline-flex;align-items:center;justify-content:end;flex-wrap:wrap;gap:${v("space.2")}}
.s20-step{position:relative;box-sizing:border-box;display:inline-grid;place-items:center;width:${v("layout.touchTarget")};height:${v("layout.touchTarget")};
  margin:0;padding:0;border:${hair} solid ${v("color.line.strong")};border-radius:${v("radius.sm")};background:${v("color.surface.raised")};color:${v("color.text.primary")};
  font-family:var(--font-mono);font-size:var(--text-md);line-height:1;cursor:pointer;transition:transform ${fast} ${ease}}
.s20-step:active:not(:disabled){transform:scale(var(--motion-press-scale))}
.s20-step:disabled{opacity:.4;cursor:default}
.s20-step:focus-visible{outline:var(--stroke-focus) solid ${v("color.focus")};outline-offset:var(--stroke-focus-offset)}
.s20-note{margin:0;color:${v("color.text.muted")};text-wrap:balance}
.s20-block{text-wrap:balance;display:flex;align-items:center;justify-content:center;gap:${v("space.2")};min-height:${v("layout.controlHeight")};padding:0 ${v("space.4")};
  box-sizing:border-box;border-radius:${v("radius.sm")};background:${v("color.surface.sunken")};color:${v("color.text.secondary")};text-align:center}
.s20-err{display:flex;align-items:center;gap:${v("space.3")};flex-wrap:wrap;color:${v("color.verdict.stop")}}
.s20-err .os-glyph{width:${v("space.4")};height:${v("space.4")}}
.s20-err__text{display:flex;flex-direction:column;gap:${v("space.1")};flex:1;min-width:0;overflow-wrap:anywhere}
.s20-err__text .os-t-caption{color:${v("color.text.secondary")}}

/* scenarios */
.s20-scs{display:grid;grid-template-columns:repeat(11,minmax(max-content,1fr));overflow-x:auto;scrollbar-width:thin;
  border:${hair} solid ${v("color.line.subtle")};border-radius:${v("radius.md")};background:${v("color.surface.raised")}}
.s20-sc{display:flex;flex-direction:column;gap:${v("space.2")};padding:${v("space.3")} ${v("space.2")};border-right:${hair} solid ${v("color.line.subtle")};text-align:right}
.s20-sc:last-child{border-right:0}
.s20-sc .os-t-mono-small{color:${v("color.text.muted")}}
.s20-sc b{font-weight:var(--font-weight-semibold);white-space:nowrap;font-variant-numeric:${v("font.numeric")}}
.s20-sc .s20-un{color:${v("color.text.muted")};white-space:nowrap;text-decoration:underline dashed ${v("color.text.muted")};text-underline-offset:var(--spacing-1)}
.s20-sc.is-on{box-shadow:inset 0 0 0 var(--stroke-focus) ${v("color.you.base")};background:${v("color.you.wash")}}
.s20-up{color:${v("color.pnl.up")}}
.s20-down{color:${v("color.verdict.stop")}}

/* skeleton: the real text, unseen, on a well */
.s20-sk{color:transparent !important;background:${v("color.surface.inset")};border-radius:${v("radius.sm")};text-decoration:none !important;user-select:none}
.s20-sk *{visibility:hidden}

/* phone dock */
.s20-dock{position:sticky;bottom:var(--s20-dock-bottom,0);z-index:9;display:flex;align-items:center;gap:${v("space.3")};
  margin:0 calc(-1 * ${v("layout.gutter")});padding:${v("space.2")} ${v("layout.gutter")};
  background:${v("color.surface.overlay")};border-top:${hair} solid ${v("color.line.subtle")}}
.s20-dock__sum{flex:1;margin:0;padding:0;border:0;background:none;color:${v("color.text.primary")};text-align:left;cursor:pointer;
  min-height:${v("layout.touchTarget")};font-family:var(--font-sans);font-size:var(--type-label-size);font-weight:var(--type-label-weight);
  font-variant-numeric:${v("font.numeric")};white-space:nowrap}

.s20,.s20-sec,.s20-sign{min-width:0;overflow-wrap:anywhere}
.s20 .os-card,.s20-vcards{background-color:var(--color-surface-raised)}
.s20-sec{scroll-margin-block:var(--spacing-6)}
.s20-status{gap:var(--spacing-2)}
.s20-res .os-display{color:var(--color-you-base);overflow-wrap:anywhere;white-space:normal}
.s20-dock{margin-inline:0;flex-wrap:wrap;border-radius:var(--radius-md)}
.s20-dock__sum{white-space:normal}
.s20-sign dd{font-variant-numeric:tabular-nums}
.s20-sign p{margin:0}
.s20 [data-testid="perps-result"] summary{cursor:pointer;min-height:var(--layout-touch-target);display:flex;align-items:center;text-decoration:underline}
.s20 :is(button,summary,.s20-scs):focus-visible,.s20-tape:has(input:focus-visible){outline:var(--stroke-focus) solid var(--color-you-base);outline-offset:var(--stroke-focus-offset)}
.s20 .s20-facts{grid-template-columns:repeat(auto-fit,minmax(min(100%,8ch),1fr))}
.s20 .os-btn{min-height:var(--layout-touch-target)}
.s20-input{width:min(100%,16ch);height:var(--layout-control-height)}
.s20-sign .s20-kv,.s20 .s20-kv{align-items:baseline}
@media (max-width:359px){
  .s20-kv{grid-template-columns:minmax(0,1fr);gap:var(--spacing-1)}
  .s20-kv dd{text-align:start;margin-bottom:var(--spacing-2)}
  .s20-lev{justify-content:start}
}
@media (forced-colors:active){
  .s20-tape__fill{background:Highlight;forced-color-adjust:none}
  .s20-tape__mk::after{background:ButtonFace;border-color:ButtonText}
  .s20-sc.is-on,.s20-vc.is-best{outline:solid var(--stroke-focus) Highlight;outline-offset:calc(-1 * var(--stroke-focus))}
}
.s20-sign{display:flex;flex-direction:column;gap:${v("space.3")}}
.s20-sign ul{margin:0;padding:0;list-style:none;display:flex;flex-direction:column;gap:${v("space.1")};color:${v("color.text.secondary")}}
.s20-sign li{overflow-wrap:anywhere}
.s20-checked{display:flex;align-items:center;gap:${v("space.2")};color:${v("color.verdict.pass")}}

@media (prefers-reduced-motion:reduce){
  .s20-tape.is-settling .s20-tape__mk,.s20-tape.is-settling .s20-tape__fill{transition:none}
  .s20-step:active:not(:disabled){transform:none}
}
@keyframes s20-fade{from{opacity:0}to{opacity:1}}
`;
