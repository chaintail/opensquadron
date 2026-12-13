/**
 * The card stylesheet. Every colour, type role, space, radius, stroke and duration is a design token read
 * through its CSS variable (`packages/ui-tokens/out/tokens.css` is inlined in front of this sheet), so a new
 * palette needs no change here. The two breakpoints are the card widths of README "Cards" (560 and 760 CSS px).
 *
 * Bridged until D-01 adds them: `layout.cardMaxWidth` (760 px, named in the README "Token roles added") and the
 * bar and dart sizes the card files give in px (`--card-bar-height`, `--card-dart-*`).
 */
export const CARD_CSS = `
:root{--card-max-width:var(--layout-card-max-width,760px);--card-bar-height:8px}
*,*::before,*::after{box-sizing:border-box}
html{background:transparent;color:var(--color-text-primary);font-family:var(--font-sans);-webkit-text-size-adjust:100%;text-size-adjust:100%}
body{margin:0;background:transparent}
.card{display:flex;flex-direction:column;gap:var(--spacing-3);max-width:var(--card-max-width);margin:0 auto;padding:var(--layout-card-padding);background:var(--color-surface-raised);border:var(--stroke-hairline) solid var(--color-line-subtle);border-radius:var(--radius-md);color:var(--color-text-primary);font-variant-numeric:var(--font-numeric)}
h1,h2{margin:0;font:inherit}
ul,dl,dd{margin:0;padding:0;list-style:none}
.placard{color:var(--color-text-secondary)}
.glyph{width:.95em;height:.95em;flex:none;vertical-align:-.1em}
.act .glyph,.attr .glyph{width:var(--layout-icon-small);height:var(--layout-icon-small)}
:focus-visible{outline:var(--stroke-focus) solid var(--color-focus);outline-offset:var(--stroke-focus-offset)}

.head{display:flex;align-items:center;gap:var(--spacing-2);min-height:var(--layout-icon-small)}
.card-proposal,.card-draft{padding-block:var(--spacing-3)}
.card-proposal>.head,.card-draft>.head{margin-block-end:calc(var(--spacing-1) - var(--spacing-3))}
.card-risk{gap:var(--spacing-2)}
.card-risk summary{cursor:pointer;padding:var(--spacing-1) 0}
.hedge[open]>.hpoints,.hedge>.band{margin-block-start:var(--spacing-2)}
.mark{width:var(--layout-icon-small);height:var(--layout-icon-small);flex:none;color:var(--color-text-primary)}
.brand{white-space:nowrap}
.squad{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--color-text-secondary)}
.when{display:flex;gap:var(--spacing-2);margin-inline-start:auto;flex:none;color:var(--color-text-muted)}
.cols{display:grid;grid-template-columns:minmax(0,1fr);gap:var(--spacing-3) var(--layout-column-gap)}
.col{display:flex;flex-direction:column;align-items:flex-start;gap:var(--spacing-3);min-width:0}
.col>*{align-self:stretch}
.col>.tag{align-self:flex-start}
.block{display:flex;flex-direction:column;gap:var(--spacing-2)}

.foot{display:flex;flex-wrap:wrap;align-items:center;gap:var(--spacing-2) var(--spacing-3);padding-top:var(--spacing-3);border-top:var(--stroke-hairline) dashed var(--color-line-strong)}
.foot .act{margin-inline-start:auto}
.attr{color:var(--color-text-secondary);text-decoration:underline;text-underline-offset:2px;display:inline-flex;align-items:center;gap:var(--spacing-1);min-height:var(--layout-icon)}
.act{position:relative;display:inline-flex;align-items:center;gap:var(--spacing-1);height:var(--layout-control-height-small);padding:0 var(--spacing-3);border:var(--stroke-hairline) solid var(--color-line-strong);border-radius:var(--radius-sm);background:transparent;color:var(--color-text-primary);text-decoration:none;cursor:pointer;max-width:100%}
.act::after{content:"";position:absolute;inset:-5px}
.act:active{transform:scale(var(--motion-press-scale))}
.act[aria-disabled=true]{opacity:.4;pointer-events:none}

.chip,.pill,.tag{display:inline-flex;align-items:center;gap:var(--spacing-1);height:var(--layout-tag-height);padding:0 7px;border-radius:var(--radius-pill);white-space:nowrap}
.chip-pass,.pill-pass,.tag-pass{background:var(--color-verdict-pass-wash);color:var(--color-verdict-pass)}
.chip-review,.tag-review{background:var(--color-verdict-review-wash);color:var(--color-verdict-review)}
.chip-stop,.pill-stop,.tag-stop{background:var(--color-verdict-stop-wash);color:var(--color-verdict-stop)}
.tag-machine{background:var(--color-machine-wash);color:var(--color-machine-base)}

.nav{display:flex;flex-direction:column;gap:var(--spacing-1);min-width:0}
.nav-value{display:flex;align-items:baseline;white-space:nowrap;min-width:0}
.nav-value.narrow{font-size:var(--type-display-size-narrow)}
.nav-value.tight{font-size:var(--type-metric-size)}
.nav-cents{font-size:.5em;color:var(--color-text-muted)}
.metrics{display:flex;flex-wrap:wrap;gap:var(--spacing-1) var(--spacing-3)}
.metric{display:flex;flex:1 1 0;flex-direction:column;min-width:max-content}
.metric-label{color:var(--color-text-secondary)}
.metric-value{white-space:nowrap}
.metrics.narrow .metric-value{font-size:var(--type-value-size)}
.metrics.tight .metric-value{font-size:var(--type-label-size)}
.metric-unit{color:var(--color-text-muted)}
.breaches{display:flex;flex-wrap:wrap;gap:var(--spacing-1)}
.pill[hidden]{display:none}
.alloc{display:grid;grid-template-columns:minmax(0,max-content) minmax(var(--layout-icon),1fr) auto auto;column-gap:var(--spacing-2);row-gap:var(--spacing-1);align-items:center}
.alloc .placard{grid-column:1/-1}
.arow{display:contents}
.arow-sym{max-width:9em;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.arow-share,.arow-value{text-align:end;white-space:nowrap}
.arow-value{color:var(--color-text-secondary)}
.bar{display:block;height:var(--card-bar-height);border-radius:var(--radius-sm);background:var(--color-surface-inset);overflow:hidden}
.fill{display:block;height:100%;color:var(--color-text-primary)}

.p-solid{background:currentColor}
.p-hatch{background:repeating-linear-gradient(135deg,currentColor 0 1.6px,transparent 1.6px 5px);box-shadow:inset 0 0 0 1.2px currentColor}
.p-cross{background:repeating-linear-gradient(45deg,currentColor 0 1.1px,transparent 1.1px 5px),repeating-linear-gradient(135deg,currentColor 0 1.1px,transparent 1.1px 5px);box-shadow:inset 0 0 0 1.2px currentColor}
.p-dots{background:radial-gradient(currentColor 1.05px,transparent 1.35px) 0 0/5px 5px;box-shadow:inset 0 0 0 1.2px currentColor}
.p-lines{background:repeating-linear-gradient(0deg,currentColor 0 1.2px,transparent 1.2px 4.5px);box-shadow:inset 0 0 0 1.2px currentColor}
.p-open{background:transparent;box-shadow:inset 0 0 0 1.4px currentColor}

.strip{display:flex;flex-direction:column;gap:var(--spacing-3);padding-inline-start:var(--spacing-3);border-inline-start:var(--layout-strip-edge) solid var(--color-line-strong)}
.card[data-edge=stop] .strip{border-inline-start-color:var(--color-verdict-stop)}
.card[data-edge=pass] .strip{border-inline-start-color:var(--color-verdict-pass)}
.card[data-edge=done] .strip{border-inline-start:var(--layout-strip-edge) dashed var(--color-verdict-pass)}
.card[data-edge=off] .strip{border-inline-start:var(--layout-strip-edge) dashed var(--color-text-muted)}
.strip-head{display:flex;align-items:center;gap:var(--spacing-2)}
.strip-head+.title,.draft-head+.title{margin-block-start:calc(var(--spacing-1) - var(--spacing-3))}
.kind,.vault{color:var(--color-text-secondary)}
.title{overflow-wrap:anywhere}
.vrow{display:flex;flex-wrap:wrap;align-items:center;gap:var(--spacing-3)}
.vnum-stop{color:var(--color-verdict-stop)}
.vnum-review{color:var(--color-verdict-review)}
.vnum-pass{color:var(--color-verdict-pass)}
.lines{display:grid;gap:var(--spacing-1)}
.line{overflow-wrap:anywhere}
.card-proposal .col-a .block,.payments{width:100%;min-width:0}
.payments{display:flex;flex-direction:column;gap:var(--spacing-2);overflow-wrap:anywhere}
.payment-total,.payment-keys{display:grid;gap:var(--spacing-1)}
.payment-list{list-style:none;padding:0;margin:0}
.payment,.payment-other{border-top:var(--stroke-hairline) solid var(--color-line-subtle)}
.payment summary{cursor:pointer;min-height:var(--layout-control-height-small);padding-block:var(--spacing-2)}
.payment-to,.payment-keys,.supporting summary{color:var(--color-text-secondary)}
.payment-keys,.payment-other{padding-block:var(--spacing-2)}
.payment-to{margin-inline-start:var(--spacing-1)}
.payment-keys{user-select:text}
.payment summary::marker{color:var(--color-text-secondary)}
.line-more{color:var(--color-text-secondary)}
.flags{display:grid;gap:var(--spacing-1)}
.flag{display:flex;align-items:center;gap:var(--spacing-2)}
.flag-stop{color:var(--color-verdict-stop)}
.flag-review{color:var(--color-verdict-review)}
.checks{display:grid}
.check{display:grid;grid-template-columns:auto minmax(0,1fr) auto;align-items:center;gap:var(--spacing-2);padding:var(--spacing-2) 0;border-top:var(--stroke-hairline) solid var(--color-line-subtle)}
.check-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.check-num{text-align:end;white-space:nowrap}
.check-stop .check-mark,.check-stop .check-num{color:var(--color-verdict-stop)}
.check-review .check-mark,.check-review .check-num{color:var(--color-verdict-review)}
.check-pass .check-mark{color:var(--color-verdict-pass)}
.allpass{display:flex;align-items:center;gap:var(--spacing-2);color:var(--color-verdict-pass)}
.approvals{display:flex;align-items:center;gap:var(--spacing-3)}
.status{margin-inline-start:auto}
.formation{flex:none;overflow:visible}
.dart{fill:var(--color-signer-signed)}
.formation-met .dart-approved{fill:var(--color-signer-cleared)}
.dart-rejected{fill:var(--color-signer-rejected)}
.dart-open{fill:none;stroke:var(--color-signer-open);stroke-width:var(--stroke-signer-open)}
.gate{fill:none;stroke:var(--color-signer-gate);stroke-width:var(--stroke-gate)}

.summary{display:flex;align-items:center;gap:var(--spacing-2);padding:var(--spacing-2) var(--spacing-3);border-radius:var(--radius-sm)}
.summary-stop{background:var(--color-verdict-stop-wash);color:var(--color-verdict-stop)}
.summary-pass{background:var(--color-verdict-pass-wash);color:var(--color-verdict-pass)}
.rules{display:grid}
.rule{display:grid;grid-template-columns:minmax(0,1fr) auto auto;align-items:center;gap:0 var(--spacing-2);padding:var(--spacing-1) 0;border-top:var(--stroke-hairline) solid var(--color-line-subtle)}
.rule-breach{border-inline-start:var(--layout-strip-edge) solid var(--color-verdict-stop);padding-inline-start:var(--spacing-2)}
.rule-name{grid-column:1;grid-row:1;overflow-wrap:anywhere}
.rule-sub{color:var(--color-text-secondary)}
.rtag{grid-column:2/4;grid-row:1;justify-self:end;display:inline-flex;align-items:center;height:var(--layout-tag-height);padding:0 7px;border-radius:var(--radius-pill)}
.rtag-policy{background:var(--color-machine-wash);color:var(--color-machine-base)}
.rtag-chain{box-shadow:inset 0 0 0 var(--stroke-hairline) var(--color-text-primary);color:var(--color-text-primary)}
.rule-cur{grid-column:1;grid-row:2}
.rule-lim{grid-column:2;grid-row:2;color:var(--color-text-secondary);white-space:nowrap}
.rule-state{grid-column:3;grid-row:2;display:inline-flex;align-items:center;gap:var(--spacing-1)}
.rule-state .glyph{color:var(--color-verdict-pass)}
.rule-breach .rule-state,.rule-breach .rule-state .glyph{color:var(--color-verdict-stop)}
.rule-more{padding:var(--spacing-1) 0;border-top:var(--stroke-hairline) solid var(--color-line-subtle);color:var(--color-text-secondary)}
.exposure{display:grid;grid-template-columns:minmax(0,max-content) minmax(var(--layout-icon),1fr) auto auto;column-gap:var(--spacing-2);row-gap:var(--spacing-2);align-items:center}
.erow{display:contents}
.ebars{display:grid;gap:2px}
.ebar{display:block;height:calc(var(--card-bar-height) / 2);color:var(--color-text-primary);min-width:1px}
.erow-net,.erow-share{text-align:end;white-space:nowrap}
.erow-share{color:var(--color-text-secondary)}
.ehead{display:flex;align-items:center;justify-content:space-between;gap:var(--spacing-3)}
.elegend{display:flex;gap:var(--spacing-3);color:var(--color-text-secondary)}
.elegend span{display:inline-flex;align-items:center;gap:var(--spacing-1)}
.sw{display:inline-block;width:var(--layout-icon-small);height:var(--card-bar-height);color:var(--color-text-primary)}
.hedge{padding:var(--spacing-2) var(--spacing-3);background:var(--color-machine-wash);border-radius:var(--radius-sm)}
.hedge .placard{color:var(--color-machine-base)}
.hmeta{display:flex;flex-wrap:wrap;gap:0 var(--spacing-3)}
.hmeta b{font-weight:var(--font-weight-semibold,600)}
.hpoints{display:grid;grid-template-columns:auto repeat(3,minmax(0,1fr)) auto;column-gap:var(--spacing-2);row-gap:var(--spacing-1);align-items:center}
.hhead{display:contents;color:var(--color-text-secondary)}
.hhead span{text-align:end}
.hpoint{display:contents}
.hv{display:flex;flex-direction:column;align-items:flex-end;white-space:nowrap}
.hl{display:none;color:var(--color-text-secondary)}
.hpct{white-space:nowrap;text-align:end}
.band{display:flex;align-items:center;gap:var(--spacing-3)}
.band-track{position:relative;flex:1 1 auto;height:var(--card-bar-height);border-radius:var(--radius-sm);background:var(--color-surface-inset)}
.band-range{position:absolute;top:0;bottom:0;background:var(--color-machine-base);opacity:.35}
.band-before,.band-after{position:absolute;top:-2px;bottom:-2px;width:var(--stroke-indicator);margin-inline-start:calc(var(--stroke-indicator) / -2)}
.band-before{background:var(--color-text-muted)}
.band-after{background:var(--color-text-primary)}
.band-text{display:inline-flex;align-items:center;gap:var(--spacing-1);white-space:nowrap}

.draft-head{display:flex;align-items:center;gap:var(--spacing-2)}
.submit{display:flex;flex-direction:column;gap:var(--spacing-2)}
.ack{display:flex;align-items:center;gap:var(--spacing-2);min-height:var(--layout-touch-target)}
.ack input{width:var(--layout-icon);height:var(--layout-icon);margin:0;accent-color:var(--color-verdict-stop)}
.hold{position:relative;overflow:hidden;width:100%;height:var(--layout-control-height);padding:0 var(--spacing-4);border:0;border-radius:var(--radius-sm);background:var(--color-text-primary);color:var(--color-text-inverse);cursor:pointer;touch-action:none;user-select:none;-webkit-user-select:none;-webkit-touch-callout:none}
.hold:disabled{opacity:.4;cursor:default}
.hold-fill{position:absolute;inset:0;background:var(--color-you-base);transform:scaleX(0);transform-origin:left center}
.hold-label{position:relative}
.hold-done,.hold-done:disabled{background:var(--color-verdict-pass);opacity:1}
.hold-failed:disabled{opacity:1;background:var(--color-surface-sunken);color:var(--color-text-primary)}
.proposer{display:flex;flex-wrap:wrap;align-items:center;gap:var(--spacing-1) var(--spacing-2);color:var(--color-machine-base)}
.proposer .glyph{width:var(--layout-icon-small);height:var(--layout-icon-small)}
.proposer span{color:var(--color-text-secondary)}
.expiry,.expired{color:var(--color-text-muted)}
.expired{color:var(--color-verdict-stop)}
.nothing{display:flex;align-items:center;gap:var(--spacing-2);padding:var(--spacing-3);border-radius:var(--radius-sm);background:var(--color-surface-sunken);color:var(--color-verdict-stop)}
.result{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:var(--spacing-2)}
.result-failed{color:var(--color-verdict-stop)}

@media (min-width:560px){
  .card-treasury .cols{grid-template-columns:minmax(0,1fr) minmax(0,1fr)}
  .card-draft .hold{width:320px;margin-inline-start:auto}
  .card-risk .hpoints{grid-template-columns:minmax(0,1fr) minmax(0,1fr);column-gap:var(--layout-column-gap)}
  .card-risk .hhead{display:none}
  .card-risk .hpoint{display:grid;grid-template-columns:minmax(0,1fr) auto;row-gap:var(--spacing-1)}
  .card-risk .hlabel,.card-risk .hpct{grid-column:1/-1;text-align:start}
  .card-risk .hl{display:inline}
  .card-risk .hv{flex-direction:row;justify-content:space-between;grid-column:1/-1}
}
@media (min-width:560px) and (max-width:759px){
  .rule{grid-template-columns:minmax(0,1fr) auto auto auto auto;column-gap:var(--spacing-3)}
  .rule-name{grid-column:1;grid-row:1}
  .rule-cur{grid-column:2;grid-row:1}
  .rule-lim{grid-column:3;grid-row:1}
  .rule-state{grid-column:4;grid-row:1}
  .rtag{grid-column:5;grid-row:1}
}
@media (min-width:760px){
  .card-proposal .cols,.card-risk .cols,.card-draft .cols{grid-template-columns:minmax(0,1fr) minmax(0,1fr)}
}
`;
