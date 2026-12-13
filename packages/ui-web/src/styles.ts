/**
 * The kit stylesheet, lifted from the Onyx entry as restated in docs/design/reference.html and
 * rewritten onto token roles: no raw colour; sizes, radii and durations from tokens wherever one
 * exists. Values with no token (a tag's 8 px padding, a row's 14 px padding) are Onyx's own.
 *
 * Every class starts with `os-` so nothing collides with the app's utility classes.
 */
import { tokens } from "@opensquadron/ui-tokens";
import { typeCss, v } from "./roles.ts";
import { partsCss } from "./styles-parts.ts";

const ease = v("motion.ease.out");
const press = v("motion.pressMs");
const fast = v("motion.fastMs");
const normal = v("motion.normalMs");
const hair = v("stroke.hairline");

const s0 = v("color.surface.base");
const s1 = v("color.surface.raised");
const s2 = v("color.surface.field");
const s3 = v("color.surface.inset");
const tx1 = v("color.text.primary");
const tx2 = v("color.text.secondary");
const tx3 = v("color.text.muted");
const inv = v("color.text.inverse");
const acc = v("color.you.base");
const accSoft = v("color.you.wash");
const line = v("color.line.subtle");
const line2 = v("color.line.emphasis");
const line3 = v("color.line.strong");
const pressed = v("color.pressed");
const pos = v("color.verdict.pass");
const warn = v("color.verdict.review");
const neg = v("color.verdict.stop");
const posF = v("color.cleared.base");
const warnF = v("color.caution.base");
const negF = v("color.stop.base");
const hatch = v("color.machine.hatch");

/** Tablet and up: 720 px. Desktop: 1100 px. Narrow phones: at most 359 px. */
export const TABLET = `(min-width:${tokens.layout.tabletMin}px)`;
export const DESKTOP = `(min-width:${tokens.layout.desktopMin}px)`;
export const NARROW = `(max-width:${tokens.layout.narrowMax}px)`;

const TYPE = (
  ["display", "metric", "title", "pageTitle", "detailTitle", "figure", "value", "heading", "placard", "body", "bodySmall", "label", "caption", "button", "mono", "monoSmall", "tag", "squadName", "memberLine"] as const
)
  .map((r) => `.os-t-${r.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}{${typeCss(r)}}`)
  .join("\n");

const HATCH = `repeating-linear-gradient(135deg,${hatch} 0 1px,transparent 1px 5px)`;

export const kitCss = String.raw`
/* ---------- type roles ---------- */
${TYPE}
.os-t-display,.os-t-figure,.os-t-label,.os-t-caption,.os-t-body,.os-t-metric,.os-t-value,.os-num{font-variant-numeric:${v("font.numeric")}}
.os-t-title,.os-t-page-title,.os-t-heading{text-wrap:balance}
@media ${TABLET}{
  .os-t-display{font-size:var(--type-display-size-desktop)}
  .os-t-title{font-size:var(--type-title-size-desktop)}
  .os-t-page-title{font-size:var(--type-page-title-size-desktop)}
  .os-t-detail-title{font-size:var(--type-detail-title-size-desktop)}
}
@media ${NARROW}{.os-t-display{font-size:var(--type-display-size-narrow)}}
.os-muted{color:${tx2}}
.os-faint{color:${tx3}}
.os-sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
.os-nowrap{white-space:nowrap}

/* ---------- glyphs: Onyx's 24 px outline set ---------- */
.os-glyph{display:inline-block;flex:none;width:1em;height:1em;vertical-align:-.125em;stroke-width:${v("stroke.icon")}}

/* ---------- brand: Topaz's mark, word mark and loader ---------- */
.os-mark{display:block;flex:none;width:${v("layout.icon")};height:${v("layout.icon")};color:${tx1}}
.os-wordmark{display:block;flex:none;font-size:var(--type-wordmark-size);color:${tx1}}
.os-wordmark--splash{font-size:var(--type-wordmark-splash-size)}
.os-loader{display:block;flex:none;width:${v("layout.iconSmall")};height:${v("layout.iconSmall")};color:currentColor;overflow:visible}
.os-loader path{opacity:0;animation:os-flyloop calc(${v("splash.dartFlyMs")} * 2) ${v("splash.easeFly")} infinite;
  animation-delay:calc(var(--os-epoch, 0ms) + var(--splash-dart1-delay))}
.os-loader path:nth-child(2){animation-delay:calc(var(--os-epoch, 0ms) + var(--splash-dart2-delay))}
.os-loader path:nth-child(3){animation-delay:calc(var(--os-epoch, 0ms) + var(--splash-dart3-delay))}
.os-loader path:nth-child(4){animation-delay:calc(var(--os-epoch, 0ms) + var(--splash-dart4-delay))}
@keyframes os-flyloop{0%{opacity:0;transform:translateY(${v("splash.dartRise")})}50%,80%{opacity:1;transform:none}100%{opacity:0;transform:none}}

/* Onyx's approval formation */
.os-arrows{display:block;overflow:visible;flex:none}
.os-arrows path{stroke-linejoin:round;stroke-width:${v("stroke.arrowhead")}}
.os-arrows--ink{fill:${tx1};stroke:${tx1}}
.os-arrows--on{fill:${acc};stroke:${acc}}
.os-arrows--off{fill:none;stroke:${line3};stroke-width:${v("stroke.signerOpen")}}
.os-arrows--dim{fill:${line2};stroke:${line2}}

/* Garnet's member count */
.os-chevs{display:inline-flex;align-items:center;gap:${v("formation.gap")};vertical-align:middle;line-height:0}
.os-chev{width:${v("formation.cell")};height:${v("formation.cell")};flex:none}
.os-chev--on{fill:${tx1}}
.os-chev--off{fill:none;stroke:${tx3};stroke-width:${v("formation.strokeOpen")};stroke-linejoin:round}
.os-chev--you{fill:none;stroke:${acc};stroke-width:${v("formation.strokeYou")};stroke-linejoin:round}
.os-vichero{display:flex;flex-direction:column;align-items:center;padding:var(--formation-hero-padding-top) 0 var(--formation-hero-padding-bottom);box-shadow:inset 0 -1px 0 ${line}}
.os-vic{position:relative;width:var(--formation-vic-width);height:calc(var(--formation-vic-height) + max(0, var(--os-rows, 1) - 1) * var(--formation-vic-row-drop))}
.os-vic__p{position:absolute;top:calc(var(--os-row, 0) * var(--formation-vic-row-drop));display:flex;flex-direction:column;align-items:center;gap:var(--formation-vic-label-gap);
  width:var(--formation-vic-slot);margin-left:calc(var(--formation-vic-slot) / -2)}
.os-vic__p svg{width:var(--formation-vic-glyph);height:var(--formation-vic-glyph);fill:${tx1}}
.os-vic__p span{${typeCss("memberName")};color:${tx2};white-space:nowrap}
.os-vic__p.is-you svg{fill:none;stroke:${acc};stroke-width:var(--formation-vic-stroke-you)}
.os-vic__p.is-you span{color:${acc}}
.os-vichero__count{margin-top:var(--formation-hero-count-gap);${typeCss("memberCount")};font-variant-numeric:${v("font.numeric")}}
.os-vichero__count small{font-size:14px;font-weight:${v("font.weight.regular")};color:${tx2};margin-left:4px}
.os-vichero__cap{margin-top:var(--formation-hero-caption-gap);text-align:center;${typeCss("caption")};color:${tx2}}

/* ---------- buttons (Onyx .btn, .ibtn) ---------- */
.os-btn{position:relative;box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:8px;
  min-height:${v("layout.controlHeight")};padding:0 20px;margin:0;border:0;border-radius:${v("radius.sm")};background:none;color:${tx1};
  ${typeCss("button")};white-space:nowrap;user-select:none;-webkit-user-select:none;cursor:pointer;
  -webkit-tap-highlight-color:transparent;touch-action:manipulation;
  transition:transform ${press} ${ease},background-color ${fast} ${ease},opacity ${fast}}
.os-btn .os-glyph,.os-btn .os-loader{width:20px;height:20px}
.os-btn:active:not(:disabled):not([aria-disabled=true]){transform:scale(${v("motion.pressScale")})}
.os-btn:focus-visible{outline:${v("stroke.focus")} solid ${v("color.focus")};outline-offset:${v("stroke.focusOffset")}}
.os-btn:disabled,.os-btn[aria-disabled=true]{opacity:.42;cursor:not-allowed}
.os-btn.is-loading{cursor:progress}
.os-btn--primary{background:${acc};color:${inv}}
.os-btn--secondary{background:${s3};color:${tx1}}
.os-btn--line{box-shadow:inset 0 0 0 ${hair} ${line3};color:${tx1}}
.os-btn--quiet{color:${acc};padding:0 12px;min-height:${v("layout.controlHeightSmall")}}
.os-btn--danger{box-shadow:inset 0 0 0 ${hair} ${neg};color:${neg}}
.os-btn--pass{background:${posF};color:${inv}}
@media (hover:hover) and (pointer:fine){
  .os-btn--primary:hover:not(:disabled){background:${v("color.you.strong")}}
  .os-btn--secondary:hover:not(:disabled){background:${line2}}
  .os-btn--line:hover:not(:disabled),.os-btn--quiet:hover:not(:disabled),.os-btn--danger:hover:not(:disabled){background:${pressed}}
}
.os-btn--small{min-height:${v("layout.controlHeightSmall")};padding:0 16px;${typeCss("buttonSmall")}}
.os-btn--small .os-glyph{width:18px;height:18px}
.os-btn--wide{display:flex;width:100%}
.os-iconbtn{position:relative;box-sizing:border-box;display:inline-grid;place-items:center;flex:none;width:${v("layout.iconButton")};height:${v("layout.iconButton")};margin:0;padding:0;border:0;
  border-radius:${v("radius.segment")};background:none;color:${tx1};cursor:pointer;-webkit-tap-highlight-color:transparent;touch-action:manipulation;
  transition:transform ${press} ${ease},background-color ${fast} ${ease}}
.os-iconbtn .os-glyph{width:${v("layout.icon")};height:${v("layout.icon")}}
.os-iconbtn:active:not(:disabled):not([aria-disabled=true]){transform:scale(${v("motion.pressScaleIcon")});background:${pressed}}
@media (hover:hover) and (pointer:fine){.os-iconbtn:hover:not(:disabled):not([aria-disabled=true]){background:${pressed}}}
.os-iconbtn:focus-visible{outline:${v("stroke.focus")} solid ${v("color.focus")};outline-offset:${v("stroke.focusOffset")}}
.os-iconbtn:disabled,.os-iconbtn[aria-disabled=true]{opacity:.42;cursor:not-allowed}
.os-row{display:flex;gap:12px;align-items:stretch}
.os-row>.os-hold{flex:1}

/* ---------- hold to confirm (Onyx .hold) ---------- */
.os-hold{--os-p:0;position:relative;display:block;width:100%;height:${v("layout.holdHeight")};min-height:${v("layout.holdHeight")};padding:0;border-radius:${v("radius.md")};
  background:${s3};color:${tx1};overflow:hidden;user-select:none;-webkit-user-select:none;touch-action:none;-webkit-touch-callout:none;
  box-shadow:inset 0 0 0 ${hair} ${line2};transition:transform ${press} ${ease},opacity ${fast}}
.os-hold:active:not(:disabled):not([aria-disabled=true]){transform:scale(${v("motion.pressScaleHold")})}
.os-hold__ticks{position:absolute;inset:0;background:repeating-linear-gradient(90deg,transparent 0 9px,${line2} 9px 10px);pointer-events:none}
/* The fill is revealed from the leading edge (clip), not stretched, so its ticks keep the 10 px pitch of the track. */
.os-hold__fill{position:absolute;inset:0;background:${acc};transform-origin:0 50%;clip-path:inset(0 calc(100% - var(--os-p) * 100%) 0 0);pointer-events:none}
.os-hold__fill::after{content:"";position:absolute;inset:0;background:repeating-linear-gradient(90deg,transparent 0 9px,rgb(0 0 0/.2) 9px 10px)}
.os-hold__label{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;gap:10px;padding:0 16px;
  font-family:var(--type-button-family);font-weight:var(--type-button-weight);font-size:17px;line-height:1;letter-spacing:var(--type-button-tracking);color:${tx1};white-space:nowrap;pointer-events:none}
.os-hold__label .os-glyph{width:22px;height:22px}
.os-hold__label--on{color:${inv};clip-path:inset(0 calc(100% - var(--os-p) * 100%) 0 0)}
.os-hold__label--on [data-label]::after{content:attr(data-label)}
.os-hold:disabled,.os-hold[aria-disabled=true]{opacity:.42;cursor:not-allowed}
.os-hold.is-done .os-hold__fill{background:${posF};clip-path:none}
.os-hold.is-done .os-hold__label--on{clip-path:none}
.os-hold--danger .os-hold__fill{background:${negF}}
.os-hold:focus-visible{outline:${v("stroke.focus")} solid ${v("color.focus")};outline-offset:${v("stroke.focusOffset")}}
.os-holdhint{margin:10px 0 0;text-align:center;${typeCss("caption")};color:${tx2}}

/* ---------- acknowledgement guard (Onyx .guard) ---------- */
.os-gate{display:flex;flex-direction:column;gap:12px}
.os-guard{position:relative;display:flex;gap:14px;align-items:flex-start;width:100%;box-sizing:border-box;min-height:56px;padding:14px;border-radius:${v("radius.segment")};
  background:${v("color.verdict.reviewWash")};box-shadow:inset 0 0 0 ${hair} ${warn};color:${warn};text-align:left;cursor:pointer;-webkit-tap-highlight-color:transparent;
  transition:transform ${press} ${ease}}
.os-guard--stop{background:${v("color.verdict.stopWash")};box-shadow:inset 0 0 0 ${hair} ${neg};color:${neg}}
.os-guard:active{transform:scale(.99)}
.os-guard__input{position:absolute;inset:0;width:100%;height:100%;margin:0;opacity:0;cursor:pointer}
.os-guard__box{display:grid;place-items:center;flex:none;width:28px;height:28px;margin-top:1px;border-radius:${v("radius.inner")};box-shadow:inset 0 0 0 2px currentColor}
.os-guard__box .os-glyph{width:20px;height:20px;opacity:0;transform:scale(.8);color:${s0};transition:opacity 120ms,transform ${v("motion.dialogMs")} ${ease}}
.os-guard[data-checked] .os-guard__box{background:currentColor}
.os-guard[data-checked] .os-guard__box .os-glyph{opacity:1;transform:none}
.os-guard__text{${typeCss("label")};color:${tx1};text-wrap:pretty}
.os-guard:has(.os-guard__input:focus-visible){outline:${v("stroke.focus")} solid ${v("color.focus")};outline-offset:${v("stroke.focusOffset")}}
.os-block{display:flex;align-items:center;justify-content:center;gap:10px;min-height:${v("layout.holdHeight")};padding:0 16px;box-sizing:border-box;
  border-radius:${v("radius.md")};background:${s3};box-shadow:inset 0 0 0 ${hair} ${line2};color:${tx1};${typeCss("label")};text-align:center}
.os-block .os-glyph{width:22px;height:22px;color:${neg}}
.os-nothing{display:block}
.os-hold--locked{display:block;opacity:.42;cursor:not-allowed}

/* ---------- tags (Onyx .tag) ---------- */
.os-tag{position:relative;display:inline-flex;align-items:center;gap:6px;box-sizing:border-box;height:${v("layout.tagHeight")};padding:0 8px;border-radius:${v("radius.tag")};
  ${typeCss("tag")};white-space:nowrap;flex:none;background:${s3};color:${tx1};vertical-align:middle}
.os-tag .os-glyph{width:14px;height:14px}
.os-tag--ink{background:${s3};color:${tx1}}
.os-tag--pass{background:${v("color.verdict.passWash")};color:${pos}}
.os-tag--review{background:${v("color.verdict.reviewWash")};color:${warn}}
.os-tag--stop{background:${v("color.verdict.stopWash")};color:${neg}}
.os-tag--stop.os-tag--solid{background:${neg};color:${s0}}
.os-tag--you{background:${accSoft};color:${acc}}
.os-tag--machine{background:${s2};color:${tx1};overflow:hidden;box-shadow:inset 0 0 0 ${hair} ${line2}}
.os-tag--machine::before{content:"";position:absolute;inset:0;background:${HATCH};opacity:.55}
.os-tag--machine>*{position:relative}
.os-tag--muted{background:transparent;box-shadow:inset 0 0 0 ${hair} ${line2};color:${tx2}}
.os-tag--ink.os-tag--dashed{background:transparent;outline:${hair} dashed ${line3};outline-offset:-1px}
.os-tag--review.os-tag--dashed{background:transparent;outline:${hair} dashed ${warn};outline-offset:-1px}
.os-tags{display:flex;flex-wrap:wrap;gap:6px;align-items:center}

/* a check in a compact row is a tag */
.os-chk{gap:6px}

/* provider and age, countdown (Onyx .tag.prov) */
.os-src{display:inline-flex;align-items:center;gap:6px;box-sizing:border-box;height:${v("layout.tagHeight")};padding:0 8px;border-radius:${v("radius.tag")};
  background:${s2};box-shadow:inset 0 0 0 ${hair} ${line};${typeCss("tag")};color:${tx2};white-space:nowrap;flex:none;font-variant-numeric:${v("font.numeric")}}
.os-src b{font-weight:${v("font.weight.bold")};color:${tx1}}
.os-src .os-glyph{width:14px;height:14px}
.os-src--old{background:${v("color.verdict.reviewWash")};box-shadow:none;color:${warn}}
.os-src--old b{color:${warn}}
.os-src--you{background:${accSoft};box-shadow:none;color:${acc}}
.os-src--pass{background:${v("color.verdict.passWash")};box-shadow:none;color:${pos}}

/* range and filter buttons (Onyx .rangebar button) */
.os-chip{position:relative;display:inline-flex;align-items:center;justify-content:center;gap:6px;box-sizing:border-box;min-height:${v("layout.chipHeight")};min-width:48px;padding:0 12px;margin:0;
  border:0;border-radius:${v("radius.sm")};background:none;color:${tx2};font-family:var(--type-button-family);font-weight:var(--type-button-weight);font-size:14px;line-height:1;
  white-space:nowrap;cursor:pointer;-webkit-tap-highlight-color:transparent;transition:background-color ${fast},color ${fast},transform ${press} ${ease}}
.os-chip::after{content:"";position:absolute;left:0;right:0;top:-2px;bottom:-2px}
.os-chip:active{transform:scale(${v("motion.pressScaleChip")})}
.os-chip[aria-pressed="true"]{background:${s3};color:${tx1}}
.os-chip .os-n,.os-seg .os-n,.os-tabs .os-n{display:grid;place-items:center;min-width:20px;height:20px;padding:0 5px;box-sizing:border-box;border-radius:10px;
  background:${acc};color:${inv};font-family:var(--type-badge-family);font-weight:var(--type-badge-weight);font-size:var(--type-badge-size);line-height:1}
.os-chip:focus-visible{outline:${v("stroke.focus")} solid ${v("color.focus")};outline-offset:${v("stroke.focusOffset")}}
.os-chips{display:flex;gap:4px;flex-wrap:wrap}

/* segmented control (Onyx .seg) */
.os-seg{position:relative;display:flex;gap:2px;padding:4px;border-radius:${v("radius.segment")};background:${s3}}
/* The thumb: measured from the chosen segment (Segmented), slides over motion.normalMs. */
.os-seg::before{content:"";position:absolute;top:4px;bottom:4px;left:0;width:var(--os-thumb-w,0px);transform:translateX(var(--os-thumb-x,0px));border-radius:${v("radius.segmentThumb")};
  background:${s2};box-shadow:0 0 0 ${hair} ${line2};opacity:0;pointer-events:none}
.os-seg.has-thumb::before{opacity:1}
.os-seg.is-live::before{transition:transform ${normal} ${ease},width ${normal} ${ease}}
.os-seg.has-thumb button[aria-checked=true]{background:none;box-shadow:none}
.os-seg button{position:relative;flex:1;display:inline-flex;align-items:center;justify-content:center;gap:8px;min-height:${v("layout.chipHeight")};padding:0 14px;margin:0;border:0;
  border-radius:${v("radius.segmentThumb")};background:none;font-family:var(--type-button-family);font-weight:var(--type-button-weight);font-size:14px;line-height:1;color:${tx2};
  white-space:nowrap;cursor:pointer;-webkit-tap-highlight-color:transparent;transition:background-color ${fast} ${ease},color ${fast},transform ${press} ${ease}}
.os-seg button[aria-checked=true]{background:${s2};color:${tx1};box-shadow:0 0 0 ${hair} ${line2}}
.os-seg button:active{transform:scale(${v("motion.pressScaleChip")})}
.os-seg button:focus-visible{outline:${v("stroke.focus")} solid ${v("color.focus")};outline-offset:0}
.os-seg--compact button{min-height:40px;padding:0 12px}
.os-seg--compact button::after{content:"";position:absolute;inset:-4px 0}

/* list tabs (Onyx .tabs) */
.os-tabs{display:flex;gap:20px;box-shadow:inset 0 -1px 0 ${line};overflow-x:auto;scrollbar-width:none}
.os-tabs::-webkit-scrollbar{display:none}
.os-tabs button{position:relative;display:flex;align-items:center;gap:8px;min-height:48px;margin:0;padding:0;border:0;background:none;
  font-family:var(--type-button-family);font-weight:var(--type-button-weight);font-size:15px;line-height:1;color:${tx2};white-space:nowrap;cursor:pointer}
.os-tabs button[aria-selected=true]{color:${tx1}}
.os-tabs button[aria-selected=true]::after{content:"";position:absolute;left:0;right:0;bottom:0;height:${v("stroke.indicator")};border-radius:2px 2px 0 0;background:${acc}}
.os-tabs button:focus-visible{outline:${v("stroke.focus")} solid ${v("color.focus")};outline-offset:-2px}

/* checks before you sign (Onyx .checks, .chk) */
.os-checks{display:grid;grid-template-columns:1fr 1fr;gap:8px}
.os-check{display:grid;grid-template-columns:24px 1fr;align-items:center;gap:10px;box-sizing:border-box;min-width:0;padding:12px 10px 12px 12px;border-radius:${v("radius.sm")};
  background:${s1};box-shadow:${v("elevation.card")};text-align:left}
.os-check__disc{display:grid;place-items:center;flex:none;width:24px;height:24px;border-radius:50%}
.os-check__disc .os-glyph{width:14px;height:14px}
.os-check--pass .os-check__disc{background:${posF};color:${s0}}
.os-check--stop .os-check__disc{background:${negF};color:${s0}}
.os-check--review .os-check__disc{background:${warnF};color:${s0}}
.os-check--keeper .os-check__disc{background:${accSoft};color:${acc}}
.os-check--stop{background:${v("color.verdict.stopWash")};box-shadow:inset 0 0 0 ${hair} ${neg}}
.os-check--review{background:${v("color.verdict.reviewWash")}}
.os-check__text{display:block;min-width:0}
.os-check__label{display:block;font-family:var(--type-label-family);font-weight:${v("font.weight.bold")};font-size:14px;line-height:1.2;color:${tx1}}
.os-check__detail{display:block;margin-top:2px;${typeCss("caption")};line-height:1.3;color:${tx2}}
.os-check--stop .os-check__detail{color:${neg};font-weight:${v("font.weight.semibold")}}
@media ${TABLET} and (max-width:${tokens.layout.desktopMin - 1}px){.os-checks{grid-template-columns:repeat(4,1fr)}.os-check{grid-template-columns:1fr;gap:8px}}

/* ---------- approvals: pips (Onyx .pipwrap) and the quorum ---------- */
.os-form{display:inline-flex;align-items:center;gap:8px;flex:none;font-family:var(--type-label-family);font-weight:${v("font.weight.semibold")};font-size:13px;line-height:1;color:${tx2};white-space:nowrap}
.os-pips{display:inline-flex;gap:${v("signer.gap")};align-items:center;vertical-align:middle}
.os-pip{width:${v("signer.cell")};height:${v("signer.height")};flex:none;fill:none;stroke:${line3};stroke-width:${v("stroke.signerOpen")};stroke-linejoin:round;overflow:visible}
.os-pip--approved{fill:${acc};stroke:${acc}}
.os-pip--yours{stroke:${acc}}
.os-pip--rejected{fill:${negF};stroke:${negF}}
.os-form--large .os-pip{width:calc(${v("signer.cell")} * 2);height:${v("signer.heightLarge")}}
.os-form__cnt b{color:${tx1};font-weight:${v("font.weight.bold")}}
.os-pip--new{animation:os-stamp ${v("motion.stampMs")} ${ease} both}
.os-quorum{display:flex;align-items:center;gap:16px;padding:16px}
.os-quorum__q{${typeCss("figure")};font-variant-numeric:${v("font.numeric")}}
.os-quorum__d{margin-top:4px;${typeCss("caption")};color:${tx2}}
@keyframes os-stamp{0%{opacity:0;transform:scale(1.14)}100%{opacity:1;transform:none}}

/* ---------- proposal rows (Onyx .prow) ---------- */
.os-strip{position:relative;display:grid;grid-template-columns:40px minmax(0,1fr) auto;column-gap:12px;row-gap:3px;align-items:start;box-sizing:border-box;width:100%;min-height:48px;
  padding:14px 16px;margin:0;border:0;background:${s1};color:inherit;font:inherit;text-align:left;text-decoration:none;-webkit-tap-highlight-color:transparent;
  transition:background-color ${fast} ${ease}}
a.os-strip,button.os-strip{cursor:pointer}
a.os-strip:active,button.os-strip:active{background:${pressed}}
@media (hover:hover) and (pointer:fine){a.os-strip:hover,button.os-strip:hover{background:color-mix(in srgb,${s1},${tx1} 3%)}}
.os-strip:focus-visible{outline:${v("stroke.focus")} solid ${v("color.focus")};outline-offset:-2px;border-radius:${v("radius.md")}}
.os-strip__ik{grid-row:1/span 3;position:relative;display:grid;place-items:center;width:40px;height:40px;margin-top:1px;border-radius:${v("radius.sm")};background:${s3};color:${tx1};overflow:hidden}
.os-strip__ik .os-glyph{position:relative;width:22px;height:22px}
.os-strip--agent .os-strip__ik{background:${s2}}
.os-strip--agent .os-strip__ik::before{content:"";position:absolute;inset:0;background:${HATCH}}
.os-strip__title{min-width:0;font-family:var(--type-label-family);font-weight:${v("font.weight.semibold")};font-size:16px;line-height:1.3;
  display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
.os-strip__amt{${typeCss("value")};white-space:nowrap;text-align:right;font-variant-numeric:${v("font.numeric")}}
.os-strip__me{grid-column:2/span 2;display:flex;gap:12px;min-width:0;${typeCss("caption")};color:${tx2};white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.os-strip__me>*{flex:none}
.os-strip__idx{font-weight:${v("font.weight.bold")};color:${tx1};font-variant-numeric:${v("font.numeric")}}
.os-strip__by{display:inline-flex;align-items:center;gap:4px}
.os-strip__age{font-variant-numeric:${v("font.numeric")}}
.os-strip__tg{grid-column:2/span 2;display:flex;flex-wrap:wrap;align-items:center;gap:8px 10px;margin-top:5px;min-width:0}
.os-strip__end{display:inline-flex;align-items:center}
.os-strip__chks{display:contents}
.os-strip__tg .os-tag{flex:none}
.os-strip--executed .os-strip__title,.os-strip--rejected .os-strip__title{color:${tx2}}
@media ${DESKTOP}{.os-strip.is-selected,.os-strip.is-selected:hover{background:${accSoft}}}
.os-strips{display:flex;flex-direction:column;border-radius:${v("radius.md")};background:${s1};box-shadow:${v("elevation.card")};overflow:hidden}
.os-strips>*+*{box-shadow:inset 0 1px 0 ${line}}

/* ---------- money and keys ---------- */
.os-money{white-space:nowrap;font-variant-numeric:${v("font.numeric")}}
.os-money--up{color:${v("color.pnl.up")}}
.os-money--down{color:${v("color.pnl.down")}}
.os-display{display:inline-flex;align-items:baseline;white-space:nowrap;margin:0}
.os-display__cur{font-weight:${v("font.weight.light")};color:${tx2};margin-right:2px}
.os-display__cents{color:${tx2};font-size:.5em;letter-spacing:0;vertical-align:.52em;align-self:flex-start;margin-top:.12em;margin-left:2px}
.os-chg{display:inline-flex;align-items:center;gap:6px;font-family:var(--type-button-family);font-weight:${v("font.weight.bold")};font-size:15px;line-height:1;white-space:nowrap}
.os-chg .os-glyph{width:12px;height:12px}
.os-chg--up{color:${pos}}
.os-chg--down{color:${neg}}
.os-chg__sub{font-weight:${v("font.weight.regular")};color:${tx2}}
.os-live{border-radius:3px;padding:0 2px;margin:0 -2px}
.os-live--up{animation:os-tint-up ${v("motion.highlightMs")} ${v("motion.ease.inOut")} 1}
.os-live--down{animation:os-tint-down ${v("motion.highlightMs")} ${v("motion.ease.inOut")} 1}
@keyframes os-tint-up{0%{background:${v("color.verdict.passWash")};color:${pos}}100%{background:transparent}}
@keyframes os-tint-down{0%{background:${v("color.verdict.stopWash")};color:${neg}}100%{background:transparent}}
.os-key{position:relative;display:inline-flex;align-items:center;gap:6px;max-width:100%;min-width:0}
.os-key__text{${typeCss("mono")};color:${tx2};white-space:nowrap;font-variant-numeric:normal}
.os-key--full .os-key__text{white-space:normal;overflow-wrap:anywhere;word-break:break-all;line-height:1.7}
.os-key--full{align-items:flex-start}
.os-copy{position:relative;display:inline-grid;place-items:center;width:32px;height:32px;margin:-4px -6px -4px -4px;padding:0;border:0;border-radius:${v("radius.tag")};flex:none;
  background:none;color:${tx2};cursor:pointer;-webkit-tap-highlight-color:transparent;transition:background-color ${fast} ${ease}}
.os-copy::after{content:"";position:absolute;inset:-8px}
.os-copy .os-glyph{width:14px;height:14px;opacity:.8}
.os-copy:active{background:${pressed}}
.os-copy.is-copied{color:${pos}}
.os-copy:focus-visible{outline:${v("stroke.focus")} solid ${v("color.focus")};outline-offset:0}

/* ---------- explain (Onyx .term and .pop) ---------- */
.os-term{position:relative;display:inline;margin:0;padding:0 0 1px;border:0;border-bottom:${v("stroke.emphasis")} dotted ${tx3};background:none;font:inherit;color:inherit;cursor:help;text-align:inherit;
  -webkit-tap-highlight-color:transparent}
.os-term:active{background:${pressed}}
/* The hit area reaches 48 px tall (layout.touchTarget) without moving the line; drawn size unchanged. */
.os-term::after{content:"";position:absolute;left:-2px;right:-2px;top:50%;height:${v("layout.touchTarget")};transform:translateY(-50%)}
.os-term:focus-visible{outline:${v("stroke.focus")} solid ${v("color.focus")};outline-offset:2px;border-radius:2px}
.os-term[aria-expanded="true"]{border-bottom-color:${acc}}
.os-explain{box-sizing:border-box;max-width:min(300px,calc(100vw - 32px));padding:12px 14px;margin:0;border:0;border-radius:${v("radius.sm")};
  background:${s2};color:${tx1};box-shadow:${v("elevation.lift")};font-family:var(--type-body-family);font-size:14px;line-height:1.45}
.os-explain__head{display:block;margin-bottom:4px;font-weight:${v("font.weight.bold")}}
.os-explain p{margin:0}
.os-explain p+p{margin-top:6px}
.os-explain[popover]{position:fixed;inset:auto;margin:0}
.os-explain[popover]:popover-open{animation:os-pop-in ${fast} ${ease} both}
@keyframes os-pop-in{from{opacity:0;transform:translateY(4px)}to{opacity:1;transform:none}}

/* ---------- table (Onyx .tbl) ---------- */
.os-table-wrap{overflow-x:auto;-webkit-overflow-scrolling:touch;scrollbar-width:thin}
.os-table{width:100%;border-collapse:collapse;font-variant-numeric:${v("font.numeric")}}
.os-table th{${typeCss("tableHead")};color:${tx2};text-align:left;padding:12px 12px 10px;white-space:nowrap}
.os-table td{padding:14px 12px;font-family:var(--type-label-family);font-weight:${v("font.weight.semibold")};font-size:15px;line-height:1.3;box-shadow:inset 0 1px 0 ${line};vertical-align:top}
.os-table th:first-child,.os-table td:first-child{padding-left:16px}
.os-table th:last-child,.os-table td:last-child{padding-right:16px}
.os-table .os-end{text-align:right}
.os-table td.os-end{white-space:nowrap}
.os-table td.os-mono{${typeCss("mono")};white-space:nowrap}
.os-table td small{display:block;margin-top:2px;font-family:var(--type-caption-family);font-weight:${v("font.weight.regular")};font-size:12px;line-height:1.3;color:${tx2}}
.os-table tr.is-best td{background:${accSoft}}

/* ---------- sheet (Onyx .sheet) ---------- */
/* A nested or unrelated sheet cannot release another dialog's scroll lock. */
html:has(dialog.os-sheet[open]){overflow:hidden!important}
.os-sheet{box-sizing:border-box;margin:0;padding:0;border:0;color:${tx1};background:transparent;max-width:none;max-height:none;overflow:visible}
.os-sheet::backdrop{background:${v("color.scrim")}}
.os-sheet[open]{position:fixed;inset:auto 0 0 0;width:100%}
.os-sheet__panel{box-sizing:border-box;display:flex;flex-direction:column;max-height:92dvh;overflow:auto;overscroll-behavior:contain;padding:0 0 env(safe-area-inset-bottom);
  background:${s1};border-radius:${v("radius.lg")} ${v("radius.lg")} 0 0;box-shadow:${v("elevation.lift")}}
.os-sheet__grab{display:block;flex:none;width:100%;height:20px;margin:0;padding:8px 0;box-sizing:border-box;border:0;background:none;cursor:grab;touch-action:none}
.os-sheet__grab::before{content:"";display:block;width:36px;height:4px;margin:0 auto;border-radius:2px;background:${line3}}
.os-sheet__head{display:flex;align-items:center;justify-content:space-between;gap:12px;flex:none;min-height:56px;padding:8px 8px 0 20px}
.os-sheet__title{margin:0;font-family:var(--type-heading-family);font-weight:${v("font.weight.semibold")};font-size:20px;line-height:1.2;letter-spacing:-.01em;display:flex;align-items:baseline;gap:10px;min-width:0}
.os-sheet__meta{${typeCss("mono")};color:${tx3}}
.os-sheet__close{margin-left:auto}
.os-sheet__lead{margin:0;padding:0 20px;${typeCss("body")};font-size:17px;line-height:1.45}
.os-sheet__body{padding:8px 20px 20px}
.os-sheet[open] .os-sheet__panel{animation:os-sheet-rise ${v("motion.sheetMs")} ${ease} both}
.os-sheet[open]::backdrop{animation:os-fade-in ${v("motion.scrimMs")} linear both}
.os-sheet.is-settled .os-sheet__panel{animation:none}
.os-sheet.is-closing .os-sheet__panel{animation:os-sheet-fall ${v("motion.exitMs")} ${v("motion.ease.exit")} both}
.os-sheet.is-closing::backdrop{animation:os-fade-out ${v("motion.exitMs")} linear both}
.os-sheet.is-dragging .os-sheet__panel{animation:none;transition:none}
@keyframes os-fade-in{from{opacity:0}to{opacity:1}}
@keyframes os-fade-out{from{opacity:1}to{opacity:0}}
@keyframes os-sheet-rise{from{transform:translateY(100%)}to{transform:none}}
@keyframes os-sheet-fall{from{transform:none}to{transform:translateY(100%)}}
@media ${TABLET}{
  .os-sheet[open]{inset:0;margin:auto;width:min(${v("layout.readingMax")},calc(100vw - 48px));height:fit-content}
  .os-sheet__panel{max-height:min(86dvh,820px);padding-bottom:0;border-radius:${v("radius.lg")}}
  .os-sheet__grab{display:none}
  .os-sheet[open] .os-sheet__panel{animation:os-fade-in 180ms linear both,os-dialog-in ${v("motion.dialogMs")} ${ease} both}
  .os-sheet.is-closing .os-sheet__panel{animation:os-fade-out ${v("motion.exitMs")} linear both,os-dialog-out ${v("motion.exitMs")} ${v("motion.ease.exit")} both}
}
@keyframes os-dialog-in{from{transform:translateY(4%) scale(.98)}to{transform:none}}
@keyframes os-dialog-out{from{transform:none}to{transform:translateY(2%) scale(.99)}}
/* the same panel drawn in place, for the kit page */
.os-sheet__panel--inline{border-radius:${v("radius.lg")};box-shadow:${v("elevation.lift")};padding-top:4px}

/* ---------- sparkline (Onyx .navchart) ---------- */
.os-spark{position:relative;color:${acc}}
.os-spark svg{display:block;width:100%;overflow:visible}
.os-spark__ln{fill:none;stroke:currentColor;stroke-width:${v("stroke.chart")};stroke-linejoin:round;stroke-linecap:round}
.os-spark__area{fill:${v("color.chart.area")};stroke:none}
.os-spark__grid{stroke:${line};stroke-width:${hair}}
.os-spark__end{fill:currentColor}
.os-spark--pass{color:${pos}}
.os-spark--stop{color:${neg}}
.os-spark svg.is-probe{touch-action:pan-y;cursor:crosshair}
.os-spark svg.is-probe:focus-visible{outline:${v("stroke.focus")} solid ${v("color.focus")};outline-offset:${v("stroke.focusOffset")};border-radius:${v("radius.tag")}}
.os-spark__cx line{stroke:${tx2};stroke-width:${hair};stroke-dasharray:2 3}
.os-spark__cx circle{fill:${s0};stroke:currentColor;stroke-width:${v("stroke.chart")}}
.os-spark__tip{position:absolute;z-index:2;transform:translate(-50%,-100%);padding:8px 10px;border-radius:${v("radius.segmentThumb")};background:${s2};box-shadow:${v("elevation.lift")};
  font-family:var(--type-label-family);font-weight:${v("font.weight.semibold")};font-size:13px;line-height:1.3;color:${tx1};white-space:nowrap;pointer-events:none;font-variant-numeric:${v("font.numeric")}}
.os-spark__axis{display:flex;justify-content:space-between;gap:8px;margin-top:6px;${typeCss("caption")};font-size:12px;line-height:1;color:${tx2}}

/* ---------- bars (Onyx .bar, .gauge, .alloc) ---------- */
.os-alloc{display:flex;gap:3px;height:8px}
.os-alloc__s{display:block;min-width:3px;border-radius:2px}
.os-alloc__s--0,.os-alloc__s--2{background:${acc}}
.os-alloc__s--1,.os-alloc__s--3{background:${line3}}
.os-alloc__s--2,.os-alloc__s--3{opacity:.55}
.os-legend{display:flex;flex-wrap:wrap;gap:8px 20px;margin:10px 0 0;padding:0;list-style:none;${typeCss("caption")};line-height:1.3;color:${tx2}}
.os-legend li{display:inline-flex;align-items:center;gap:8px;min-width:0}
.os-legend li>i{width:10px;height:10px;border-radius:2px;flex:none}
.os-legend .os-legend__name{color:${tx1};font-weight:${v("font.weight.semibold")};white-space:nowrap}
.os-legend .os-legend__pct{white-space:nowrap;font-variant-numeric:${v("font.numeric")}}
.os-sw{width:10px;height:10px;border-radius:2px;flex:none;display:inline-block;background:${acc}}
.os-meters{display:grid;gap:10px;margin:0;padding:0;list-style:none}
.os-meter{display:grid;grid-template-columns:52px 1fr auto;align-items:center;gap:12px;min-height:28px;${typeCss("caption")};line-height:1.3;color:${tx2}}
.os-meter__track{position:relative;height:8px;border-radius:2px;background:${s3};overflow:hidden}
.os-meter__track i{position:absolute;left:0;top:0;bottom:0;border-radius:2px;background:${acc}}
.os-meter__track i.os-meter__mark{width:2px;top:-2px;bottom:-2px;border-radius:0;background:${tx1}}
.os-meter__val{font-family:var(--type-label-family);font-weight:${v("font.weight.semibold")};font-size:15px;line-height:1.3;color:${tx1};white-space:nowrap;font-variant-numeric:${v("font.numeric")}}
.os-gauge{display:flex;align-items:center;gap:8px}
.os-gauge__track{position:relative;flex:1;min-width:64px;height:6px;border-radius:3px;background:${s3};overflow:hidden}
.os-gauge__track i{position:absolute;top:0;bottom:0;left:0;border-radius:3px;background:${acc}}
.os-gauge--pass .os-gauge__track i.os-gauge__now{background:${posF}}
.os-gauge--review .os-gauge__track i.os-gauge__now{background:${warnF}}
.os-gauge--stop .os-gauge__track i.os-gauge__now{background:${negF}}
.os-gauge__track i.os-gauge__diff{background:${line3}}
.os-gauge__track i.os-gauge__diff.is-up{background:${posF};opacity:.55}
.os-gauge__col{flex:1;min-width:64px;display:flex;flex-direction:column;padding-top:2px}
.os-gauge__col .os-gauge__track{flex:none;width:100%}
.os-gauge__scale{position:relative;height:24px;margin-top:4px}
.os-gauge__scale i{position:absolute;top:0;width:1px;height:6px;margin-left:-.5px;background:${line3}}
.os-gauge__scale i.is-major{height:10px;background:${v("color.line.marker")}}
.os-gauge__scale span{position:absolute;top:12px;transform:translateX(-50%);${typeCss("caption")};font-size:12px;line-height:1;color:${tx2};white-space:nowrap;font-variant-numeric:${v("font.numeric")}}
.os-gauge:has(.os-gauge__col){align-items:flex-start}
.os-gauge__val{${typeCss("caption")};line-height:1;color:${tx2};white-space:nowrap;font-variant-numeric:${v("font.numeric")}}

/* ---------- section heads (Onyx .sec>h3 and .sh) ---------- */
.os-sec{display:flex;align-items:center;gap:10px;min-height:24px;margin:0 0 10px}
.os-sec h2,.os-sec h3{margin:0;color:${tx2};display:flex;align-items:center;gap:10px}
.os-sec .os-tag{text-transform:none;letter-spacing:0}
.os-sec__act{margin-left:auto;flex:none}
.os-sh{display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:48px;margin:0 0 8px}
.os-sh__title{margin:0;${typeCss("heading")};display:flex;align-items:center;gap:10px}
.os-sh__cnt{display:inline-grid;place-items:center;min-width:24px;height:24px;padding:0 7px;box-sizing:border-box;border-radius:12px;background:${s3};
  font-family:var(--type-badge-family);font-weight:${v("font.weight.bold")};font-size:13px;line-height:1;color:${tx1};font-variant-numeric:${v("font.numeric")}}
.os-sh__cnt.is-you{background:${acc};color:${inv}}
.os-sh__act{flex:none}

/* ---------- classes screens still name, drawn in Onyx's terms ---------- */
/* The acknowledgement row a screen builds itself (a label around a checkbox): Onyx's guard. */
.os-ack{position:relative;display:flex;gap:14px;align-items:flex-start;box-sizing:border-box;width:100%;min-height:56px;padding:14px;border-radius:${v("radius.segment")};
  background:${v("color.verdict.reviewWash")};box-shadow:inset 0 0 0 ${hair} ${warn};color:${tx1};cursor:pointer;-webkit-tap-highlight-color:transparent;${typeCss("label")};text-wrap:pretty}
.os-ack input{appearance:none;-webkit-appearance:none;display:grid;place-items:center;flex:none;width:28px;height:28px;margin:1px 0 0;border-radius:${v("radius.inner")};
  box-shadow:inset 0 0 0 2px ${warn};background:transparent;cursor:pointer;transition:background-color 120ms}
.os-ack input:checked{background:${warn}}
.os-ack input:checked::after{content:"";width:10px;height:5px;border-left:2px solid ${s0};border-bottom:2px solid ${s0};transform:translateY(-1px) rotate(-45deg)}
.os-ack input:focus-visible{outline:${v("stroke.focus")} solid ${v("color.focus")};outline-offset:${v("stroke.focusOffset")}}
.os-ack:active{transform:scale(.99)}
/* Fill patterns for screens that mark a share: solid, and Onyx's 135° hatch at 1 px every 5 px. */
.os-p-solid{background:currentColor}
.os-p-hatch{background:repeating-linear-gradient(135deg,currentColor 0 1px,transparent 1px 5px);box-shadow:inset 0 0 0 1px currentColor}
.os-p-cross{background:repeating-linear-gradient(45deg,currentColor 0 1px,transparent 1px 5px),repeating-linear-gradient(135deg,currentColor 0 1px,transparent 1px 5px);box-shadow:inset 0 0 0 1px currentColor}
.os-p-dots{background:radial-gradient(currentColor 1px,transparent 1.3px) 0 0/5px 5px;box-shadow:inset 0 0 0 1px currentColor}
.os-p-lines{background:repeating-linear-gradient(0deg,currentColor 0 1px,transparent 1px 4.5px);box-shadow:inset 0 0 0 1px currentColor}
.os-p-open{background:transparent;box-shadow:inset 0 0 0 ${v("stroke.emphasis")} currentColor}
/* A screen's own section rule: Onyx draws none. */
.os-sec__ruler{display:none}

/* ---------- card ---------- */
.os-card{box-sizing:border-box;background:${s1};border-radius:${v("radius.md")};box-shadow:${v("elevation.card")}}

/*
 * Reduced motion (profile section 8, Onyx's own rule): every animation and transition is instant,
 * presses do not scale, and only the sheet keeps its fade.
 */
@media (prefers-reduced-motion:reduce){
  *:not(.os-sheet__panel),*::before,*::after{animation-duration:.001ms!important;animation-delay:0s!important;animation-iteration-count:1!important;transition-duration:.001ms!important;transition-delay:0s!important}
  .os-sheet[open] .os-sheet__panel,.os-sheet.is-closing .os-sheet__panel{animation-name:os-fade-in;animation-duration:${fast}}
  .os-sheet.is-closing .os-sheet__panel{animation-name:os-fade-out}
  .os-pip--new{animation-name:os-fade-in}
  :is(.os-btn,.os-iconbtn,.os-chip,.os-seg button,.os-hold,.os-guard,.os-ack,.os-link,.os-setrow,.os-strip,.os-copy,.os-term):active{transform:none!important;scale:none!important}
  .os-explain[popover]:popover-open{animation-name:os-fade-in}
  .os-loader path{animation:none;opacity:1}
  .os-live--up,.os-live--down{animation:none}
}
@keyframes os-none{from{}to{}}
` + partsCss;
