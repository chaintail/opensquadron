/**
 * S19 layout on token roles. Parts come from the kit (`os-*` classes); this sheet only places them
 * and bridges three parts the kit does not have yet (metric row, position card, skeleton), listed as
 * change requests in this folder's README. No colour, size or font value here: every value is a role.
 *
 * The one literal is the 900 px breakpoint, `layout.desktopMin`: media queries cannot read a custom
 * property, and the kit uses the same edge.
 */
import { roleVar as v } from "@opensquadron/ui-web";
import { tokens } from "@opensquadron/ui-tokens";
// The token stylesheet: its `@font-face` rules load Archivo and Martian Mono, which the shell does not
// load yet (README.md, change requests). Its variables carry the same values as the app theme.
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
.s19{display:flex;flex-direction:column;gap:${v("space.4")};padding-bottom:${v("space.6")};max-width:${v("layout.contentMax")}}
.s19-head{display:flex;flex-direction:column;gap:${v("space.1")}}
.s19-head h1,.s19-head p{margin:0}
.s19-head p{text-wrap:pretty}
.s19-venue+.s19-venue{margin-top:${v("space.4")}}
.s19-venue{display:flex;flex-direction:column;gap:${v("space.3")};min-width:0}
.s19-venue .os-sec{margin:0}
.s19-venue .os-sec__act{display:flex;gap:${v("space.2")};align-items:center}

/* metric row: one card in four cells on desktop, four cards in a 2 x 2 grid on phones */
.s19-metrics{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:${v("space.3")};margin:0}
.s19-metric{display:flex;flex-direction:column;gap:${v("space.1")};min-width:0;padding:${v("space.3")} ${v("space.4")}}
.s19-metric dt{color:${v("color.text.secondary")}}
.s19-metric dd{margin:0;white-space:nowrap}
.s19-metric .s19-cap{color:${v("color.text.muted")};text-wrap:balance}
.s19-dash{color:${v("color.text.muted")}}

/* desktop table */
.s19-table{display:none}
.s19-table .os-table td{vertical-align:middle}
.s19-table .os-table td:last-child{padding-right:${v("space.1")}}
.s19-table .os-table td small{text-align:inherit}
.s19-mkt{display:flex;flex-direction:column;align-items:flex-start;gap:${v("space.1")};white-space:nowrap}
.s19-mkt b{font-weight:var(--font-weight-semibold)}
.s19-health{width:${HEALTH_W}}
.s19-health .os-gauge{width:${HEALTH_W}}
.s19-acts{display:flex;justify-content:flex-end;align-items:center;gap:${v("space.1")}}
.s19-up{color:${v("color.pnl.up")}}
.s19-down{color:${v("color.pnl.down")}}

/* phone card */
.s19-cards{display:flex;flex-direction:column;gap:${v("space.3")}}
.s19-card{display:flex;flex-direction:column;gap:${v("space.3")};padding:${v("space.4")}}
.s19-card__top{display:flex;justify-content:space-between;align-items:flex-start;gap:${v("space.3")}}
.s19-card__mkt{display:flex;flex-direction:column;gap:${v("space.1")};min-width:0}
.s19-card__mkt .os-t-placard{color:${v("color.text.primary")}}
.s19-card__end{display:flex;flex-direction:column;align-items:flex-end;gap:${v("space.1")}}
.s19-facts{display:grid;grid-template-columns:repeat(auto-fit,minmax(calc(${v("space.7")} * 2),1fr));gap:${v("space.3")} ${v("space.2")};margin:0}
.s19-facts div{display:flex;flex-direction:column;gap:${v("space.1")};min-width:0}
.s19-facts dt{color:${v("color.text.muted")}}
.s19-facts dd{margin:0;white-space:nowrap}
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
.s19-sheet ul{margin:0;padding:0;list-style:none;display:flex;flex-direction:column;gap:${v("space.1")};color:${v("color.text.secondary")}}
.s19-sheet li{overflow-wrap:anywhere}

/* empty and error: next to where the positions go */
.s19-note{display:flex;flex-direction:column;align-items:flex-start;gap:${v("space.3")};padding:${v("space.5")} ${v("space.4")}}
.s19-note h2,.s19-note p{margin:0}
.s19-note p{color:${v("color.text.secondary")}}
.s19-note--stop{border-color:${v("color.verdict.stop")}}

/* skeleton: the real section with stand-in values, values drawn as inset bars; nothing moves when data arrives */
.s19-skel{pointer-events:none}
.s19-skel .s19-v{color:transparent;background:${v("color.surface.inset")};border-radius:${v("radius.sm")}}
.s19-skel .os-sec h2,.s19-skel .os-tag,.s19-skel small,.s19-skel .s19-dash,.s19-skel .os-key__text,.s19-skel .os-gauge__val{color:transparent;background:${v("color.surface.inset")};border-radius:${v("radius.sm")};box-shadow:none;border-color:transparent}
.s19-skel .os-glyph,.s19-skel .os-copy,.s19-skel .os-iconbtn,.s19-skel .os-gauge__now{visibility:hidden}
.s19-skel .os-btn{opacity:1;color:transparent;background:${v("color.surface.inset")};border-color:transparent}

@media (min-width:900px){
  .s19-metrics{grid-template-columns:repeat(4,minmax(0,1fr));gap:0;background:${v("color.surface.raised")};border:1px solid ${v("color.line.subtle")};border-radius:${v("radius.md")};box-shadow:${v("elevation.card")}}
  .s19-metrics>.os-card{background:none;border:0;border-radius:0;box-shadow:none}
  .s19-metrics>.s19-metric+.s19-metric{border-left:1px solid ${v("color.line.subtle")}}
  .s19-metric{padding:${v("space.4")} ${v("space.5")}}
  .s19-table{display:block;padding:${v("space.3")} ${v("space.4")} ${v("space.1")}}
  .s19-cards{display:none}
}
`;
