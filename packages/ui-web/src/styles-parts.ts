/**
 * Styles for the parts lifted from the screens' bridges, in Onyx's anatomy: key-value rows (`.kv`,
 * `.kvl`), status block, result head and seal (`.seal`), signature row, sign steps (`.step`), the
 * tape and range (`.sld`), venue cards, the action bar (`.actionbar`), toast, skeleton, empty state
 * (`.empty`), banners (`.banner`) and setting rows (`.setrow`). Token roles through `v()`; own
 * variables start with `--os-`.
 */
import { tokens } from "@opensquadron/ui-tokens";
import { typeCss, v } from "./roles.ts";

const ease = v("motion.ease.out");
const fast = v("motion.fastMs");
const normal = v("motion.normalMs");
const hair = v("stroke.hairline");
const tablet = `(min-width:${tokens.layout.tabletMin}px)`;
const desk = `(min-width:${tokens.layout.desktopMin}px)`;

const s0 = v("color.surface.base");
const s1 = v("color.surface.raised");
const s2 = v("color.surface.field");
const s3 = v("color.surface.inset");
const tx1 = v("color.text.primary");
const tx2 = v("color.text.secondary");
const tx3 = v("color.text.muted");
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
const negF = v("color.stop.base");

export const partsCss = String.raw`
/* ---------- key-value rows (Onyx .kv) ---------- */
.os-kv{display:grid;grid-template-columns:auto minmax(0,1fr);gap:10px 16px;margin:0;align-items:baseline;color:${tx1}}
.os-kv dt{font-family:var(--type-body-family);font-size:14px;line-height:1.4;color:${tx2};min-width:0}
.os-kv dd{margin:0;text-align:right;font-family:var(--type-label-family);font-weight:${v("font.weight.semibold")};font-size:15px;line-height:1.4;font-variant-numeric:${v("font.numeric")};white-space:nowrap}
.os-kv dd.os-faint{color:${tx2};font-weight:${v("font.weight.regular")}}
.os-kvl>div{display:flex;justify-content:space-between;align-items:center;gap:12px;min-height:56px;padding:14px 16px;box-sizing:border-box}
.os-kvl>div+div{box-shadow:inset 0 1px 0 ${line}}
.os-kvl dt,.os-kvl .os-kvl__k{${typeCss("body")};font-size:15px;line-height:1.3;color:${tx2}}
.os-kvl dd,.os-kvl .os-kvl__v{margin:0;${typeCss("label")};text-align:right;font-variant-numeric:${v("font.numeric")}}

/* ---------- status block ---------- */
.os-block--plain{color:${tx2}}
.os-block--plain .os-glyph{color:${tx2}}
.os-block--wrap{padding:12px 16px;text-wrap:balance}
.os-block .os-loader{color:${acc}}

/* ---------- result head and seal (Onyx .seal) ---------- */
.os-res{display:flex;align-items:center;gap:12px;animation:os-fade-in ${normal} ${ease} both}
.os-res__icon{display:grid;place-items:center;width:${v("layout.iconButton")};height:${v("layout.iconButton")};border-radius:${v("radius.pill")};flex:none;
  background:${posF};color:${s0}}
.os-res__icon .os-glyph{width:${v("layout.iconSmall")};height:${v("layout.iconSmall")}}
.os-res--stop .os-res__icon{background:${negF}}
.os-res__text{display:flex;flex-direction:column;gap:4px;min-width:0}
.os-res__word{margin:0;color:${tx1}}
.os-seal{display:grid;justify-items:center;gap:10px;padding:8px 0 0;text-align:center}
.os-seal__disc{display:grid;place-items:center;width:96px;height:96px;border-radius:50%;background:${accSoft};box-shadow:inset 0 0 0 ${v("stroke.emphasis")} ${v("color.you.line")}}
.os-seal--stop .os-seal__disc{background:${v("color.verdict.stopWash")};box-shadow:inset 0 0 0 ${v("stroke.emphasis")} ${neg}}
.os-seal--in .os-seal__disc{animation:os-stamp ${v("motion.stampMs")} ${ease} both}
.os-seal__word{margin:0;${typeCss("heading")}}
.os-seal__hint{${typeCss("caption")};color:${tx2}}
.os-seal__more{display:inline-flex;align-items:center;gap:6px;${typeCss("caption")};color:${tx2}}

/* ---------- signature row and text links (Onyx .lnk) ---------- */
.os-sig{display:flex;align-items:center;gap:8px;box-sizing:border-box;min-height:48px;padding:4px 4px 4px 12px;
  border-radius:${v("radius.sm")};background:${s1};box-shadow:${v("elevation.card")}}
.os-sig__text{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;${typeCss("mono")};color:${tx2}}
.os-link{position:relative;display:inline-flex;align-items:center;justify-content:center;gap:4px;box-sizing:border-box;min-height:48px;padding:0 4px;margin:0;
  border:0;border-radius:${v("radius.tag")};background:none;color:${acc};font-family:var(--type-button-family);font-weight:${v("font.weight.bold")};font-size:15px;line-height:1;
  text-decoration:none;white-space:nowrap;cursor:pointer;-webkit-tap-highlight-color:transparent;touch-action:manipulation;transition:opacity ${fast}}
.os-link .os-glyph{width:18px;height:18px}
.os-link:active{opacity:.7}
.os-link:focus-visible{outline:${v("stroke.focus")} solid ${v("color.focus")};outline-offset:0}
.os-link.is-copied,.os-link.is-copied .os-glyph{color:${pos}}

/* ---------- key line (Onyx .signl) ---------- */
.os-keyline{display:flex;align-items:center;gap:8px;margin-top:10px;${typeCss("caption")};color:${tx2};white-space:nowrap}
.os-keyline .os-key__text{font-size:12.5px}
.os-keyline .os-glyph{width:18px;height:18px}

/* ---------- sign and settlement steps (Onyx .step) ---------- */
.os-steps{display:flex;flex-direction:column;margin-top:4px}
.os-step{display:grid;grid-template-columns:28px minmax(0,1fr) auto;column-gap:12px;align-items:center;min-height:48px;padding:6px 0}
.os-step__mark{display:grid;place-items:center;box-sizing:border-box;width:28px;height:28px;border-radius:50%;box-shadow:inset 0 0 0 ${v("stroke.emphasis")} ${line3};
  color:${tx2};font-family:var(--type-badge-family);font-weight:${v("font.weight.bold")};font-size:12px;line-height:1;transition:background-color 200ms,color 200ms}
.os-step__mark .os-glyph{width:16px;height:16px}
.os-step__mark .os-loader{width:16px;height:16px}
.os-step--now .os-step__mark{box-shadow:none;background:${accSoft};color:${acc}}
.os-step--done .os-step__mark{box-shadow:none;background:${posF};color:${s0}}
.os-step--stop .os-step__mark{box-shadow:none;background:${negF};color:${s0}}
.os-step__word{font-family:var(--type-label-family);font-weight:${v("font.weight.semibold")};font-size:15px;line-height:1.3;color:${tx2};white-space:nowrap}
.os-step--now .os-step__word,.os-step--done .os-step__word,.os-step--stop .os-step__word{color:${tx1}}
.os-step__end{${typeCss("caption")};line-height:1.3;color:${tx2};white-space:nowrap;font-variant-numeric:${v("font.numeric")}}
.os-step__detail{grid-column:2/-1;margin-top:-6px;${typeCss("caption")};line-height:1.35;color:${tx2};overflow-wrap:anywhere}
.os-step__detail .os-key__text{font-size:12px}

/* ---------- hold tones: pass (execute) and outline stop (cancel) ---------- */
.os-hold--pass .os-hold__fill{background:${posF}}
.os-hold--outline-stop:not(.is-done){box-shadow:inset 0 0 0 ${hair} ${neg}}
.os-hold--outline-stop:not(.is-done) .os-hold__label{color:${neg}}
.os-hold--outline-stop .os-hold__fill{background:${negF}}
.os-hold--outline-stop .os-hold__label--on{color:${v("color.text.inverse")}}

/* ---------- the ratio tape (Onyx .sld) ---------- */
.os-tapebox{display:flex;flex-direction:column}
.os-tape{position:relative;height:${v("layout.touchTarget")};margin:12px 0 4px}
.os-tape__track{position:absolute;left:0;right:0;top:calc(50% - 4px);height:8px;box-sizing:border-box;border-radius:2px;background:${s3};overflow:hidden}
.os-tape__fill{position:absolute;left:0;top:0;bottom:0;background:${acc};border-radius:2px}
.os-tape__ticks{position:absolute;left:0;right:0;top:calc(50% + 8px);height:6px;
  background:repeating-linear-gradient(90deg,${line3} 0 ${hair},transparent ${hair} 10%)}
.os-tape__ticks::after{content:"";position:absolute;right:0;top:0;bottom:0;border-right:${hair} solid ${line3}}
.os-tape__mk{position:absolute;top:calc(50% - 14px);width:28px;height:28px;margin-left:-14px;box-sizing:border-box;border-radius:50%;
  background:${s2};box-shadow:0 0 0 ${v("stroke.focus")} ${acc},${v("elevation.toast")};pointer-events:none}
.os-tape:has(input:focus-visible) .os-tape__mk{box-shadow:0 0 0 ${v("stroke.focus")} ${acc},0 0 0 calc(${v("stroke.focus")} * 3) ${accSoft}}
.os-tape.is-settling .os-tape__mk,.os-tape.is-settling .os-tape__fill{transition:left ${fast} ${ease},width ${fast} ${ease}}
.os-tape input{position:absolute;inset:0;width:100%;height:100%;margin:0;opacity:0;cursor:ew-resize;touch-action:none}
.os-tape input:disabled{cursor:default}
.os-tape__scale{display:flex;justify-content:space-between;${typeCss("caption")};font-size:12px;line-height:1;color:${tx2}}

/* ---------- range ---------- */
.os-range{display:block;width:100%;height:${v("layout.touchTarget")};margin:0;accent-color:${acc};cursor:pointer}
.os-range:disabled{cursor:default;opacity:.42}

/* ---------- venue cards (Onyx .vrow) ---------- */
.os-vcs{padding:0;overflow:hidden}
.os-vc{display:flex;flex-direction:column;gap:8px;padding:14px 16px}
.os-vc+.os-vc{box-shadow:inset 0 1px 0 ${line}}
.os-vc.is-best{background:${accSoft}}
.os-vc__top{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px 12px;min-width:0}
.os-vc__name{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
.os-vc__name b{white-space:nowrap;color:${tx1}}
.os-vc__facts{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px}
.os-vc__facts div{display:flex;flex-direction:column;gap:4px;min-width:0}
.os-vc__facts .os-t-placard{color:${tx2}}
.os-vc__facts b{white-space:nowrap;color:${tx1};font-family:var(--type-label-family);font-weight:${v("font.weight.semibold")};font-size:15px;font-variant-numeric:${v("font.numeric")}}
.os-vc__facts b.os-vc__cost{color:${neg}}
.os-vc__note{color:${tx3}}
.os-vc.is-off,.os-vc.is-off .os-vc__note{color:${tx3}}
.os-vc.is-off b{color:${tx2}}

/* ---------- action bar (Onyx .actionbar) ---------- */
.os-dock{position:sticky;bottom:var(--os-dock-lift, 0px);z-index:5;box-sizing:border-box;margin:20px calc(-1 * ${v("layout.gutter")}) 0;
  padding:12px ${v("layout.gutter")} calc(12px + env(safe-area-inset-bottom));background:${s0};box-shadow:0 -1px 0 ${line}}
.os-dock--inline{position:relative;bottom:auto;margin-top:0}
.os-dock__row{display:flex;gap:12px;align-items:stretch}
.os-dock__row>.os-btn{flex:none;min-width:0;padding-inline:14px}
.os-dock__row>.os-btn--secondary{min-width:104px}
.os-dock__row>.os-btn--primary,.os-dock__row>.os-btn--danger,.os-dock__row>.os-btn--pass,.os-dock__row>.os-hold,.os-dock__row>.os-block{flex:1}
/* with a summary, the summary takes the free width and the verb keeps its own */
.os-dock__sum~.os-btn{flex:none}
.os-dock .os-guard{margin-bottom:12px}
.os-dock__sum{flex:1;min-width:0;min-height:48px;margin:0;padding:0;border:0;background:none;color:${tx1};text-align:left;cursor:pointer;
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-variant-numeric:${v("font.numeric")};-webkit-tap-highlight-color:transparent}
.os-dock__sum:focus-visible{outline:${v("stroke.focus")} solid ${v("color.focus")};outline-offset:2px;border-radius:${v("radius.tag")}}
@media ${desk}{
  .os-dock{bottom:var(--os-dock-lift, 0px);margin:20px 0 0;padding:14px 0}
  .os-dock--inline{bottom:auto;margin:0;padding:0;box-shadow:none}
}
@media (max-width:${tokens.layout.narrowMax}px){.os-dock__row{gap:8px}.os-dock__row>.os-btn--secondary{min-width:84px}}

/* ---------- toast (Onyx .toast) ---------- */
.os-toast{position:fixed;left:50%;bottom:calc(${v("layout.tabbarHeight")} + 20px + env(safe-area-inset-bottom));z-index:80;transform:translateX(-50%);
  display:flex;align-items:center;gap:8px;box-sizing:border-box;min-height:48px;max-width:calc(100vw - 2 * ${v("layout.gutter")});padding:0 16px;
  border-radius:${v("radius.toast")};background:${tx1};color:${s0};box-shadow:${v("elevation.toast")};white-space:nowrap;
  font-family:var(--type-button-family);font-weight:${v("font.weight.bold")};font-size:15px;line-height:1;
  animation:os-fade-in ${fast} linear both,os-toast-rise ${v("motion.toastMs")} ${ease} both}
.os-toast>span{min-width:0;overflow:hidden;text-overflow:ellipsis}
.os-toast .os-glyph{width:18px;height:18px}
.os-toast.is-leaving{animation:os-fade-out ${v("motion.exitMs")} linear both}
.os-toast--inline{position:relative;left:auto;bottom:auto;transform:none;display:inline-flex;animation:none}
@keyframes os-toast-rise{from{translate:0 8px}to{translate:0 0}}
@media ${tablet}{.os-toast{bottom:calc(32px + env(safe-area-inset-bottom))}.os-toast--inline{bottom:auto}}

/* ---------- skeleton ---------- */
.os-sk{color:transparent !important;background:${s3};border-radius:${v("radius.tag")};text-decoration:none !important;user-select:none;-webkit-user-select:none}
.os-sk *{visibility:hidden}
.os-sk--line,.os-sk--block,.os-sk--strip{display:block}
.os-sk--line{height:var(--type-heading-size);margin:4px 0}
.os-sk--block{height:${v("layout.controlHeight")}}
.os-sk--strip{height:calc(${v("layout.controlHeight")} * 2)}
.os-skeleton{pointer-events:none}
.os-skeleton :is(.os-strip__idx,.os-strip__title,.os-strip__amt,.os-strip__age,.os-t-placard,.os-tag,.os-src,.os-chk,.os-form__cnt,.os-key__text,.os-money,.os-display,.os-kv dd,.os-gauge__val,.os-vc__facts b,.os-vc__name b,.os-meter__val){
  color:transparent !important;background:${s3};border-radius:${v("radius.tag")};box-shadow:none;border-color:transparent;outline:0}
.os-skeleton :is(.os-strip__idx,.os-strip__title,.os-strip__amt,.os-strip__age,.os-t-placard,.os-tag,.os-src,.os-chk,.os-form__cnt,.os-key__text,.os-money,.os-display,.os-kv dd,.os-gauge__val,.os-vc__facts b,.os-vc__name b,.os-meter__val) *{color:transparent !important;visibility:hidden}
.os-skeleton :is(.os-glyph,.os-copy,.os-pips,.os-gauge__now){visibility:hidden}
.os-skeleton .os-btn{color:transparent;background:${s3};box-shadow:none;opacity:1}

/* ---------- empty state (Onyx .empty) ---------- */
.os-empty{display:grid;justify-items:center;gap:8px;padding:40px 24px;text-align:center}
.os-empty__art{margin-bottom:8px}
.os-empty__title{margin:0;${typeCss("heading")}}
.os-empty__text{margin:0;max-width:34ch;color:${tx2};text-wrap:pretty}
.os-empty__act{margin-top:8px}

/* ---------- banners (Onyx .banner) ---------- */
.os-banner{display:grid;grid-template-columns:24px 1fr;gap:12px;padding:14px 16px;border-radius:${v("radius.segment")};background:${s1};box-shadow:${v("elevation.card")}}
.os-banner>.os-glyph{width:24px;height:24px;color:${tx2}}
.os-banner--stop{background:${v("color.verdict.stopWash")};box-shadow:inset 0 0 0 ${hair} ${neg}}
.os-banner--stop>.os-glyph{color:${neg}}
.os-banner--review{background:${v("color.verdict.reviewWash")};box-shadow:inset 0 0 0 ${hair} ${warn}}
.os-banner--review>.os-glyph{color:${warn}}
.os-banner--pass{background:${v("color.verdict.passWash")};box-shadow:none}
.os-banner--pass>.os-glyph{color:${pos}}
.os-banner__title{margin:0;font-family:var(--type-label-family);font-weight:${v("font.weight.bold")};font-size:15px;line-height:1.3}
.os-banner__text{margin:2px 0 0;font-family:var(--type-body-family);font-size:14px;line-height:1.45;color:${tx1};text-wrap:pretty}

/* ---------- setting rows (Onyx .setrow) ---------- */
.os-setrow{display:grid;grid-template-columns:auto minmax(0,1fr) auto;gap:14px;align-items:center;box-sizing:border-box;width:100%;min-height:64px;padding:12px 16px;margin:0;
  border:0;background:none;color:inherit;font:inherit;text-align:left;text-decoration:none;-webkit-tap-highlight-color:transparent;transition:background-color ${fast} ${ease}}
a.os-setrow,button.os-setrow{cursor:pointer}
a.os-setrow:active,button.os-setrow:active{background:${pressed}}
@media (hover:hover) and (pointer:fine){a.os-setrow:hover,button.os-setrow:hover{background:${pressed}}}
.os-setrow:focus-visible{outline:${v("stroke.focus")} solid ${v("color.focus")};outline-offset:-2px}
.os-setrow__ico{display:grid;place-items:center;width:24px;height:24px;color:${tx2};flex:none}
.os-setrow__ico .os-glyph{width:24px;height:24px}
.os-setrow__l{display:block;font-family:var(--type-label-family);font-weight:${v("font.weight.semibold")};font-size:16px;line-height:1.3}
.os-setrow__d{display:block;margin-top:2px;${typeCss("caption")};color:${tx2}}
.os-setrow__r{display:flex;align-items:center;gap:8px;font-family:var(--type-label-family);font-weight:${v("font.weight.semibold")};font-size:15px;line-height:1.2;color:${tx2};white-space:nowrap}
.os-setrow__r .os-glyph{width:18px;height:18px}
.os-setrows>*+*{box-shadow:inset 0 1px 0 ${line}}

/* ---------- detail column ---------- */
.os-detail{box-sizing:border-box;width:100%;max-width:${v("layout.detailMax")};margin-inline:auto}

@media (prefers-reduced-motion:reduce){
  .os-res{animation-duration:${fast}}
  .os-seal--in .os-seal__disc{animation-name:os-fade-in}
  .os-toast{animation:os-fade-in ${fast} linear both}
  .os-link:active,a.os-setrow:active,button.os-setrow:active{transform:none}
  .os-tape.is-settling .os-tape__mk,.os-tape.is-settling .os-tape__fill{transition:none}
}
`;
