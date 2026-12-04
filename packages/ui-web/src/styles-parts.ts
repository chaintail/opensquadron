/**
 * Styles for the parts lifted from the screens' bridges (KIT-2). Appended after the first kit
 * stylesheet and scoped to new classes only, so every existing part draws exactly as before.
 * Token roles only, through `v()`; own variables start with `--os-`.
 */
import { typeCss, v } from "./roles.ts";

const ease = v("motion.ease.out");
const fast = v("motion.fastMs");
const normal = v("motion.normalMs");
const hair = v("stroke.hairline");
const desk = "(min-width:900px)";

export const partsCss = String.raw`
/* ---------- key-value rows ---------- */
.os-kv{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:${v("space.2")} ${v("space.4")};margin:0;align-items:baseline;color:${v("color.text.primary")}}
.os-kv dt{color:${v("color.text.secondary")};min-width:0}
.os-kv dd{margin:0;text-align:right;font-weight:${v("font.weight.medium")};font-variant-numeric:${v("font.numeric")};white-space:nowrap}
.os-kv dd.os-faint{color:${v("color.text.muted")};font-weight:${v("font.weight.regular")}}

/* ---------- status block (the plain tone of .os-block) ---------- */
.os-block--plain{color:${v("color.text.secondary")}}
.os-block--plain .os-glyph{color:${v("color.text.secondary")}}
.os-block--wrap{padding:${v("space.3")} ${v("space.4")};text-wrap:balance}

/* ---------- result head ---------- */
.os-res{display:flex;align-items:center;gap:${v("space.3")};animation:os-fade-in ${normal} ${ease} both}
.os-res__icon{display:grid;place-items:center;width:${v("layout.iconButton")};height:${v("layout.iconButton")};border-radius:${v("radius.pill")};flex:none;
  background:${v("color.verdict.pass")};color:${v("color.text.inverse")}}
.os-res__icon .os-glyph{width:${v("layout.iconSmall")};height:${v("layout.iconSmall")}}
.os-res--stop .os-res__icon{background:${v("color.verdict.stop")}}
.os-res__text{display:flex;flex-direction:column;gap:${v("space.1")};min-width:0}
.os-res__word{margin:0;color:${v("color.text.primary")}}

/* ---------- signature row and text links ---------- */
.os-sig{display:flex;align-items:center;gap:${v("space.2")};box-sizing:border-box;min-height:${v("layout.touchTargetIos")};padding:${v("space.1")} ${v("space.1")} ${v("space.1")} ${v("space.3")};
  border:${hair} solid ${v("color.line.subtle")};border-radius:${v("radius.sm")};background:${v("color.surface.base")}}
.os-sig__text{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;${typeCss("mono")};color:${v("color.text.primary")}}
.os-link{position:relative;display:inline-flex;align-items:center;justify-content:center;gap:${v("space.1")};box-sizing:border-box;min-height:${v("layout.touchTargetIos")};padding:0 ${v("space.2")};margin:0;
  border:0;border-radius:${v("radius.sm")};background:none;color:${v("color.text.primary")};text-decoration:none;white-space:nowrap;cursor:pointer;
  -webkit-tap-highlight-color:transparent;touch-action:manipulation;transition:transform ${fast} ${ease},color ${fast} ${ease}}
.os-link .os-glyph{width:15px;height:15px;color:${v("color.text.muted")}}
.os-link:active{transform:scale(var(--motion-press-scale))}
.os-link:focus-visible{outline:${v("stroke.focus")} solid ${v("color.focus")};outline-offset:0}
.os-link.is-copied,.os-link.is-copied .os-glyph{color:${v("color.verdict.pass")}}

/* ---------- key line ---------- */
.os-keyline{display:flex;align-items:center;justify-content:center;gap:${v("space.1")};color:${v("color.text.muted")};white-space:nowrap;text-align:center}
.os-keyline .os-glyph{width:${v("space.3")};height:${v("space.3")}}

/* ---------- settlement steps ---------- */
.os-steps{display:flex;flex-direction:column;border-top:${hair} solid ${v("color.line.subtle")}}
.os-step{display:grid;grid-template-columns:${v("layout.icon")} minmax(0,1fr) auto;column-gap:${v("space.3")};row-gap:${v("space.1")};align-items:center;
  padding:${v("space.3")} 0;border-bottom:${hair} dashed ${v("color.line.subtle")}}
.os-step__mark{display:grid;place-items:center;box-sizing:border-box;width:${v("layout.icon")};height:${v("layout.icon")};border-radius:${v("radius.pill")};
  border:${v("stroke.emphasis")} solid ${v("color.text.muted")};color:${v("color.text.inverse")}}
.os-step__mark .os-glyph{width:${v("space.3")};height:${v("space.3")}}
.os-step--done .os-step__mark{background:${v("color.verdict.pass")};border-color:${v("color.verdict.pass")}}
.os-step--stop .os-step__mark{background:${v("color.verdict.stop")};border-color:${v("color.verdict.stop")}}
.os-step--now .os-step__mark{border-color:${v("color.you.base")};border-width:${v("stroke.focus")}}
.os-step__word{white-space:nowrap;color:${v("color.text.primary")}}
.os-step--todo .os-step__word{color:${v("color.text.muted")}}
.os-step__end{color:${v("color.text.muted")};white-space:nowrap}
.os-step__detail{grid-column:2/-1;color:${v("color.text.muted")};overflow-wrap:anywhere}

/* ---------- sending dots: one shared clock, so every set pulses in phase ---------- */
.os-dots{display:inline-flex;align-items:center;gap:${v("space.1")}}
.os-dots i{display:block;width:${v("space.2")};height:${v("space.2")};border-radius:${v("radius.pill")};background:${v("color.you.base")};opacity:.25}
@media (prefers-reduced-motion:no-preference){
  .os-dots i{animation:os-dot calc(${normal} * 4) linear infinite;animation-delay:calc(var(--os-epoch, 0ms) + var(--os-k, 0) * ${normal})}
}
@keyframes os-dot{0%,60%,100%{opacity:.25}30%{opacity:1}}

/* ---------- hold tones: pass (execute) and outline stop (cancel) ---------- */
.os-hold--pass{background:${v("color.verdict.pass")}}
.os-hold--outline-stop:not(.is-done){background:${v("color.surface.raised")};color:${v("color.verdict.stop")};border-color:${v("color.verdict.stop")}}
.os-hold--outline-stop .os-hold__fill{background:${v("color.verdict.stopWash")}}

/* ---------- flight strip: the selected strip ---------- */
.os-strip.is-selected,.os-strip.is-selected:hover{border-color:${v("color.text.primary")};box-shadow:0 0 0 ${hair} ${v("color.text.primary")},${v("elevation.lift")}}

/* ---------- the ratio tape ---------- */
.os-tapebox{display:flex;flex-direction:column}
.os-tape{position:relative;height:${v("layout.touchTarget")};margin:${v("space.3")} 0 ${v("space.1")}}
.os-tape__track{position:absolute;left:0;right:0;top:calc(50% - ${v("space.2")});height:${v("space.4")};box-sizing:border-box;border:${hair} solid ${v("color.line.strong")};
  border-radius:${v("radius.sm")};background:${v("color.surface.inset")};overflow:hidden}
.os-tape__fill{position:absolute;left:0;top:0;bottom:0;color:${v("color.machine.base")};opacity:.55}
.os-tape__ticks{position:absolute;left:0;right:0;top:calc(50% + ${v("space.2")});height:${v("space.2")};
  background:repeating-linear-gradient(90deg,${v("color.line.tick")} 0 ${hair},transparent ${hair} 10%)}
.os-tape__ticks::after{content:"";position:absolute;right:0;top:0;bottom:0;border-right:${hair} solid ${v("color.line.tick")}}
.os-tape__mk{position:absolute;top:calc(50% - ${v("space.4")});height:${v("space.6")};width:0;border-left:${v("stroke.focus")} solid ${v("color.machine.base")};
  transform:translateX(calc(-1 * ${hair}));pointer-events:none}
.os-tape__mk::before{content:"";position:absolute;top:calc(-1 * ${v("space.1")});left:calc(-1 * ${v("space.2")} + ${hair} * -1);
  border:${v("space.2")} solid transparent;border-top-color:${v("color.machine.base")};border-bottom-width:0}
.os-tape__mk::after{content:"";position:absolute;bottom:calc(-1 * ${v("space.1")});left:calc(-1 * ${v("space.2")} + ${hair} * -1);
  box-sizing:border-box;width:calc(${v("space.3")} + ${hair});height:calc(${v("space.3")} + ${hair});transform:rotate(45deg);
  background:${v("color.surface.raised")};border:${v("stroke.focus")} solid ${v("color.machine.base")}}
.os-tape:has(input:focus-visible) .os-tape__mk::after{background:${v("color.machine.base")}}
.os-tape.is-settling .os-tape__mk,.os-tape.is-settling .os-tape__fill{transition:left ${fast} ${ease},width ${fast} ${ease}}
.os-tape input{position:absolute;inset:0;width:100%;height:100%;margin:0;opacity:0;cursor:ew-resize;touch-action:none}
.os-tape input:disabled{cursor:default}
.os-tape__scale{display:flex;justify-content:space-between;line-height:1;color:${v("color.text.muted")}}

/* ---------- range ---------- */
.os-range{display:block;width:100%;height:${v("layout.touchTarget")};margin:0;accent-color:${v("color.machine.base")};cursor:pointer}
.os-range:disabled{cursor:default;opacity:.4}

/* ---------- venue cards ---------- */
.os-vcs{padding:0 ${v("space.4")}}
.os-vc{display:flex;flex-direction:column;gap:${v("space.2")};padding:${v("space.4")} 0;border-bottom:${hair} solid ${v("color.line.subtle")}}
.os-vc:last-child{border-bottom:0}
.os-vc.is-best{margin:0 calc(-1 * ${v("space.4")});padding:${v("space.4")};box-shadow:inset ${v("stroke.indicator")} 0 0 ${v("color.machine.base")};
  background:linear-gradient(90deg,${v("color.machine.wash")},transparent 85%)}
.os-vc__top{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:${v("space.2")} ${v("space.3")};min-width:0}
.os-vc__name{display:flex;align-items:center;gap:${v("space.2")};flex-wrap:wrap;min-width:0}
.os-vc__name b{white-space:nowrap;color:${v("color.text.primary")}}
.os-vc__facts{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:${v("space.2")}}
.os-vc__facts div{display:flex;flex-direction:column;gap:${v("space.1")};min-width:0}
.os-vc__facts .os-t-placard{color:${v("color.text.muted")}}
.os-vc__facts b{white-space:nowrap;color:${v("color.text.primary")}}
.os-vc__facts b.os-vc__cost{color:${v("color.verdict.stop")}}
.os-vc__note{color:${v("color.text.muted")}}
.os-vc.is-off,.os-vc.is-off .os-vc__note{color:${v("color.text.muted")}}
.os-vc.is-off b{color:${v("color.text.secondary")}}

/* ---------- action dock ---------- */
.os-dock{position:sticky;bottom:var(--os-dock-lift, 0px);z-index:5;box-sizing:border-box;margin:${v("space.5")} calc(-1 * ${v("layout.gutter")}) 0;
  padding:${v("space.3")} ${v("layout.gutter")} calc(${v("space.3")} + env(safe-area-inset-bottom));
  background:${v("color.surface.glass")};-webkit-backdrop-filter:saturate(1.4) blur(${v("space.4")});backdrop-filter:saturate(1.4) blur(${v("space.4")});border-top:${hair} solid ${v("color.line.subtle")}}
.os-dock--inline{position:relative;bottom:auto;margin-top:0}
.os-dock__row{display:flex;gap:${v("space.2")};align-items:stretch}
.os-dock__row>.os-btn{flex:none}
.os-dock__row>.os-btn--primary,.os-dock__row>.os-btn--danger,.os-dock__row>.os-btn--pass,.os-dock__row>.os-hold,.os-dock__row>.os-block{flex:1}
/* with a summary, the summary takes the free width and the verb keeps its own */
.os-dock__sum~.os-btn{flex:none}
.os-dock .os-ack{margin-bottom:${v("space.2")}}
.os-dock .os-keyline{margin-top:${v("space.2")}}
.os-dock__sum{flex:1;min-width:0;min-height:${v("layout.touchTargetIos")};margin:0;padding:0;border:0;background:none;color:${v("color.text.primary")};text-align:left;cursor:pointer;
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-variant-numeric:${v("font.numeric")};-webkit-tap-highlight-color:transparent}
.os-dock__sum:focus-visible{outline:${v("stroke.focus")} solid ${v("color.focus")};outline-offset:2px;border-radius:${v("radius.sm")}}
@media ${desk}{
  .os-dock{bottom:calc(var(--os-dock-lift, 0px) + ${v("space.4")});margin:${v("space.6")} 0 0;padding:${v("space.3")};border:${hair} solid ${v("color.line.subtle")};
    border-radius:${v("radius.md")};box-shadow:${v("elevation.lift")}}
  .os-dock--inline{bottom:auto;margin:0}
}

/* ---------- toast ---------- */
.os-toast{position:fixed;left:50%;bottom:calc(${v("layout.tabbarHeight")} + ${v("space.4")} + env(safe-area-inset-bottom));z-index:80;transform:translateX(-50%);
  display:flex;align-items:center;gap:${v("space.2")};box-sizing:border-box;max-width:calc(100vw - 2 * ${v("layout.gutter")});padding:${v("space.3")} ${v("space.4")};
  border-radius:${v("radius.toast")};background:${v("color.text.primary")};color:${v("color.text.inverse")};box-shadow:${v("elevation.lift")};white-space:nowrap;
  animation:os-fade-in calc(${normal} - 40ms) ${ease} both,os-toast-rise ${normal} ${ease} 40ms both}
.os-toast>span{min-width:0;overflow:hidden;text-overflow:ellipsis}
.os-toast .os-glyph{width:18px;height:18px;color:${v("color.verdict.passWash")}}
.os-toast.is-leaving{animation:os-fade-out ${v("motion.exitMs")} ${ease} both}
.os-toast--inline{position:relative;left:auto;bottom:auto;transform:none;display:inline-flex;animation:none}
@keyframes os-toast-rise{from{translate:0 ${v("space.2")}}to{translate:0 0}}
@media ${desk}{.os-toast{bottom:calc(${v("space.5")} + env(safe-area-inset-bottom))}.os-toast--inline{bottom:auto}}

/* ---------- skeleton ---------- */
.os-sk{color:transparent !important;background:${v("color.surface.inset")};border-radius:${v("radius.sm")};text-decoration:none !important;user-select:none;-webkit-user-select:none}
.os-sk *{visibility:hidden}
.os-sk--line,.os-sk--block,.os-sk--strip{display:block}
.os-sk--line{height:var(--type-heading-size);margin:${v("space.1")} 0}
.os-sk--block{height:${v("layout.controlHeight")}}
.os-sk--strip{height:calc(${v("layout.controlHeight")} * 2)}
.os-skeleton{pointer-events:none}
.os-skeleton :is(.os-strip__idx,.os-strip__title,.os-strip__amt,.os-strip__age,.os-t-placard,.os-tag,.os-src,.os-chk,.os-form__cnt,.os-key__text,.os-money,.os-display,.os-kv dd,.os-gauge__val,.os-vc__facts b,.os-vc__name b,.os-meter__val){
  color:transparent !important;background:${v("color.surface.inset")};border-radius:${v("radius.sm")};box-shadow:none;border-color:transparent}
.os-skeleton :is(.os-strip__idx,.os-strip__title,.os-strip__amt,.os-strip__age,.os-t-placard,.os-tag,.os-src,.os-chk,.os-form__cnt,.os-key__text,.os-money,.os-display,.os-kv dd,.os-gauge__val,.os-vc__facts b,.os-vc__name b,.os-meter__val) *{color:transparent !important}
.os-skeleton :is(.os-glyph,.os-copy,.os-form svg,.os-gauge__now){visibility:hidden}
.os-skeleton .os-chk::before{visibility:hidden}
.os-skeleton .os-btn{color:transparent;background:${v("color.surface.inset")};border-color:transparent;opacity:1}

/* ---------- detail column ---------- */
.os-detail{box-sizing:border-box;width:100%;max-width:${v("layout.detailMax")};margin-inline:auto}

@media (prefers-reduced-motion:reduce){
  .os-res{animation-duration:${fast}}
  .os-toast{animation-name:os-fade-in,os-none}
  .os-link:active{transform:none}
  .os-tape.is-settling .os-tape__mk,.os-tape.is-settling .os-tape__fill{transition:none}
}
`;
