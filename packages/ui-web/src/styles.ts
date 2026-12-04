/**
 * The kit stylesheet. Lifted from the reference entry (docs/design/reference.html) and rewritten
 * onto token roles: no raw colour or size except a pending role's fallback (see roles.ts) and
 * hairline geometry that belongs to the mark itself.
 *
 * Every class starts with `os-` so nothing collides with the app's utility classes.
 */
import { typeCss, v } from "./roles.ts";
import { partsCss } from "./styles-parts.ts";

const ease = v("motion.ease.out");
const fast = v("motion.fastMs");
const normal = v("motion.normalMs");

const TYPE = (["display", "title", "figure", "heading", "placard", "body", "label", "caption", "mono", "monoSmall", "tag"] as const)
  .map((r) => `.os-t-${r.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}{${typeCss(r)}}`)
  .join("\n");

export const kitCss = String.raw`
/* ---------- type roles ---------- */
${TYPE}
.os-t-display,.os-t-figure,.os-t-label,.os-t-caption,.os-t-body,.os-num{font-variant-numeric:${v("font.numeric")}}
@media (min-width:900px){
  .os-t-display{font-size:var(--type-display-size-desktop)}
  .os-t-title{font-size:var(--type-title-size-desktop, 40px)}
}
@media (max-width:380px){.os-t-display{font-size:var(--type-display-size-narrow)}}
.os-muted{color:${v("color.text.secondary")}}
.os-faint{color:${v("color.text.muted")}}
.os-sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
.os-nowrap{white-space:nowrap}

/* ---------- glyphs ---------- */
.os-glyph{display:inline-block;flex:none;width:1em;height:1em;vertical-align:-.125em}

/* ---------- buttons ---------- */
.os-btn{position:relative;box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:${v("space.2")};
  height:${v("layout.controlHeight")};padding:0 18px;margin:0;border:1px solid transparent;border-radius:${v("radius.sm")};
  ${typeCss("label")};white-space:nowrap;user-select:none;-webkit-user-select:none;cursor:pointer;
  -webkit-tap-highlight-color:transparent;touch-action:manipulation;
  transition:transform ${fast} ${ease},background-color ${fast} ${ease},border-color ${fast} ${ease},color ${fast} ${ease}}
.os-btn .os-glyph{width:18px;height:18px}
.os-btn:active:not(:disabled){transform:scale(var(--motion-press-scale))}
.os-btn:focus-visible{outline:2px solid ${v("color.focus")};outline-offset:2px}
.os-btn:disabled{opacity:.4;cursor:not-allowed}
.os-btn--primary{background:${v("color.text.primary")};color:${v("color.text.inverse")}}
.os-btn--secondary{background:${v("color.surface.raised")};color:${v("color.text.primary")};border-color:${v("color.line.strong")}}
@media (hover:hover){.os-btn--secondary:hover:not(:disabled){border-color:${v("color.text.primary")}}}
.os-btn--danger{background:${v("color.verdict.stop")};color:${v("color.text.inverse")}}
.os-btn--pass{background:${v("color.verdict.pass")};color:${v("color.text.inverse")}}
.os-btn--small{height:${v("layout.controlHeightSmall")};padding:0 14px;font-size:${v("font.size.sm")}}
.os-btn--small .os-glyph{width:16px;height:16px}
.os-btn--small::after{content:"";position:absolute;left:0;right:0;top:50%;height:44px;transform:translateY(-50%)}
.os-btn--wide{width:100%}
.os-iconbtn{position:relative;box-sizing:border-box;display:inline-grid;place-items:center;width:40px;height:40px;margin:0;padding:0;border:0;border-radius:50%;
  background:none;color:${v("color.text.secondary")};cursor:pointer;-webkit-tap-highlight-color:transparent;touch-action:manipulation;
  transition:transform ${fast} ${ease},background-color ${fast} ${ease}}
.os-iconbtn::after{content:"";position:absolute;inset:-2px}
.os-iconbtn .os-glyph{width:22px;height:22px}
.os-iconbtn:active{transform:scale(var(--motion-press-scale));background:${v("color.surface.sunken")}}
@media (hover:hover){.os-iconbtn:hover{background:${v("color.surface.sunken")};color:${v("color.text.primary")}}}
.os-iconbtn:focus-visible{outline:2px solid ${v("color.focus")};outline-offset:2px}
.os-row{display:flex;gap:${v("space.2")};align-items:stretch}
.os-row>.os-hold{flex:1}

/* ---------- hold to confirm ---------- */
.os-hold{position:relative;overflow:hidden;touch-action:none;background:${v("color.text.primary")};color:${v("color.text.inverse")};
  -webkit-touch-callout:none;transition:background-color ${fast} ${ease},opacity ${fast} ${ease}}
.os-hold:active:not(:disabled){transform:none}
.os-hold__fill{position:absolute;inset:0;transform-origin:left center;transform:scaleX(0);background:${v("color.you.base")};pointer-events:none}
.os-hold--danger{background:${v("color.verdict.stop")}}
.os-hold--danger .os-hold__fill{background:${v("color.text.primary")}}
.os-hold__label{position:relative;display:inline-flex;align-items:center;gap:${v("space.2")}}
.os-hold__label .os-glyph{width:16px;height:16px}
.os-hold.is-done{background:${v("color.verdict.pass")}}
.os-hold.is-done .os-hold__fill{opacity:0}
.os-hold:disabled{opacity:.4}

/* ---------- acknowledgement gate ---------- */
.os-gate{display:flex;flex-direction:column;gap:${v("space.3")}}
.os-ack{display:flex;gap:${v("space.3")};align-items:center;min-height:44px;cursor:pointer;${typeCss("body")};color:${v("color.text.primary")};-webkit-tap-highlight-color:transparent}
.os-ack input{appearance:none;-webkit-appearance:none;width:22px;height:22px;margin:0;flex:none;display:grid;place-items:center;cursor:pointer;
  border:1.5px solid ${v("color.verdict.stop")};border-radius:${v("radius.sm")};background:${v("color.surface.raised")};
  transition:background-color ${fast} ${ease}}
.os-ack input:checked{background:${v("color.verdict.stop")}}
.os-ack input:checked::after{content:"";width:10px;height:5px;border-left:2px solid ${v("color.text.inverse")};border-bottom:2px solid ${v("color.text.inverse")};transform:translateY(-1px) rotate(-45deg)}
.os-ack input:focus-visible{outline:2px solid ${v("color.focus")};outline-offset:2px}
.os-block{display:flex;align-items:center;justify-content:center;gap:${v("space.2")};min-height:${v("layout.controlHeight")};padding:0 ${v("space.4")};box-sizing:border-box;
  border-radius:${v("radius.sm")};background:${v("color.surface.sunken")};color:${v("color.text.primary")};${typeCss("label")};text-align:center}
.os-block .os-glyph{width:18px;height:18px;color:${v("color.verdict.stop")}}

/* ---------- tags ---------- */
.os-tag{display:inline-flex;align-items:center;gap:4px;box-sizing:border-box;height:${v("layout.tagHeight")};padding:0 7px;border-radius:${v("radius.pill")};
  ${typeCss("tag")};white-space:nowrap;flex:none}
.os-tag .os-glyph{width:11px;height:11px}
.os-tag--pass{background:${v("color.verdict.passWash")};color:${v("color.verdict.pass")}}
.os-tag--review{background:${v("color.verdict.reviewWash")};color:${v("color.verdict.review")}}
.os-tag--stop{background:${v("color.verdict.stopWash")};color:${v("color.verdict.stop")}}
.os-tag--machine{background:${v("color.machine.wash")};color:${v("color.machine.base")}}
.os-tag--you{background:${v("color.you.wash")};color:${v("color.you.base")}}
.os-tag--ink{box-shadow:inset 0 0 0 1px ${v("color.text.primary")};color:${v("color.text.primary")}}
.os-tag--muted{box-shadow:inset 0 0 0 1px ${v("color.line.strong")};color:${v("color.text.muted")}}
.os-tags{display:flex;flex-wrap:wrap;gap:6px;align-items:center}

/* check chip: a dot and a mono word, for the strip foot */
.os-chk{display:inline-flex;align-items:center;gap:5px;${typeCss("monoSmall")};color:${v("color.text.secondary")};white-space:nowrap}
.os-chk::before{content:"";width:7px;height:7px;border-radius:50%;background:${v("color.verdict.pass")};flex:none}
.os-chk--review{color:${v("color.verdict.review")}}
.os-chk--review::before{background:${v("color.verdict.review")};border-radius:1px}
.os-chk--stop{color:${v("color.verdict.stop")}}
.os-chk--stop::before{background:${v("color.verdict.stop")};border-radius:1px;transform:rotate(45deg)}
.os-chk--none::before{background:transparent;box-shadow:inset 0 0 0 1.2px ${v("color.text.muted")}}

/* source, countdown: mono chips with an outline */
.os-src{display:inline-flex;align-items:center;gap:5px;box-sizing:border-box;height:${v("layout.tagHeight")};padding:0 7px;border:1px solid ${v("color.line.subtle")};border-radius:${v("radius.pill")};
  ${typeCss("monoSmall")};line-height:1;color:${v("color.text.muted")};white-space:nowrap;flex:none}
.os-src .os-glyph{width:10px;height:10px}
.os-src--old{color:${v("color.verdict.review")};border-color:color-mix(in srgb,${v("color.verdict.review")} 45%,${v("color.line.subtle")})}
.os-src--you{color:${v("color.you.base")};border-color:color-mix(in srgb,${v("color.you.base")} 45%,${v("color.line.subtle")})}
.os-src--pass{color:${v("color.verdict.pass")};border-color:transparent;background:${v("color.verdict.passWash")}}

/* filter chip */
.os-chip{display:inline-flex;align-items:center;gap:6px;box-sizing:border-box;height:${v("layout.chipHeight")};padding:0 14px;margin:0;border-radius:${v("radius.pill")};
  border:1px solid ${v("color.line.strong")};background:${v("color.surface.raised")};color:${v("color.text.secondary")};${typeCss("label")};font-size:${v("font.size.sm")};
  white-space:nowrap;cursor:pointer;-webkit-tap-highlight-color:transparent;transition:transform ${fast} ${ease}}
.os-chip{position:relative}
.os-chip::after{content:"";position:absolute;left:0;right:0;top:-4px;bottom:-4px}
.os-chip:active{transform:scale(var(--motion-press-scale))}
.os-chip[aria-pressed="true"]{background:${v("color.text.primary")};border-color:${v("color.text.primary")};color:${v("color.text.inverse")}}
.os-chip .os-n{${typeCss("monoSmall")};color:inherit;opacity:.75}
.os-chip:focus-visible{outline:2px solid ${v("color.focus")};outline-offset:2px}
.os-chips{display:flex;gap:${v("space.2")};flex-wrap:wrap}

/* ---------- formation glyph ---------- */
.os-form{display:inline-flex;align-items:center;gap:${v("space.2")};flex:none}
.os-form svg{overflow:visible;display:block}
.os-form__cnt{${typeCss("monoSmall")};line-height:1;color:${v("color.text.secondary")};white-space:nowrap}
.os-form__cnt b{color:${v("color.text.primary")};font-weight:640}
.os-dart--approved{fill:${v("color.text.primary")}}
.os-dart--pending{fill:none;stroke:${v("color.line.strong")};stroke-width:1.3}
.os-dart--yours{fill:none;stroke:${v("color.you.base")};stroke-width:1.6}
.os-dart--rejected{fill:${v("color.verdict.stop")}}
.os-form.is-met .os-dart--approved{fill:${v("color.verdict.pass")}}
.os-form__gate{stroke:${v("color.text.muted")};stroke-width:1.2}
.os-dart--new{animation:os-dart-in ${normal} ${ease} both}
@keyframes os-dart-in{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}

/* ---------- flight strip ---------- */
.os-strip{position:relative;display:grid;grid-template-columns:${v("layout.stripEdge")} 1fr;box-sizing:border-box;overflow:hidden;color:inherit;text-decoration:none;
  background:${v("color.surface.raised")};border:1px solid ${v("color.line.subtle")};border-radius:${v("radius.sm")};box-shadow:${v("elevation.card")};
  transition:transform 180ms ${ease},box-shadow 180ms ${ease},background-color ${fast} ${ease};-webkit-tap-highlight-color:transparent}
a.os-strip,button.os-strip{cursor:pointer;text-align:left;font:inherit;width:100%;padding:0}
@media (hover:hover){a.os-strip:hover,button.os-strip:hover{transform:translateY(-1px);box-shadow:${v("elevation.lift")}}}
a.os-strip:active,button.os-strip:active{background:${v("color.surface.sunken")};transform:none}
.os-strip:focus-visible{outline:2px solid ${v("color.focus")};outline-offset:2px}
.os-strip__edge{background:${v("color.line.strong")}}
.os-strip--you .os-strip__edge{background:${v("color.you.base")}}
.os-strip--flagged .os-strip__edge{background:${v("color.verdict.stop")}}
.os-strip--ready .os-strip__edge{background:${v("color.verdict.pass")}}
.os-strip--executed .os-strip__edge{background:repeating-linear-gradient(180deg,${v("color.verdict.pass")} 0 4px,transparent 4px 7px)}
.os-strip--rejected .os-strip__edge{background:repeating-linear-gradient(180deg,${v("color.text.muted")} 0 4px,transparent 4px 7px)}
.os-strip--executed,.os-strip--rejected{background:transparent;box-shadow:none}
.os-strip--executed .os-strip__title,.os-strip--rejected .os-strip__title{color:${v("color.text.secondary")}}
.os-strip__body{padding:11px ${v("space.3")};min-width:0;container-type:inline-size}
.os-strip__top{display:flex;align-items:center;gap:${v("space.2")};min-width:0}
.os-strip__idx{${typeCss("mono")};font-weight:600;line-height:1;color:${v("color.text.primary")}}
.os-strip__top .os-t-placard{font-size:10px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:${v("color.text.secondary")}}
.os-strip__by{display:inline-flex;align-items:center;gap:4px;${typeCss("caption")};font-weight:560;color:${v("color.machine.base")};white-space:nowrap}
.os-strip__by .os-glyph{width:11px;height:11px}
.os-strip__age{margin-left:auto;${typeCss("monoSmall")};line-height:1;color:${v("color.text.muted")};white-space:nowrap}
.os-strip__title{margin:7px 0 0;${typeCss("heading")};display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.os-strip__foot{display:flex;align-items:center;gap:10px;margin-top:10px;padding-top:9px;border-top:1px dashed ${v("color.line.subtle")}}
.os-strip__amt{${typeCss("label")};white-space:nowrap}
.os-strip__chks{display:flex;gap:10px;flex-wrap:wrap;min-width:0;flex:1}
.os-strip__end{margin-left:auto;flex:none;display:flex;align-items:center}
/* narrow strips: amount and status on one row, the checks on the next */
@container (max-width:440px){
  .os-strip__foot{flex-wrap:wrap;row-gap:${v("space.2")}}
  .os-strip__chks{order:3;flex-basis:100%}
}
.os-strips{display:flex;flex-direction:column;gap:${v("space.2")}}

/* ---------- money and keys ---------- */
.os-money{white-space:nowrap;font-variant-numeric:${v("font.numeric")}}
.os-money--up{color:${v("color.pnl.up")}}
.os-money--down{color:${v("color.pnl.down")}}
.os-display{display:inline-flex;align-items:baseline;white-space:nowrap;margin:0}
.os-display__cur{color:${v("color.text.muted")};margin-right:.04em}
.os-display__cents{font-size:.5em;color:${v("color.text.muted")};letter-spacing:0;margin-left:.04em}
.os-live{border-radius:3px;padding:0 2px;margin:0 -2px}
.os-live--up{animation:os-tint-up ${v("motion.highlightMs")} ${ease} both}
.os-live--down{animation:os-tint-down ${v("motion.highlightMs")} ${ease} both}
@keyframes os-tint-up{from{color:${v("color.pnl.up")};background:${v("color.verdict.passWash")}}to{background:transparent}}
@keyframes os-tint-down{from{color:${v("color.pnl.down")};background:${v("color.verdict.stopWash")}}to{background:transparent}}
.os-key{display:inline-flex;align-items:center;gap:2px;max-width:100%;min-width:0}
.os-key__text{${typeCss("mono")};color:${v("color.text.primary")};white-space:nowrap}
.os-key--full .os-key__text{white-space:normal;overflow-wrap:anywhere;word-break:break-all}
.os-key--full{align-items:flex-start}
.os-copy{position:relative;display:inline-grid;place-items:center;width:28px;height:28px;margin:-6px -4px -6px 0;padding:0;border:0;border-radius:${v("radius.sm")};flex:none;
  background:none;color:${v("color.text.muted")};cursor:pointer;-webkit-tap-highlight-color:transparent;transition:transform ${fast} ${ease},color ${fast} ${ease}}
.os-copy::after{content:"";position:absolute;inset:-8px}
.os-copy .os-glyph{width:15px;height:15px}
.os-copy:active{transform:scale(var(--motion-press-scale))}
.os-copy.is-copied{color:${v("color.verdict.pass")}}
.os-copy:focus-visible{outline:2px solid ${v("color.focus")};outline-offset:0}

/* ---------- explain ---------- */
.os-term{display:inline;margin:0;padding:0;border:0;background:none;font:inherit;color:inherit;cursor:help;text-align:inherit;
  text-decoration:underline dotted ${v("color.text.muted")};text-decoration-thickness:1.5px;text-underline-offset:3px;-webkit-tap-highlight-color:transparent}
.os-term:focus-visible{outline:2px solid ${v("color.focus")};outline-offset:2px;border-radius:2px}
.os-term[aria-expanded="true"]{text-decoration-color:${v("color.you.base")}}
.os-explain{box-sizing:border-box;max-width:min(320px,calc(100vw - 32px));padding:${v("space.3")} 14px;margin:0;border:1px solid ${v("color.line.subtle")};border-radius:${v("radius.md")};
  background:${v("color.surface.raised")};color:${v("color.text.primary")};box-shadow:${v("elevation.lift")};${typeCss("body")};font-size:${v("font.size.sm")}}
.os-explain__head{display:block;margin-bottom:4px;${typeCss("placard")};color:${v("color.text.secondary")}}
.os-explain p{margin:0}
.os-explain p+p{margin-top:6px}
.os-explain[popover]{position:fixed;inset:auto;margin:0}
.os-explain[popover]:popover-open{animation:os-pop-in 180ms ${ease} both}
@keyframes os-pop-in{from{opacity:0;transform:scale(.96)}to{opacity:1;transform:none}}

/* ---------- table ---------- */
.os-table-wrap{overflow-x:auto;-webkit-overflow-scrolling:touch;scrollbar-width:thin}
.os-table{width:100%;border-collapse:collapse;${typeCss("body")};font-size:${v("font.size.sm")};font-variant-numeric:${v("font.numeric")}}
.os-table th{${typeCss("placard")};font-size:10.5px;color:${v("color.text.muted")};text-align:left;padding:0 10px 9px 0;border-bottom:1px solid ${v("color.line.strong")};white-space:nowrap}
.os-table td{padding:${v("space.3")} 10px ${v("space.3")} 0;border-bottom:1px solid ${v("color.line.subtle")};vertical-align:top}
.os-table th:last-child,.os-table td:last-child{padding-right:0}
.os-table .os-end{text-align:right}
.os-table td.os-end{white-space:nowrap}
.os-table td.os-mono{${typeCss("mono")};white-space:nowrap}
.os-table td small{display:block;margin-top:2px;${typeCss("monoSmall")};color:${v("color.text.muted")}}
.os-table tr:last-child td{border-bottom:0}
.os-table tr.is-best{background:linear-gradient(90deg,${v("color.machine.wash")},transparent 85%)}
.os-table tr.is-best td:first-child{box-shadow:inset 3px 0 0 ${v("color.machine.base")};padding-left:10px}

/* ---------- sheet ---------- */
.os-sheet{box-sizing:border-box;margin:0;padding:0;border:0;color:${v("color.text.primary")};background:transparent;max-width:none;max-height:none;overflow:visible}
.os-sheet::backdrop{background:color-mix(in srgb,${v("color.text.primary")} 34%,transparent)}
.os-sheet[open]{position:fixed;inset:auto 0 0 0;width:100%}
.os-sheet__panel{box-sizing:border-box;max-height:92dvh;overflow:auto;overscroll-behavior:contain;padding:${v("space.2")} ${v("layout.gutter")} calc(${v("space.4")} + env(safe-area-inset-bottom));
  background:${v("color.surface.raised")};border-radius:${v("radius.lg")} ${v("radius.lg")} 0 0;box-shadow:${v("elevation.lift")}}
.os-sheet__grab{display:block;width:100%;height:20px;margin:-4px 0 2px;padding:0;border:0;background:none;cursor:grab;touch-action:none}
.os-sheet__grab::before{content:"";display:block;width:36px;height:4px;margin:0 auto;border-radius:2px;background:${v("color.line.strong")}}
.os-sheet__head{display:flex;align-items:center;gap:${v("space.2")};min-height:44px}
.os-sheet__head .os-t-placard{color:${v("color.text.primary")}}
.os-sheet__meta{${typeCss("mono")};color:${v("color.text.muted")}}
.os-sheet__close{margin-left:auto;margin-right:-8px}
.os-sheet__title{margin:4px 0 0;${typeCss("heading")};font-size:19px}
.os-sheet__body{margin-top:${v("space.3")}}
.os-sheet[open] .os-sheet__panel{animation:os-fade-in calc(${v("motion.sheetMs")} - 120ms) ${ease} both,os-rise ${v("motion.sheetMs")} ${ease} 40ms both}
.os-sheet[open]::backdrop{animation:os-fade-in calc(${v("motion.sheetMs")} - 80ms) ${ease} both}
.os-sheet.is-settled .os-sheet__panel{animation:none}
.os-sheet.is-closing .os-sheet__panel{animation:os-fade-out calc(${v("motion.exitMs")} - 40ms) ${ease} 40ms both,os-sink ${v("motion.exitMs")} ${ease} both}
.os-sheet.is-closing::backdrop{animation:os-fade-out ${v("motion.exitMs")} ${ease} both}
.os-sheet.is-dragging .os-sheet__panel{animation:none;transition:none}
@keyframes os-fade-in{from{opacity:0}to{opacity:1}}
@keyframes os-fade-out{from{opacity:1}to{opacity:0}}
@keyframes os-rise{from{transform:translateY(24px)}to{transform:none}}
@keyframes os-sink{from{transform:none}to{transform:translateY(12px)}}
@media (min-width:900px){
  .os-sheet[open]{inset:0;margin:auto;width:${v("layout.dialogWidth")};height:fit-content}
  .os-sheet__panel{max-height:88dvh;padding:18px 22px 20px;border-radius:${v("radius.lg")}}
  .os-sheet__grab{display:none}
  .os-sheet[open] .os-sheet__panel{animation:os-fade-in calc(${v("motion.sheetMs")} - 120ms) ${ease} both,os-scale-in ${v("motion.sheetMs")} ${ease} 40ms both}
  .os-sheet.is-closing .os-sheet__panel{animation:os-fade-out calc(${v("motion.exitMs")} - 40ms) ${ease} 40ms both,os-scale-out ${v("motion.exitMs")} ${ease} both}
}
@keyframes os-scale-in{from{transform:scale(.96)}to{transform:none}}
@keyframes os-scale-out{from{transform:none}to{transform:scale(.97)}}
/* the same panel drawn in place, for the kit page */
.os-sheet__panel--inline{border-radius:${v("radius.lg")};border:1px solid ${v("color.line.subtle")}}
@media (min-width:900px){.os-sheet__panel--inline{padding:18px 22px 20px}}

/* ---------- sparkline ---------- */
.os-spark{position:relative;color:${v("color.text.primary")}}
.os-spark svg{display:block;width:100%;overflow:visible}
.os-spark--pass{color:${v("color.verdict.pass")}}
.os-spark--stop{color:${v("color.verdict.stop")}}
.os-spark__axis{display:flex;justify-content:space-between;gap:${v("space.2")};margin-top:6px;${typeCss("monoSmall")};line-height:1;color:${v("color.text.muted")}}

/* ---------- bars ---------- */
.os-p-solid{background:currentColor}
.os-p-hatch{background:repeating-linear-gradient(135deg,currentColor 0 1.6px,transparent 1.6px 5px);box-shadow:inset 0 0 0 1.2px currentColor}
.os-p-cross{background:repeating-linear-gradient(45deg,currentColor 0 1.1px,transparent 1.1px 5px),repeating-linear-gradient(135deg,currentColor 0 1.1px,transparent 1.1px 5px);box-shadow:inset 0 0 0 1.2px currentColor}
.os-p-dots{background:radial-gradient(currentColor 1.05px,transparent 1.35px) 0 0/5px 5px;box-shadow:inset 0 0 0 1.2px currentColor}
.os-p-lines{background:repeating-linear-gradient(0deg,currentColor 0 1.2px,transparent 1.2px 4.5px);box-shadow:inset 0 0 0 1.2px currentColor}
.os-p-open{background:transparent;box-shadow:inset 0 0 0 1.4px currentColor}
.os-alloc{display:flex;gap:2px;height:30px;color:${v("color.text.primary")}}
.os-alloc i{display:block;height:100%;min-width:3px;border-radius:2px}
.os-legend{display:grid;grid-template-columns:1fr 1fr;gap:7px ${v("space.4")};margin:${v("space.3")} 0 0;padding:0;list-style:none;${typeCss("body")};font-size:13px}
.os-legend li{display:flex;align-items:center;gap:${v("space.2")};min-width:0}
.os-legend .os-legend__name{flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.os-legend .os-legend__pct{${typeCss("monoSmall")};color:${v("color.text.muted")};white-space:nowrap}
.os-sw{width:12px;height:12px;border-radius:2px;flex:none;display:inline-block;color:${v("color.text.primary")}}
@media (min-width:900px){.os-legend{grid-template-columns:repeat(3,1fr)}}
@media (max-width:340px){.os-legend{grid-template-columns:1fr}}
.os-meters{display:grid;gap:10px;margin:0;padding:0;list-style:none}
.os-meter{display:grid;grid-template-columns:minmax(52px,auto) 1fr auto;align-items:center;gap:10px;${typeCss("body")};font-size:13px;color:${v("color.text.secondary")}}
.os-meter__track{position:relative;height:14px;background:${v("color.surface.inset")};border:1px solid ${v("color.line.strong")};border-radius:2px;overflow:hidden}
.os-meter__track i{position:absolute;left:0;top:0;bottom:0;color:${v("color.text.primary")}}
.os-meter__track i.os-meter__mark{width:0;border-left:2px solid ${v("color.machine.base")};background:none;box-shadow:none;top:-1px;bottom:-1px}
.os-meter__val{${typeCss("mono")};line-height:1;color:${v("color.text.primary")};white-space:nowrap}
.os-gauge{display:flex;align-items:center;gap:${v("space.2")}}
.os-gauge__track{position:relative;flex:1;min-width:64px;height:6px;border-radius:1px;background:${v("color.surface.inset")};overflow:hidden}
.os-gauge__track i{position:absolute;top:0;bottom:0;left:0;background:${v("color.text.primary")}}
.os-gauge--pass .os-gauge__track i.os-gauge__now{background:${v("color.verdict.pass")}}
.os-gauge--review .os-gauge__track i.os-gauge__now{background:${v("color.verdict.review")}}
.os-gauge--stop .os-gauge__track i.os-gauge__now{background:${v("color.verdict.stop")}}
.os-gauge__track i.os-gauge__diff{background:repeating-linear-gradient(135deg,${v("color.text.muted")} 0 1.5px,transparent 1.5px 4px);box-shadow:inset 0 0 0 1px ${v("color.text.muted")}}
.os-gauge__track i.os-gauge__diff.is-up{background:repeating-linear-gradient(135deg,${v("color.verdict.pass")} 0 1.5px,transparent 1.5px 4px);box-shadow:inset 0 0 0 1px ${v("color.verdict.pass")}}
.os-gauge__val{${typeCss("monoSmall")};line-height:1;color:${v("color.text.secondary")};white-space:nowrap}

/* ---------- section head ---------- */
.os-sec{display:flex;align-items:center;gap:10px;margin:0 0 ${v("space.3")}}
.os-sec__no{${typeCss("monoSmall")};font-size:10px;line-height:1;color:${v("color.text.muted")}}
.os-sec h2{margin:0;white-space:nowrap;color:${v("color.text.secondary")}}
.os-sec__ruler{flex:1;height:7px;background:linear-gradient(${v("color.line.subtle")},${v("color.line.subtle")}) left 50%/100% 1px no-repeat,
  repeating-linear-gradient(90deg,${v("color.line.tick")} 0 1px,transparent 1px 8px) left center/100% 7px no-repeat}
.os-sec__act{flex:none}

/* ---------- card ---------- */
.os-card{box-sizing:border-box;background:${v("color.surface.raised")};border:1px solid ${v("color.line.subtle")};border-radius:${v("radius.md")};box-shadow:${v("elevation.card")}}

@media (prefers-reduced-motion:reduce){
  .os-sheet[open] .os-sheet__panel,.os-sheet.is-closing .os-sheet__panel{animation-name:os-fade-in,os-none}
  .os-sheet.is-closing .os-sheet__panel{animation-name:os-fade-out,os-none}
  .os-dart--new{animation-name:os-fade-in}
  .os-btn:active:not(:disabled),.os-iconbtn:active,.os-chip:active,.os-copy:active{transform:none}
  .os-explain[popover]:popover-open{animation-name:os-fade-in}
}
@keyframes os-none{from{}to{}}
` + partsCss;
