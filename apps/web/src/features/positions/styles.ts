/**
 * S19 layout on token roles. Parts come from the kit (`os-*` classes); this sheet only places them
 * and bridges three parts the kit does not have yet (metric row, position card, skeleton), listed as
 * change requests in this folder's README. No colour, size or font value here: every value is a role.
 *
 * The one literal is the 900 px breakpoint, `layout.desktopMin`: media queries cannot read a custom
 * property, and the kit uses the same edge.
 */
import { DESKTOP, roleVar as v } from "@opensquadron/ui-web";
import { tokens } from "@opensquadron/ui-tokens";
// The token stylesheet: its `@font-face` rules load the faces in `font.face` (OS Sans, OS Mono and
// Archivo for the word mark). Its variables carry the same values as the app theme.
import "@opensquadron/ui-tokens/tokens.css";

/** `layout.healthWidth` (proposed): the 120 px health column of the desktop table. */
const HEALTH_W = `calc(${v("space.7")} * 2.5)`;

/**
 * The app theme writes each type role's family and case as bare token names ("sans", "mono", "upper"),
 * which no browser reads. Written here as CSS from the same token entries, scoped to this screen until
 * the theme is fixed (README.md, change requests).
 */
const CASES: Record<string, string> = { upper: "uppercase", lower: "lowercase", title: "capitalize", none: "none" };
const kebab = (s: string) => s.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();
const ROLE_FIXES = Object.entries(tokens.type as Record<string, { family?: string; case?: string }>)
  .map(([role, t]) => [t.family ? `--type-${kebab(role)}-family:var(--font-${t.family})` : "", t.case ? `--type-${kebab(role)}-case:${CASES[t.case] ?? t.case}` : ""].filter(Boolean).join(";"))
  .filter(Boolean)
  .join(";");

export const positionsCss = String.raw`
.s19{${ROLE_FIXES};font-family:var(--font-sans)}
.s19{display:flex;flex-direction:column;gap:${v("space.4")};padding-bottom:${v("space.6")};max-width:${v("layout.contentMax")};min-width:0}
.s19-head{display:flex;flex-direction:column;gap:${v("space.1")}}
.s19-head h1,.s19-head p{margin:0}
.s19-head p{display:none;text-wrap:pretty}
.s19-venue+.s19-venue{margin-top:${v("space.5")}}
.s19-venue{display:flex;flex-direction:column;gap:${v("space.3")};min-width:0}
.s19-vh{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:${v("space.2")}}
.s19-vh__title{display:flex;flex-wrap:wrap;align-items:center;gap:${v("space.2")}}
.s19-vh h2{margin:0}

/* metric row: flat four-up on desktop, 2 x 2 on phones (Onyx .vstats) */
.s19-metrics{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:${v("space.3")} ${v("space.4")};margin:0}
.s19-metric{display:flex;flex-direction:column;gap:${v("space.1")};min-width:0;padding:${v("space.1")} 0}
.s19-metric dt{color:${v("color.text.secondary")}}
.s19-metric dd{margin:0;overflow-wrap:anywhere}
.s19-metric .os-t-figure{font-variant-numeric:tabular-nums;letter-spacing:-.025em}
.s19-coverage{display:grid;gap:${v("space.2")};min-width:0}
.s19-explain{color:${v("color.text.secondary")};display:grid;gap:${v("space.1")};text-wrap:pretty}
.s19-explain p,.s19-sheet p{margin:0}
.s19-review{display:inline-flex;justify-content:center;align-items:center;min-height:var(--layout-touch-target);color:${v("color.you.text")};font-weight:var(--font-weight-semibold)}
.s19-metric .s19-cap{color:${v("color.text.muted")};text-wrap:balance}
.s19-dash{color:${v("color.text.muted")}}

/* desktop table: owner and explorer folded under market, mark under entry (ONYX-DELTA (e)) */
.s19-table{display:none;min-width:0;max-width:100%;overflow:hidden}
.s19-table .os-table th,.s19-table .os-table td{padding-inline:calc(${v("space.3")} / 2)}
.s19-table .os-table th:first-child,.s19-table .os-table td:first-child{padding-left:${v("space.3")};width:100%}
.s19-table .os-table th:last-child,.s19-table .os-table td:last-child{padding-right:${v("space.3")}}
.s19-table .os-table td{vertical-align:middle}
.s19-table .os-table td small{text-align:inherit;white-space:normal;text-wrap:balance}
.s19-table .os-table td small>*{white-space:nowrap}
.s19-mkt{display:flex;flex-direction:column;align-items:flex-start;gap:${v("space.1")};min-width:0}
.s19-mkt__top{display:flex;flex-wrap:wrap;align-items:center;gap:${v("space.1")}}
.s19-mkt b{font-weight:var(--font-weight-bold)}
.s19-mkt__owner{display:inline-flex;align-items:center;gap:${v("space.2")};font-family:var(--type-caption-family);font-size:var(--type-caption-size);font-weight:var(--font-weight-regular);line-height:var(--type-caption-line-height);color:${v("color.text.secondary")};white-space:nowrap}
.s19-extlink{position:relative;display:inline-flex;align-items:center;gap:${v("space.1")};color:${v("color.you.text")};font-weight:var(--font-weight-semibold);text-decoration:none;white-space:nowrap}
.s19-extlink::after{content:"";position:absolute;inset:calc(-1 * ${v("space.3")}) calc(-1 * ${v("space.1")})}
.s19-extlink .os-glyph{width:${v("layout.iconSmall")};height:${v("layout.iconSmall")}}
.s19-extlink:focus-visible{outline:${v("stroke.focus")} solid ${v("color.focus")};outline-offset:${v("stroke.focusOffset")};border-radius:${v("radius.tag")}}
.s19-health{display:inline-block;width:${HEALTH_W}}
.s19-health .os-gauge{width:${HEALTH_W}}
.s19-acts{display:flex;justify-content:flex-end;align-items:center;gap:${v("space.1")}}
.s19-table .s19-acts .os-btn--small{padding-inline:${v("space.3")}}
.s19-up{color:${v("color.pnl.up")}}
.s19-down{color:${v("color.pnl.down")}}

/* phone card */
.s19-cards{display:flex;flex-direction:column;gap:${v("space.3")}}
.s19-card{display:flex;flex-direction:column;gap:${v("space.3")};padding:${v("space.4")}}
.s19-card__top{display:flex;flex-wrap:wrap;overflow-wrap:anywhere;justify-content:space-between;align-items:flex-start;gap:${v("space.3")}}
.s19-card__mkt{display:flex;flex-direction:column;gap:${v("space.1")};min-width:0}
.s19-card__mkt .os-t-placard{color:${v("color.text.primary")}}
.s19-card__end{display:flex;flex-direction:column;align-items:flex-end;gap:${v("space.1")}}
.s19-facts{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,11ch),1fr));gap:${v("space.3")} ${v("space.2")};margin:0}
.s19-facts div{display:flex;flex-direction:column;gap:${v("space.1")};min-width:0}
.s19-facts dt{color:${v("color.text.muted")}}
.s19-facts dd{margin:0;overflow-wrap:anywhere}
.s19-facts small{display:block;color:${v("color.text.muted")}}
.s19-card .os-gauge__track{min-width:0}
.s19-owner{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:0 ${v("space.2")};min-width:0;color:${v("color.text.secondary")}}
.s19-owner>span:first-child{white-space:nowrap}
.s19-owner>.s19-acts{margin-inline-start:auto}

/* close: inline failure on the row, the decoded close in the sheet */
.s19-fail{display:flex;align-items:center;gap:${v("space.2")};justify-content:flex-end}
.s19-card .s19-fail{justify-content:space-between}
.s19-fail__why{color:${v("color.text.secondary")};overflow-wrap:anywhere;min-width:0}
.s19-failed{display:flex;flex-direction:column;align-items:stretch;gap:${v("space.2")}}
.s19-sheet .s19-fail{justify-content:flex-start;flex-wrap:wrap}
.s19-sheet{display:flex;flex-direction:column;gap:${v("space.4")}}
.s19-detail{display:grid;grid-template-columns:minmax(0,40fr) minmax(0,60fr);gap:${v("space.3")} ${v("space.2")};margin:0;overflow-wrap:anywhere}
.s19-detail dt{color:${v("color.text.secondary")}}
.s19-detail dd{margin:0;text-align:end;font-variant-numeric:tabular-nums;font-weight:var(--font-weight-semibold)}
@media (max-width:359px){
  .s19-detail{grid-template-columns:minmax(0,1fr);gap:${v("space.1")}}
  .s19-detail dd{text-align:start;margin-bottom:${v("space.2")}}
}
@media (forced-colors:active){.s19-review{outline:1px solid LinkText}}

/* empty and error: next to where the positions go */
.s19-note{display:flex;flex-direction:column;align-items:flex-start;gap:${v("space.3")};padding:${v("space.5")} ${v("space.4")}}
.s19-note h2,.s19-note p{margin:0}
.s19-return{display:flex;align-items:center;gap:${v("space.2")};flex-wrap:wrap;max-width:100%}
.s19-return__status{flex-basis:100%;overflow-wrap:anywhere}
.s19-return__steps{padding-inline-start:${v("space.5")};display:grid;gap:${v("space.2")};margin:0}
.s19-sheet summary{cursor:pointer;padding-block:${v("space.2")}}
.s19-note p{color:${v("color.text.secondary")}}
.s19-note--stop{border-color:${v("color.verdict.stop")}}

/* skeleton: the real section with stand-in values, values drawn as inset bars; nothing moves when data arrives */
.s19-skel{pointer-events:none}
.s19-skel .s19-v{color:transparent;background:${v("color.surface.inset")};border-radius:${v("radius.sm")}}
.s19-skel .s19-vh h2,.s19-skel .os-tag,.s19-skel small,.s19-skel .s19-dash,.s19-skel .os-key__text,.s19-skel .os-gauge__val,.s19-skel .s19-extlink{color:transparent;background:${v("color.surface.inset")};border-radius:${v("radius.sm")};box-shadow:none;border-color:transparent}
.s19-skel .os-glyph,.s19-skel .os-copy,.s19-skel .os-iconbtn,.s19-skel .os-gauge__now{visibility:hidden}
.s19-skel .os-btn{opacity:1;color:transparent;background:${v("color.surface.inset")};border-color:transparent;box-shadow:none}
.s19-skel :is(.s19-v,small),.s19-skel :is(.s19-v,small) *{color:transparent !important;user-select:none}

@media ${DESKTOP}{
  .s19-head{flex-direction:row;align-items:baseline;flex-wrap:wrap;gap:${v("space.1")} ${v("space.3")}}
  .s19-head p{display:block}
  .s19-metrics{grid-template-columns:repeat(4,minmax(0,1fr));gap:0 ${v("space.5")}}
  .s19-table{display:block;padding:0}
  .s19-cards{display:none}
}
`;
