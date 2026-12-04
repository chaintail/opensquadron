# OpenSquadron design profile

The binding reference for every screen on web, Android and iOS. Values live in one file,
`packages/ui-tokens/tokens.json`; this profile names them, gives their rules and lists their
measured contrast. Tables between `generated` markers are written from the tokens by
`node packages/ui-tokens/src/cli/assets.ts` and checked by the package tests.

## 1. Design intent

OpenSquadron reads like aviation paperwork: warm chart paper, ink, hairline rulers, and every
proposal set as a flight strip that a signer reads from top to bottom before signing. Colour follows
cockpit rules and nothing else, so a person can answer four questions at a glance: what the treasury
holds, whether something waits on them, what the agent did, and whether a check stopped something.

| Target | Value | Tolerance | Token |
| --- | --- | --- | --- |
| The one number a screen answers (total holdings) | 44 px phone, 72 px desktop, 38 px at 380 px wide and below; one per screen | exact | `type.display` |
| Body text | 15 px, weight 420, line height 1.45 | exact | `type.body` |
| Text contrast | at least 4.5:1 against every surface it sits on | none below | `color.text.*`, `color.*.text` |
| Icons, control edges, focus ring | at least 3:1 | none below | `color.icon.*`, `color.focus`, `color.*.base` |
| Hit target | at least 48 dp Android, 44 pt iOS, 44 px touch web; the visible shape may be smaller | none below | `layout.touchTarget`, `layout.touchTargetIos` |
| Primary control height | 52 px; small controls 38 px with the hit area padded to the target | 0 | `layout.controlHeight`, `layout.controlHeightSmall` |
| Phone gutter at 390 px | 16 px each side, one column | 0 | `layout.gutterPhone` |
| Desktop frame (900 px and wider) | sidebar 252 px, content padding 40 px, content at most 1320 px | 0 | `layout.sidebar`, `layout.gutterDesktop`, `layout.contentMax` |
| Rhythm | 8 px within a group, 24 px or more between groups, 30 px (phone) and 36 px (desktop) before a section placard | 0 | `layout.groupGap`, `layout.columnGap`, `layout.sectionGap*` |
| Press feedback | visible in the first frame; scale 0.96 over 120 ms | 0 | `motion.pressScale`, `motion.pressMs` |
| Hold to approve | 1100 ms of continuous fill; 2400 ms after an acknowledged warning | 0 | `motion.holdToConfirmMs`, `motion.holdToConfirmFlaggedMs` (`motion.holdToConfirmLongMs`) |
| UI motion | 320 ms at most; values being read never move; theme and tab switches are instant | none above | `motion.*` |
| Hues | one meaning each: ink fact, blue you, magenta the agent, green cleared, amber look twice, red stop | none | `color.*` |

## 2. Where the direction comes from and how it changes

The direction is the "chart paper" entry of the second design round (concept and page in the
design bake-off, entry `topaz-h5v`). Its colour values, type families and scale, spacing, radii, line
weights, the mark and the signer glyph are taken over unchanged, each under a role name. Where an
entry value fails a binding rule, the entry value stays for the uses it passes and a role with
adjusted lightness takes the failing use; section 4.3 lists every such case.

A different direction changes token values only: edit `tokens.json`, run
`npm -w @opensquadron/ui-tokens run build` (CSS, Kotlin, Swift) and
`node packages/ui-tokens/src/cli/assets.ts` (mark, icons, these tables). No screen code names a value.
One theme ships through Cut 3 (plan decision 18): the paper palette. The entry's night palette is
recorded in section 4.4 so that a later switch is a value change.

### 2.1 Role names of the screen specs

The Cut 1 screen specs (`docs/design/screens/cut1/README.md`) name roles by the entry's own words.
Token version 3 adds every one of those names. Where an older role already held the same entry value,
both names stay and carry the same value, so code written against either keeps working; screen code
written from the specs uses the spec name.

| Spec role | Entry value | Same value as |
| --- | --- | --- |
| `color.surface.sunken` | `--paper-2` `#EAE6DB` | `color.surface.secondary` |
| `color.you.wash` | `--you-wash` `#E2E9F8` | `color.you.surface` |
| `color.machine.wash` | `--mach-wash` `#F5E2ED` | `color.machine.surface` |
| `color.verdict.pass` | `--ok` `#15784A` | `color.cleared.base` |
| `color.verdict.passWash` | `--ok-wash` `#DCEDE2` | `color.cleared.surface` |
| `color.verdict.reviewWash` | `--warn-wash` `#F6E7CA` | `color.caution.surface` |
| `color.verdict.stopWash` | `--stop-wash` `#F7DDD6` | `color.stop.surface` |
| `type.title` | page title, 28 px phone, 40 px desktop | `type.pageTitle` |
| `type.mono` | addresses and signatures, 12.5 px mono | `type.identifier` |
| `layout.gutter`, `layout.gutterWide` | `.view` padding 16 px and 40 px | `layout.gutterPhone`, `layout.gutterDesktop` |
| `layout.sideWidth` | rail column 252 px | `layout.sidebar` |
| `layout.topbarHeight`, `layout.appbarHeight`, `layout.tabbarHeight` | 60 px, `--appbar` 56 px, `--tabbar` 64 px | `layout.topBar`, `layout.appBar`, `layout.tabBar` |
| `layout.readingMax` | sign sheet and reading column 520 px (the web kit sheet) | none; `layout.detailMax` stays 780 px |
| `layout.stripEdge` | strip edge column 6 px | `stroke.stripEdge` |
| `motion.sheetMs` | `viewin .32s` | `motion.enterMs` |
| `motion.exitMs` | `.25s`, the tab bar leaving and the hold fill returning | `motion.holdReleaseMs` |
| `motion.highlightMs` | `1s`, the live-reading pulse (the entry has no value-change tint) | none |
| `motion.holdToConfirmLongMs` | `data-ms="2400"` | `motion.holdToConfirmFlaggedMs` |
| `motion.ease.out` | `--ease` `cubic-bezier(.2,.7,.1,1)` | `motion.easing.standard` |
| `motion.ease.inOut` | `ease` on the entry's fades, `cubic-bezier(.25,.1,.25,1)` | none |

The accent is `color.you.*` (blue, your turn); the token file has no other accent group. The specs'
`color.focus` equals `color.you.base`. `color.verdict.pass` now holds the entry's green unchanged;
section 4.3 says where green words take `color.cleared.text` instead.

## 3. Outputs

| File | For | Written by |
| --- | --- | --- |
| `packages/ui-tokens/out/tokens.css` | Web: custom properties, the two font faces, one `.type-<role>` class per type role | `npm -w @opensquadron/ui-tokens run build` |
| `packages/ui-tokens/out/Tokens.kt` | Android: Compose constants in `opensquadron.ui.tokens` | same |
| `packages/ui-tokens/out/Tokens.swift` | iOS: SwiftUI constants | same |
| `packages/ui-tokens/fonts/` | Archivo and Martian Mono, WOFF2 for the web and TTF for Android and iOS, with their licences | committed |
| `packages/ui-tokens/brand/` | mark, signer glyph, app icon (SVG, 1024 and 512 px PNG, Android adaptive icon) | `node packages/ui-tokens/src/cli/assets.ts` |

`--check` on either command writes nothing and exits 1 when a file differs from what the tokens produce.
CSS variable names follow the rule the web shell uses (`color.*` to `--color-*`, `space.<n>` to
`--spacing-<n>`, `font.size.*` to `--text-*`, other paths to `--<kebab path>`; durations drop the `Ms`
suffix and carry `ms`).

## 4. Colour

### 4.1 Meanings

Colour follows cockpit rules. A hue appears only on the thing whose state it describes, and always
with a second cue: a word, a sign or a glyph shape.

| Hue | Roles | Means | Never |
| --- | --- | --- | --- |
| Ink | `text.primary`, `icon.primary`, `signer.signed`, `pnl.down` | You, and facts read from the chain. Every number in ink is the network's own | Decoration |
| Blue | `you.*`, `focus`, `signer.yourSlot` | Waiting on you: your signature slot, your next step, focus and selection | Status of anyone else |
| Magenta | `machine.*` | The agent: its plans, computed targets and proposals. Magenta never signs | A signature, an approval or a button that signs |
| Green | `cleared.*`, `verdict.pass`, `verdict.passWash`, `pnl.up`, `signer.cleared` | Cleared: checks passed, threshold met, executed; a gain | Brand or decoration |
| Amber | `caution.*`, `verdict.review`, `verdict.reviewWash` | Look twice: something new or unusual that needs a human eye | Text on an amber fill |
| Red | `stop.*`, `verdict.stop`, `verdict.stopWash`, `signer.rejected` | Stop: a check failed; signing takes an extra, deliberate step | A loss (losses read in ink with the true minus sign and a down arrow) |

Surfaces: `surface.base` is the paper page, `surface.raised` the sheet a card or strip is printed on,
`surface.overlay` a sheet above the page (with `elevation.lift`), `surface.inset` a well (tapes,
gauges, raw data), `surface.secondary` (spec name `surface.sunken`) the sidebar, segmented controls,
settled states and the neutral block that replaces a locked hold button,
`surface.glass` the translucent app bar, tab bar and action dock (blur 14 to 16 px, saturate 1.4).
Lines: `line.subtle` rules and card borders, `line.strong` control borders and table heads,
`line.tick` ruler ticks, `line.marker` registration marks and dashed reference lines.

Each status hue has `base` (fill, icon, edge), `surface` (wash behind a panel or tag) and `text`
(words in that hue). The specs call the washes `you.wash`, `machine.wash` and `verdict.passWash`,
`verdict.reviewWash`, `verdict.stopWash`; each equals the matching `surface`. `text.inverse` is the only colour for words on an ink, blue, magenta, green or red
fill. Amber fills carry an icon, never words.

### 4.2 Roles and measured contrast

Measured with the WCAG 2.2 formula against every surface the role is drawn on (ratios rounded down).

<!-- generated:colour -->
| Role | Value | Needs | Lowest | Result | Measured against |
| --- | --- | --- | --- | --- | --- |
| `text.primary` | `#0E131D` | 4.5 (text) | 14.24 | pass | surface.base 16.03, surface.raised 17.80, surface.secondary 14.90, surface.sunken 14.90, surface.inset 14.24, surface.overlay 17.80, you.surface 15.26, you.wash 15.26, machine.surface 15.03, machine.wash 15.03, cleared.surface 15.27, verdict.passWash 15.27, caution.surface 15.22, verdict.reviewWash 15.22, stop.surface 14.40, verdict.stopWash 14.40 |
| `text.secondary` | `#434957` | 4.5 (text) | 6.91 | pass | surface.base 7.77, surface.raised 8.63, surface.secondary 7.22, surface.sunken 7.22, surface.inset 6.91, surface.overlay 8.63, you.surface 7.40, you.wash 7.40, machine.surface 7.29, machine.wash 7.29, cleared.surface 7.40, verdict.passWash 7.40, caution.surface 7.38, verdict.reviewWash 7.38, stop.surface 6.98, verdict.stopWash 6.98 |
| `text.muted` | `#5F636C` | 4.5 (text) | 4.61 | pass | surface.base 5.19, surface.raised 5.76, surface.secondary 4.82, surface.sunken 4.82, surface.inset 4.61, surface.overlay 5.76 |
| `text.inverse` | `#FBFAF6` | 4.5 (text) | 5.26 | pass | text.primary 17.80, you.base 5.95, machine.base 6.17, cleared.base 5.26, verdict.pass 5.26, stop.base 5.52 |
| `you.text` | `#1D58D2` | 4.5 (text) | 4.76 | pass | surface.base 5.36, surface.raised 5.95, surface.secondary 4.98, surface.sunken 4.98, surface.inset 4.76, you.surface 5.10, you.wash 5.10 |
| `you.strong` | `#123E9C` | 4.5 (text) | 7.33 | pass | surface.base 8.25, surface.raised 9.16, surface.secondary 7.67, surface.sunken 7.67, surface.inset 7.33, you.surface 7.85, you.wash 7.85 |
| `machine.text` | `#AE1E78` | 4.5 (text) | 4.94 | pass | surface.base 5.56, surface.raised 6.17, surface.secondary 5.17, surface.sunken 5.17, surface.inset 4.94, machine.surface 5.21, machine.wash 5.21 |
| `machine.strong` | `#86145B` | 4.5 (text) | 7.10 | pass | surface.base 7.99, surface.raised 8.87, surface.secondary 7.43, surface.sunken 7.43, surface.inset 7.10, machine.surface 7.49, machine.wash 7.49 |
| `cleared.text` | `#147146` | 4.5 (text) | 4.62 | pass | surface.base 5.20, surface.raised 5.77, surface.secondary 4.83, surface.sunken 4.83, surface.inset 4.62, cleared.surface 4.95 |
| `caution.text` | `#905400` | 4.5 (text) | 4.65 | pass | surface.base 5.24, surface.raised 5.82, surface.secondary 4.87, surface.sunken 4.87, surface.inset 4.65, caution.surface 4.98 |
| `stop.text` | `#BA2E1C` | 4.5 (text) | 4.60 | pass | surface.base 5.18, surface.raised 5.75, surface.secondary 4.81, surface.sunken 4.81, surface.inset 4.60, stop.surface 4.65 |
| `verdict.pass` | `#15784A` | 4.5 (text) | 4.52 | pass | surface.base 4.74, surface.raised 5.26, surface.overlay 5.26, verdict.passWash 4.52 |
| `verdict.pass` | `#15784A` | 3 (graphic) | 4.21 | pass | surface.secondary 4.41, surface.sunken 4.41, surface.inset 4.21 |
| `verdict.review` | `#905400` | 4.5 (text) | 4.65 | pass | surface.base 5.24, surface.raised 5.82, surface.secondary 4.87, surface.sunken 4.87, surface.inset 4.65, verdict.reviewWash 4.98 |
| `verdict.stop` | `#BA2E1C` | 4.5 (text) | 4.60 | pass | surface.base 5.18, surface.raised 5.75, surface.secondary 4.81, surface.sunken 4.81, surface.inset 4.60, verdict.stopWash 4.65 |
| `pnl.up` | `#147146` | 4.5 (text) | 4.62 | pass | surface.base 5.20, surface.raised 5.77, surface.secondary 4.83, surface.sunken 4.83, surface.inset 4.62 |
| `pnl.down` | `#0E131D` | 4.5 (text) | 14.24 | pass | surface.base 16.03, surface.raised 17.80, surface.secondary 14.90, surface.sunken 14.90, surface.inset 14.24 |
| `focus` | `#1D58D2` | 3 (graphic) | 4.76 | pass | surface.base 5.36, surface.raised 5.95, surface.secondary 4.98, surface.sunken 4.98, surface.inset 4.76 |
| `icon.primary` | `#0E131D` | 3 (graphic) | 14.24 | pass | surface.base 16.03, surface.raised 17.80, surface.secondary 14.90, surface.sunken 14.90, surface.inset 14.24 |
| `icon.secondary` | `#434957` | 3 (graphic) | 6.91 | pass | surface.base 7.77, surface.raised 8.63, surface.secondary 7.22, surface.sunken 7.22, surface.inset 6.91 |
| `icon.muted` | `#7A7F8A` | 3 (graphic) | 3.07 | pass | surface.base 3.46, surface.raised 3.84, surface.secondary 3.21, surface.sunken 3.21, surface.inset 3.07 |
| `line.marker` | `#7A7F8A` | 3 (graphic) | 3.07 | pass | surface.base 3.46, surface.raised 3.84, surface.secondary 3.21, surface.sunken 3.21, surface.inset 3.07 |
| `you.base` | `#1D58D2` | 3 (graphic) | 4.76 | pass | surface.base 5.36, surface.raised 5.95, surface.secondary 4.98, surface.sunken 4.98, surface.inset 4.76, you.wash 5.10 |
| `machine.base` | `#AE1E78` | 3 (graphic) | 4.94 | pass | surface.base 5.56, surface.raised 6.17, surface.secondary 5.17, surface.sunken 5.17, surface.inset 4.94, machine.wash 5.21 |
| `cleared.base` | `#15784A` | 3 (graphic) | 4.21 | pass | surface.base 4.74, surface.raised 5.26, surface.secondary 4.41, surface.sunken 4.41, surface.inset 4.21 |
| `caution.base` | `#AD6500` | 3 (graphic) | 3.47 | pass | surface.base 3.90, surface.raised 4.33, surface.secondary 3.63, surface.sunken 3.63, surface.inset 3.47 |
| `stop.base` | `#BF2F1D` | 3 (graphic) | 4.42 | pass | surface.base 4.97, surface.raised 5.52, surface.secondary 4.62, surface.sunken 4.62, surface.inset 4.42 |
| `signer.signed` | `#0E131D` | 3 (graphic) | 16.03 | pass | surface.base 16.03, surface.raised 17.80 |
| `signer.yourSlot` | `#1D58D2` | 3 (graphic) | 5.36 | pass | surface.base 5.36, surface.raised 5.95 |
| `signer.rejected` | `#BF2F1D` | 3 (graphic) | 4.97 | pass | surface.base 4.97, surface.raised 5.52 |
| `signer.cleared` | `#15784A` | 3 (graphic) | 4.74 | pass | surface.base 4.74, surface.raised 5.26 |
| `signer.gate` | `#7A7F8A` | 3 (graphic) | 3.46 | pass | surface.base 3.46, surface.raised 3.84 |
| `brand.mark` | `#F1EEE6` | 3 (graphic) | 16.03 | pass | brand.tile 16.03 |
| `signer.open` | `#BDB5A3` | none (structure) | 1.75 | reported | surface.base 1.75, surface.raised 1.95 |
| `line.subtle` | `#D9D3C5` | none (structure) | 1.28 | reported | surface.base 1.28, surface.raised 1.42 |
| `line.strong` | `#BDB5A3` | none (structure) | 1.75 | reported | surface.base 1.75, surface.raised 1.95 |
| `line.tick` | `#C9C2B1` | none (structure) | 1.53 | reported | surface.base 1.53, surface.raised 1.69 |
<!-- /generated:colour -->

The open dart of the formation glyph (`signer.open`) is structure at 1.75:1: the glyph never stands
alone, its count ("2 of 3") always sits beside it and carries the reading.

### 4.3 Values adjusted from the entry

The entry's values stay for fills, icons and lines. Text roles below lower lightness only, hue kept,
until every pairing in 4.2 reaches 4.5:1.

| Role | Entry value | Profile value | Why |
| --- | --- | --- | --- |
| `text.muted` | `#7A7F8A` (3.07 on `surface.inset`) | `#5F636C` | Small text needs 4.5:1; the entry value stays as `icon.muted` and `line.marker` |
| `cleared.text`, `pnl.up` | `#15784A` (4.21 on `surface.inset`) | `#147146` | Same rule |
| `caution.text`, `verdict.review` | `#AD6500` (3.70 on its wash) | `#905400` | Same rule |
| `stop.text`, `verdict.stop` | `#BF2F1D` (4.46 on its wash) | `#BA2E1C` | Same rule |
| `text.inverse` on red, magenta and blue fills | `#FFFFFF` in places | `#FBFAF6` | One inverse colour for every fill |

`verdict.pass` keeps the entry's `#15784A` unchanged (token version 3, at the screen specs' request):
it is the edge of a ready strip, the filled darts of a met threshold, the completed hold button and
the words of a pass tag or verdict. As words it sits on `surface.base`, `surface.raised`,
`surface.overlay` and its own wash, where it reaches 4.52:1 or more. On `surface.sunken`
(`surface.secondary`) and `surface.inset` it measures 4.41 and 4.21, so there it is a mark only (3:1)
and green words on those surfaces take `cleared.text`.

### 4.4 Night palette of the entry (recorded, not shipped)

For a later switch, by role. Every status hue's `text` equals its `base` at night (all reach 4.5:1);
`text.muted` needs `#7B8494` (the entry's `#717A8B` measures 4.03 on the raised sheet).

| Role | Night value |
| --- | --- |
| `surface.base`, `.raised`, `.overlay`, `.inset`, `.secondary` | `#0B1019`, `#121A27`, `#121A27`, `#0A0E16`, `#0F1520` |
| `surface.glass` | `rgba(11,16,25,.84)` |
| `line.subtle`, `.strong`, `.tick`, `.marker` | `#222C3C`, `#344156`, `#2A3546`, `#717A8B` |
| `text.primary`, `.secondary`, `.muted`, `.inverse` | `#ECE7DC`, `#AEB3BE`, `#7B8494`, `#0B1019` |
| `you` base, surface, strong | `#6FA4FF`, `#14264A`, `#A9C8FF` |
| `machine` base, surface, strong | `#F062BA`, `#3A1530`, `#F79AD3` |
| `cleared`, `caution`, `stop` base and surface | `#3FD18E` `#0E2E22`, `#F2B13F` `#33250C`, `#FF6E5A` `#3A1611` |
| `signer.open` | `#717A8B` |
| `elevation.card`, `.lift` | `0 0 0 1px rgba(0,0,0,.2)`; `0 0 0 1px rgba(0,0,0,.3), 0 18px 40px -22px rgba(0,0,0,.9)` |

## 5. Type

### 5.1 Families

| Family | Use | Axes | Licence |
| --- | --- | --- | --- |
| Archivo (Omnibus-Type) | Everything a person reads: titles, labels, values, placards | weight 100 to 900, width 62% to 125% | SIL Open Font License 1.1, no Reserved Font Name |
| Martian Mono (Evil Martians) | Anything a machine can verify: addresses, program ids, signatures, raw amounts, slots, times | weight 100 to 800, width 75% to 112.5% | SIL Open Font License 1.1, no Reserved Font Name |

Both ship inside the apps (`packages/ui-tokens/fonts/`); nothing is fetched at run time. The files
cover Basic Latin, Latin-1, en and em dashes, curly quotes, bullet, ellipsis, up and down arrows and the
minus sign U+2212. Text outside that set (a token name in another script) falls back to the system
face named after the family in `font.family.*`.

### 5.2 Roles

Width is the variable font's width axis (`font-stretch`). All figures are tabular (`font.numeric`).

<!-- generated:type -->
| Role | Family | Size px (phone; desktop; narrow) | Weight | Width | Line height | Tracking | Case | Used for |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `type.display` | Archivo | 44, desktop 72, narrow 38 | 300 | 112% | 1 | -0.025 em | as written | The one number a screen answers: total holdings |
| `type.metric` | Archivo | 24, desktop 30 | 340 | 112% | 1.05 | -0.02 em | as written | Figures in a metric strip (hedge coverage, exposure) |
| `type.title` | Archivo | 28, desktop 40 | 760 | 122% | 1.05 | -0.012 em | as written | Page and proposal title in screen specs; the values of pageTitle |
| `type.pageTitle` | Archivo | 28, desktop 40 | 760 | 122% | 1.05 | -0.012 em | as written | Screen title |
| `type.detailTitle` | Archivo | 26, desktop 32 | 720 | 116% | 1.12 | -0.015 em | as written | Proposal title on the detail screen |
| `type.figure` | Archivo | 20 | 640 | 110% | 1.2 | -0.01 em | as written | A key figure beside a chart or tape (price deviation) |
| `type.value` | Archivo | 18 | 600 | 110% | 1.2 | -0.01 em | as written | Vault and card totals |
| `type.heading` | Archivo | 16 | 700 | 112% | 1.3 | 0 em | as written | Card and plan headings |
| `type.squadName` | Archivo | 15 | 720 | 112% | 1.1 | -0.005 em | as written | Squadron name in the app bar |
| `type.rowTitle` | Archivo | 15.5 | 620 | 100% | 1.25 | -0.005 em | as written | Flight-strip title |
| `type.label` | Archivo | 14.5 | 640 | 100% | 1.3 | 0 em | as written | Row, check and member names |
| `type.body` | Archivo | 15 | 420 | 100% | 1.45 | 0 em | as written | Running text and table values |
| `type.bodySmall` | Archivo | 13.5 | 420 | 100% | 1.4 | 0 em | as written | Explanations under a row, callouts, key-value lists |
| `type.caption` | Archivo | 12.5 | 420 | 100% | 1.35 | 0 em | as written | Secondary line under a name or value |
| `type.button` | Archivo | 15 | 640 | 100% | 1 | 0 em | as written | Button labels |
| `type.buttonSmall` | Archivo | 13.5 | 640 | 100% | 1 | 0 em | as written | Small button labels |
| `type.placard` | Archivo | 11 | 640 | 66% | 1.1 | 0.15 em | upper | Section placards and eyebrows |
| `type.tabLabel` | Archivo | 10.5 | 640 | 70% | 1 | 0.11 em | upper | Phone tab bar labels |
| `type.tableHead` | Archivo | 10.5 | 640 | 70% | 1 | 0.13 em | upper | Table column heads |
| `type.tag` | Archivo | 10.5 | 640 | 80% | 1 | 0.06 em | upper | Fixed tags (On-chain, Policy, Simulated as vault) |
| `type.wordmark` | Archivo | 14.5 | 800 | 125% | 1 | 0.03 em | upper | Wordmark, heavy half (SQUADRON) |
| `type.wordmarkLight` | Archivo | 14.5 | 340 | 125% | 1 | 0.03 em | upper | Wordmark, light half (OPEN) |
| `type.callsign` | Martian Mono | 12.5 | 600 | 85% | 1 | -0.02 em | as written | Proposal number on a flight strip |
| `type.mono` | Martian Mono | 12.5 | 380 | 87.5% | 1.3 | -0.01 em | as written | Addresses, signatures, program ids, raw amounts, slots in screen specs; the values of identifier |
| `type.identifier` | Martian Mono | 12.5 | 380 | 87.5% | 1.3 | -0.01 em | as written | Addresses, program ids, signatures, with copy |
| `type.monoData` | Martian Mono | 12.5 | 450 | 80% | 1.3 | 0 em | as written | Exact amounts and facts in venue and position rows |
| `type.monoField` | Martian Mono | 11.5 | 400 | 80% | 1.45 | 0 em | as written | Decoded instruction fields |
| `type.monoSmall` | Martian Mono | 11 | 400 | 80% | 1.3 | 0 em | as written | Times, check chips, signer states, network line |
| `type.monoMicro` | Martian Mono | 10 | 400 | 80% | 1 | 0 em | as written | Chart axes, tape scales, section numbers |
| `type.raw` | Martian Mono | 11 | 400 | 78% | 1.7 | 0.02 em | as written | Raw instruction data in hex |
| `type.badge` | Martian Mono | 10.5 | 600 | 80% | 1.7 | 0 em | as written | Count badges |
<!-- /generated:type -->

### 5.3 Rules

- One `type.display` per screen. Headings descend: `pageTitle` (spec name `type.title`), `detailTitle`,
  `heading`, `label`. The specs' `type.mono` is `type.identifier`.
- Numbers: tabular lining figures everywhere, the true minus sign U+2212, money never truncated or
  wrapped (the layout makes room). Cents may be set at half size in `text.muted` beside the whole amount.
- Identifiers a person compares before signing (addresses, program ids, signatures) use
  `type.identifier` or `type.callsign`, 12.5 px, one step lighter than the statement beside them, with
  copy. The 10 to 11.5 px mono roles carry times, axes, scales and chips only, never a value to verify.
- Placards, tab labels, table heads and tags are uppercase from style, written in sentence case in
  the source. One line each; never wrapped.
- Line length 60 characters at most for running text (`layout.proseMax`).
- Inputs on the web are 16 px or larger on phones.

## 6. Grid and layout

Phone (390 px reference, 360 dp smallest on Android, 320 px reflow on the web): one column inside
16 px gutters; app bar 56 px at the top inset; tab bar 64 px plus the bottom safe area; the action dock
sits sticky at the bottom inset above the tab bar's place and hides the tab bar on a detail screen.
Cards stack with 8 px between strips and 30 px before each section placard.

Desktop (900 px and wider): sidebar 252 px on `surface.secondary` with a 1 px rule; sticky top bar
60 px; content padding 40 px, at most 1320 px wide. Overview: two columns 1.65fr and 1fr with a 24 px
gap. Proposals: a sticky list 360 to 440 px wide beside the detail (at most 780 px) with a 28 px gap;
from 900 to 1180 px the list and the detail take turns in one column. The action dock becomes a
bordered card with `elevation.lift`, 16 px above the bottom.

Narrow (380 px and below): `type.display` drops to 38 px; two-column legends become one.

The screen specs name these by `layout.gutter`, `layout.gutterWide`, `layout.sideWidth`,
`layout.topbarHeight`, `layout.appbarHeight`, `layout.tabbarHeight`, `layout.readingMax` and
`layout.stripEdge`; section 2.1 pairs each with the older name of the same value.

<!-- generated:layout -->
| Token | Value | CSS variable |
| --- | --- | --- |
| `space.0` | 0 px | `--spacing-0` |
| `space.1` | 4 px | `--spacing-1` |
| `space.2` | 8 px | `--spacing-2` |
| `space.3` | 12 px | `--spacing-3` |
| `space.4` | 16 px | `--spacing-4` |
| `space.5` | 24 px | `--spacing-5` |
| `space.6` | 32 px | `--spacing-6` |
| `space.7` | 48 px | `--spacing-7` |
| `space.8` | 64 px | `--spacing-8` |
| `radius.sm` | 4 px | `--radius-sm` |
| `radius.md` | 8 px | `--radius-md` |
| `radius.lg` | 14 px | `--radius-lg` |
| `radius.pill` | 999 px | `--radius-pill` |
| `radius.nav` | 6 px | `--radius-nav` |
| `radius.segment` | 7 px | `--radius-segment` |
| `radius.segmentThumb` | 5 px | `--radius-segment-thumb` |
| `radius.toast` | 10 px | `--radius-toast` |
| `radius.bubble` | 12 px | `--radius-bubble` |
| `stroke.hairline` | 1 px | `--stroke-hairline` |
| `stroke.emphasis` | 1.5 px | `--stroke-emphasis` |
| `stroke.focus` | 2 px | `--stroke-focus` |
| `stroke.focusOffset` | 2 px | `--stroke-focus-offset` |
| `stroke.indicator` | 3 px | `--stroke-indicator` |
| `stroke.stripEdge` | 6 px | `--stroke-strip-edge` |
| `stroke.icon` | 1.6 px | `--stroke-icon` |
| `stroke.iconStatus` | 3 px | `--stroke-icon-status` |
| `stroke.chart` | 1.6 px | `--stroke-chart` |
| `stroke.signerOpen` | 1.3 px | `--stroke-signer-open` |
| `stroke.signerYourSlot` | 1.6 px | `--stroke-signer-your-slot` |
| `stroke.gate` | 1.2 px | `--stroke-gate` |
| `layout.phoneWidth` | 390 px | `--layout-phone-width` |
| `layout.desktopWidth` | 1280 px | `--layout-desktop-width` |
| `layout.touchTarget` | 48 px | `--layout-touch-target` |
| `layout.touchTargetIos` | 44 px | `--layout-touch-target-ios` |
| `layout.narrowMax` | 380 px | `--layout-narrow-max` |
| `layout.desktopMin` | 900 px | `--layout-desktop-min` |
| `layout.wideMin` | 1181 px | `--layout-wide-min` |
| `layout.gutterPhone` | 16 px | `--layout-gutter-phone` |
| `layout.gutterDesktop` | 40 px | `--layout-gutter-desktop` |
| `layout.gutter` | 16 px | `--layout-gutter` |
| `layout.gutterWide` | 40 px | `--layout-gutter-wide` |
| `layout.contentMax` | 1320 px | `--layout-content-max` |
| `layout.sidebar` | 252 px | `--layout-sidebar` |
| `layout.sideWidth` | 252 px | `--layout-side-width` |
| `layout.appBar` | 56 px | `--layout-app-bar` |
| `layout.appbarHeight` | 56 px | `--layout-appbar-height` |
| `layout.topBar` | 60 px | `--layout-top-bar` |
| `layout.topbarHeight` | 60 px | `--layout-topbar-height` |
| `layout.tabBar` | 64 px | `--layout-tab-bar` |
| `layout.tabbarHeight` | 64 px | `--layout-tabbar-height` |
| `layout.detailMax` | 780 px | `--layout-detail-max` |
| `layout.readingMax` | 520 px | `--layout-reading-max` |
| `layout.dialogWidth` | 520 px | `--layout-dialog-width` |
| `layout.queueMin` | 360 px | `--layout-queue-min` |
| `layout.queueMax` | 440 px | `--layout-queue-max` |
| `layout.columnGap` | 24 px | `--layout-column-gap` |
| `layout.columnGapWide` | 28 px | `--layout-column-gap-wide` |
| `layout.sectionGapPhone` | 30 px | `--layout-section-gap-phone` |
| `layout.sectionGapDesktop` | 36 px | `--layout-section-gap-desktop` |
| `layout.sectionHeadGap` | 12 px | `--layout-section-head-gap` |
| `layout.groupGap` | 8 px | `--layout-group-gap` |
| `layout.cardPadding` | 16 px | `--layout-card-padding` |
| `layout.heroPaddingPhone` | 20 px | `--layout-hero-padding-phone` |
| `layout.heroPaddingDesktop` | 28 px | `--layout-hero-padding-desktop` |
| `layout.controlHeight` | 52 px | `--layout-control-height` |
| `layout.controlHeightSmall` | 38 px | `--layout-control-height-small` |
| `layout.stripEdge` | 6 px | `--layout-strip-edge` |
| `layout.chipHeight` | 36 px | `--layout-chip-height` |
| `layout.tagHeight` | 20 px | `--layout-tag-height` |
| `layout.iconButton` | 40 px | `--layout-icon-button` |
| `layout.icon` | 24 px | `--layout-icon` |
| `layout.iconSmall` | 16 px | `--layout-icon-small` |
| `layout.avatar` | 26 px | `--layout-avatar` |
| `layout.proseMax` | 60ch | `--layout-prose-max` |
<!-- /generated:layout -->

Spacing is a 4 px scale (`space.1` to `space.8`); the layout roles above are the only other gaps.
Groups: the gap between groups is at least twice the gap within one. Radii are concentric: an inner
shape inset by `p` inside an outer radius `R` takes `R - p`; when no token equals `R - p`, keep the
outer token and take the next smaller inner one.

## 7. Surfaces, lines and elevation

- A card is `surface.raised`, a 1 px `line.subtle` border, `radius.md` and `elevation.card`.
- A flight strip is a card with `radius.sm` and a 6 px leading edge (`stroke.stripEdge`, spec name
  `layout.stripEdge`) in the
  proposal's state: `line.strong` waiting, `you.base` needs you, `stop.base` flagged, `cleared.base`
  ready to execute; executed and rejected strips lose their sheet and shadow and show a dashed edge.
  Hover and selection lift it 1 px with `elevation.lift`; selection adds a 1 px ink ring.
- Shadow for things above the page (sheets, the desktop dock, toasts); border for structure. Never
  both for the same purpose.
- Rulers: a section placard is followed by a 1 px rule with ticks every 8 px in `line.tick`.
- Registration marks (10 px corners in `line.marker`) and a 24 px grid fading downwards sit behind
  the total-holdings card only.
- Allocation bars and charts use print patterns (solid, hatch, cross, dots, lines, open) in ink, so
  assets are told apart without colour.

## 8. Motion

| Change | Animation | Duration | Easing | Reason |
| --- | --- | --- | --- | --- |
| Press on any control | scale to `motion.pressScale`, released from where it is | `motion.pressMs` | `motion.easing.press` | Feedback in the first frame |
| Hover lift of a strip | translate 1 px, shadow to `elevation.lift` | `motion.hoverMs` | `motion.easing.standard` | Shows what opens |
| Hold to approve | fill grows left to right in `you.base` (ink on a red button) | `motion.holdToConfirmMs`; flagged `motion.holdToConfirmFlaggedMs` (spec name `motion.holdToConfirmLongMs`) | linear progress | The press is a mechanism, not an ambush |
| Hold released early | fill returns from where it is | `motion.holdReleaseMs` | `motion.easing.standard` | Interruptible |
| Sheet or detail enters | opacity leads, 6 px rise follows | opacity `motion.fastMs`, rise `motion.enterMs` (spec name `motion.sheetMs`) | `motion.easing.standard` (spec name `motion.ease.out`) | Spatial continuity; never two equal durations |
| Sheet or detail leaves | fade and fall | `motion.exitMs` | `motion.ease.out` | Exits are shorter than enters |
| Movement between two resting places | translate | `motion.normalMs` | `motion.ease.inOut` | Starts and stops gently on screen |
| Tab bar hides on a detail screen | translate down | `motion.normalMs` | `motion.easing.standard` | Room for the dock |
| A new signature lands in a formation | dart rises into place | `motion.enterMs` | `motion.easing.standard` | State change |
| Tab switch, theme switch, list navigation | none | 0 | none | Repeated many times a day |
| Balances, prices, charts | none; a changed value may tint and fade | `motion.highlightMs` (1000 ms, the limit) | `motion.ease.out` | Values being read never move |

Reduce motion replaces movement with opacity. Nothing animates on first render.

## 9. Mark, signer glyph and app icon

- **Mark**: four darts in diamond formation around an open centre (`mark.darts`, 64-unit grid). It
  comes only from `brand/mark.svg` or the paths in the tokens; never redrawn or set in a font. Ink on
  paper; paper on an ink tile.
- **Signer glyph**: the same dart (`signer.dart`, 12-unit cell, 4 units apart). A formation shows one
  dart per voting member: signed in `signer.signed` (all `signer.cleared` once the threshold is met),
  your open slot outlined in `signer.yourSlot`, rejections in `signer.rejected` from the far end, others
  open in `signer.open`; a gate line in `signer.gate` after the threshold count, 7 units wide. It
  always sits beside its count, "2 of 3".
- **Agent glyph**: the dart outline (`glyph.dartOpen`) marks the agent in bylines and avatars, in
  `machine.base`; the filled dart (`glyph.dart`) sits on the approve button.
- **App icon**: the mark in `color.brand.mark` on a `color.brand.tile` square, inset 9.6 of 64 units
  (`appIcon.markInset`); the rounded browser icon uses `appIcon.tileRadius`. Android uses the adaptive
  icon in `brand/android/` (the 64-unit tile maps onto the 72 dp visible area); iOS and the dApp Store
  use the full-bleed PNGs, which the platforms mask.
- **Wordmark**: "OPEN" in `type.wordmarkLight` followed by "SQUADRON" in `type.wordmark`, no space.

## 10. Binding craft rules (plan section 2)

1. A screen shows its title, control labels, values, status tags and buttons. Explanations live behind
   a dotted-underline term or a collapsed "How it works". No status caveats on screen.
2. Tabular lining figures, the true minus sign, money never truncated; keys and signatures in
   monospace with copy.
3. Hit targets at least 48 dp (Android), 44 pt (iOS), 44 px (touch web). Buttons start with the verb
   ("Approve 12,500 USDC"). Contrast at least 4.5:1 for text.
4. Fixed tags, exactly as written: `On-chain` against `Policy`; before approval `Simulated as vault`,
   `Not simulated`, `Contradicted`, and for keeper venues the line "Request simulated · fill by keeper"
   (a position is never shown as confirmed before the keeper fills it); at execute
   `Execute check passed` or `Execute check failed`; `Experimental` on Percolator; provider chips with
   their age. Tags use `type.tag` on the wash of their hue.
5. Every signature uses hold-to-confirm. A Stop verdict, a contradicted simulation, a governance change
   or a config proposal created by an agent key needs an explicit acknowledgement first (a checkbox in
   `stop.base` above the dock, then the longer hold). An endpoint mismatch or a failed execute check
   cannot be acknowledged: the button stays locked and says why.
6. Each UI pull request lists every on-screen word. Each screen has an id used in acceptance tests and a
   spec at desktop and at 390 px.

Also binding, from the craft notes: one filled primary action per view; 12 px between adjacent bordered
controls; sentence case for every string; errors say what happened and how to fix it, next to where it
happened; empty states say what appears here and offer one action; one term per thing across a flow;
truncation only with an ellipsis and a path to the full value, never for money or a name to verify;
skeletons built from the real component so nothing jumps when data arrives.

## 11. Numbers in this profile that differ from the craft notes

Reported once; the project value stands.

| Craft note | Project value | Why |
| --- | --- | --- |
| 12 px minimum text size | 10 to 11.5 px for uppercase placards, tab labels, table heads, tags, badges and mono times, axes and chips | The entry's paperwork voice; none of these carries a value a person verifies |
| Body 15 to 17 px | 15 px | Lower end, kept |
| Weight 400 or heavier below 18 px | 340 for the light half of the wordmark | Lettering, not text |
| Icon buttons have a 44 to 48 px visible size or padding | 40 px visible, hit area padded to `layout.touchTarget` | Visible size from the entry; the target rule holds |
| View enter animation on every page change (in the entry) | Removed for tab switches | Craft: no animation on actions repeated many times a day |
| Splash with the darts flying in (in the entry) | Not used | Craft: nothing stands between the person and the content |
