# OpenSquadron design profile

The binding reference for every screen on web, Android and iOS. Values live in one file,
`packages/ui-tokens/tokens.json`; this profile names them, gives their rules and lists their
measured contrast in both palettes. Tables between `generated` markers are written from the tokens
by `node packages/ui-tokens/src/cli/assets.ts` and checked by the package tests. The drawn reference
is `docs/design/reference.html`; the work that moves the kit and the apps onto this look is listed in
`docs/design/profile/ONYX-DELTA.md`.

## 1. Design intent

Ink and paper. The treasury reads like a signed document, in Night (blue-black ink) or Day
(parchment), with one ultramarine accent, light figures as the hero and tabular numerals with a true
minus sign wherever money appears. A person reads before they sign: each proposal opens with its
pre-flight checks, a plain sentence of what it does, the simulated balance changes, and a hold button
with a ticked fill. The agent is hatched, never solid. Colour carries state and nothing else.

| Target | Value | Tolerance | Token |
| --- | --- | --- | --- |
| The one number a screen answers (net asset value) | 48 px phone, 60 px from 720 px, weight 300 | exact | `type.display` |
| Body text | 16 px, weight 400, line height 1.5 | exact | `type.body` |
| Text contrast | at least 4.5:1 against every surface it sits on, in both palettes | none below | `color.text.*`, `color.*.text` |
| Icons, control edges, focus ring | at least 3:1 | none below | `color.icon.*`, `color.focus`, `color.you.base` |
| Hit target | at least 48 dp Android, 44 pt iOS, 48 px touch web (44 px with a fine pointer from 1100 px) | none below | `layout.touchTarget`, `layout.touchTargetIos` |
| Primary control height | 52 px; small controls 48 px; the hold 64 px | 0 | `layout.controlHeight`, `layout.controlHeightSmall`, `layout.holdHeight` |
| Phone gutter at 390 px | 20 px each side, one column | 0 | `layout.gutterPhone` |
| Desktop frame (1100 px and wider) | sidebar 272 px, content padding 40 px, content at most 1320 px | 0 | `layout.sidebar`, `layout.gutterDesktop`, `layout.contentMax` |
| Rhythm | 8 px within a group, 36 px before a section head | 0 | `layout.groupGap`, `layout.sectionGapPhone`, `layout.sectionGapDesktop` |
| Press feedback | scale 0.96 (buttons), 0.94 (icon buttons, tabs), 0.97 (chips), 0.985 (the hold) over 140 ms | 0 | `motion.pressScale*`, `motion.pressMs` |
| Hold to approve | 1150 ms of continuous fill; 2300 ms after an acknowledged warning; drains in 359 ms | 0 | `motion.holdToConfirmMs`, `motion.holdToConfirmFlaggedMs`, `motion.holdReleaseMs` |
| UI motion | 300 ms at most for a sheet, 260 ms for a view; values being read never move | none above | `motion.*` |
| Hues | one meaning each: ink fact, ultramarine you, green cleared, amber look twice, red stop; the agent is a hatch | none | `color.*` |

## 2. Where the look comes from

The look is the Onyx entry of the design bake-off (`onyx-c3w`, page and `concept.md`), chosen by the
owner as the base. Its values, anatomy and motion are copied exactly, in both of its themes. Three
pieces come from two other entries, lifted exactly and restated only in Onyx's colours and type:

| Piece | From | Restated as | Section |
| --- | --- | --- | --- |
| Mark and word mark | Topaz (`r2/topaz-h5v`) | Topaz's four darts and its "OPEN" light, "SQUADRON" heavy lettering, in Onyx's ink (`color.text.primary`) | 10 |
| Loading animation | Topaz's splash | Onyx's page (`color.surface.base`) and ink; Topaz's own timings and easing | 9 |
| Member count in the header and at the top of the squadron page | Garnet (`garnet-7k2`) | Garnet's chevrons and sizes; Garnet's ink, faint and cyan become Onyx's `text.primary`, `text.muted` and accent | 11 |

Nothing else is taken from any entry. Where Onyx has no answer, the profile extends in Onyx's own
language; each such place is listed in `ONYX-DELTA.md`, section (e).

A different look changes token values only: edit `tokens.json`, run
`npm -w @opensquadron/ui-tokens run build` (CSS, Kotlin, Swift) and
`node packages/ui-tokens/src/cli/assets.ts` (mark, word mark, icons, these tables). No screen code names
a value.

### 2.1 Role names

Token version 4 keeps every role name of version 3, so code written against any earlier name still
compiles; only values change. Roles added for Onyx:

| Added role | Onyx value | Use |
| --- | --- | --- |
| `color.surface.field` | `--s2` | Inputs, raised tags, the agent's tile under its hatch |
| `color.line.emphasis` | `--line-2` | Control rings, avatar rings, the hold's ring |
| `color.you.line` | `--acc-line` | The accent ring of the "after" diff box, the seal disc, the slider thumb halo |
| `color.machine.hatch` | `--hatch` | The agent's stripes, 1 px every 5 px at 135 degrees |
| `color.pressed` | `--pressed` | Pressed and hovered rows and icon buttons |
| `color.scrim` | `--scrim` | Behind a sheet or dialog |
| `color.chart.area` | `--chart-a` | Fill under the net asset value line |
| `elevation.toast` | toast shadow | Toasts |
| `radius.tag`, `radius.inner` | 6 px, `--r-in` 8 px | Tags; hex blocks and inner wells |
| `stroke.arrowhead` | 1.3 | Approval formation outlines |
| `layout.tabletMin`, `layout.detailSideMin`, `layout.gutterTablet`, `layout.holdHeight` | 720, 1680, 32, 64 px | Onyx's breakpoints, the tablet gutter, the hold |
| `motion.dialogMs`, `motion.scrimMs`, `motion.viewInMs`, `motion.viewOutMs`, `motion.toastMs`, `motion.stampMs`, `motion.spinMs` | 260, 220, 260, 200, 200, 420, 800 ms | Onyx's dialog, scrim, view, toast, seal and spinner timings |
| `motion.pressScaleIcon`, `motion.pressScaleChip`, `motion.pressScaleHold`, `motion.viewInShift`, `motion.viewOutShift`, `motion.ease.exit` | 0.94, 0.97, 0.985, 14 px, -10 px, `cubic-bezier(.4,0,1,1)` | Onyx's press scales, view shifts and the sheet's exit curve |
| `type.wordmarkSplash`, `type.wordmarkSplashLight`, `type.memberLine`, `type.memberName`, `type.memberCount` | see section 5 | The picked pieces |
| `font.family.brand`, `font.face.*` | Archivo, and one entry per shipped file | The word mark's lettering; the font files per family |
| `day` | `{ color, elevation }` | The day palette under the same role names |
| `splash.*`, `formation.*`, `wordmark.*` | see sections 9 to 11 | The picked pieces |

## 3. Outputs

| File | For | Written by |
| --- | --- | --- |
| `packages/ui-tokens/out/tokens.css` | Web: custom properties for both palettes, the font faces, one `.type-<role>` class per type role | `npm -w @opensquadron/ui-tokens run build` |
| `packages/ui-tokens/out/Tokens.kt` | Android: Compose constants; `OsColor` and `OsElevation` (night), `OsColorDay` and `OsElevationDay` | same |
| `packages/ui-tokens/out/Tokens.swift` | iOS: SwiftUI constants; `OSColor` and `OSElevation` (night), `OSColorDay` and `OSElevationDay` | same |
| `packages/ui-tokens/fonts/` | OS Sans, OS Mono and Archivo; WOFF2 for the web, TTF for Android and iOS, with their licences | committed |
| `packages/ui-tokens/brand/` | mark, word mark and signer glyph for day and night, app icon (SVG, 1024 and 512 px PNG, Android adaptive icon) | `node packages/ui-tokens/src/cli/assets.ts` |

The palette follows the system setting. In CSS, `:root` holds the night palette (the default when the
system states no preference, as in Onyx); `@media (prefers-color-scheme: light)` applies the day
palette unless the root carries `data-theme="night"`, and `:root[data-theme="day"]` forces day. Both
palettes use the same variable names, so components never name a theme. On the phones, pick
`OsColor`/`OsColorDay` (`OSColor`/`OSColorDay`) from the system dark-mode flag.

`--check` on either command writes nothing and exits 1 when a file differs from what the tokens
produce. CSS variable names follow the web shell's rule (`color.*` to `--color-*`, `space.<n>` to
`--spacing-<n>`, `font.size.*` to `--text-*`, other paths to `--<kebab path>`; durations drop the
`Ms` suffix and carry `ms`).

## 4. Colour

### 4.1 Meanings

A hue appears only on the thing whose state it describes, and always with a second cue: a word, a
glyph or a shape (the health shapes are a circle, a triangle and a diamond).

| Hue | Roles | Means | Never |
| --- | --- | --- | --- |
| Ink | `text.primary`, `icon.primary`, `machine.*` | Facts, and the agent's words; every number in ink is read from the chain | Decoration |
| Ultramarine | `you.*`, `focus`, `signer.signed`, `signer.yourSlot`, `signer.cleared`, `chart.area` | The one accent: primary buttons, your turn, approvals given, selection, the net asset value line | Status of anything else |
| Hatch | `machine.hatch` on `surface.field` | The agent: its tile, avatar and tag are striped, never solid | A signature, an approval or a button that signs |
| Green | `cleared.*`, `verdict.pass`, `verdict.passWash`, `pnl.up` | Cleared: checks passed, executed, a gain | Brand or decoration |
| Amber | `caution.*`, `verdict.review`, `verdict.reviewWash` | Look twice: experimental venues, stale data, a warning to acknowledge | Words on an amber fill |
| Red | `stop.*`, `verdict.stop`, `verdict.stopWash`, `signer.rejected`, `pnl.down` | Stop: a contradicted simulation, a failed check; a loss | Decoration |

Surfaces (Onyx's names in brackets): `surface.base` the page (`--bg`), `surface.raised` and
`surface.overlay` cards and sheets (`--s1`), `surface.field` inputs and raised tags (`--s2`),
`surface.inset`, `surface.secondary` and `surface.sunken` tracks, tiles, segmented controls and the
neutral button (`--s3`), `surface.glass` the opaque top bar and action bar (Onyx uses the page colour,
no blur). Lines: `line.subtle` card rings and row rules (`--line`), `line.emphasis` control rings
(`--line-2`), `line.strong` and `line.tick` outlines and ticks (`--line-3`), `line.marker` major ticks
(`--tx3`).

Each status hue has `base` (Onyx's `-f` fill: icons, check discs, bars), `surface` (the wash behind a
tag or banner) and `text` (words in that hue). `text.inverse` is the colour of words and glyphs on an
accent or status fill.

### 4.2 Roles and measured contrast

Every pairing is measured in both palettes. A translucent wash is composited over the page and over a
card and the lower ratio counts; a translucent rule is composited over the surface it sits on. Ratios
are rounded down. "Cue" rows are status fills that Onyx always draws beside a word or with a shape of
their own; they are reported against 3:1, not enforced, because the values are Onyx's own.

<!-- generated:colour -->
| Role | Needs | Night | Lowest | Result | Day | Lowest | Result | Measured against |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `text.primary` | 4.5 (text) | `#ECE9E0` | 11.83 | pass | `#15171D` | 12.59 | pass | night: surface.base 16.10, surface.raised 15.16, surface.field 14.03, surface.secondary 12.43, surface.sunken 12.43, surface.inset 12.43, surface.overlay 15.16, you.surface 11.83, you.wash 11.83, machine.surface 14.03, machine.wash 14.03, cleared.surface 11.98, verdict.passWash 11.98, caution.surface 12.01, verdict.reviewWash 12.01, stop.surface 12.13, verdict.stopWash 12.13; day: surface.base 14.75, surface.raised 16.56, surface.field 17.45, surface.secondary 13.18, surface.sunken 13.18, surface.inset 13.18, surface.overlay 16.56, you.surface 12.64, you.wash 12.64, machine.surface 17.45, machine.wash 17.45, cleared.surface 12.80, verdict.passWash 12.80, caution.surface 12.67, verdict.reviewWash 12.67, stop.surface 12.59, verdict.stopWash 12.59 |
| `text.secondary` | 4.5 (text) | `#A6AAB7` | 6.19 | pass | `#464C58` | 6.06 | pass | night: surface.base 8.42, surface.raised 7.93, surface.field 7.34, surface.secondary 6.50, surface.sunken 6.50, surface.inset 6.50, surface.overlay 7.93, you.surface 6.19, you.wash 6.19, machine.surface 7.34, machine.wash 7.34, cleared.surface 6.27, verdict.passWash 6.27, caution.surface 6.29, verdict.reviewWash 6.29, stop.surface 6.35, verdict.stopWash 6.35; day: surface.base 7.10, surface.raised 7.97, surface.field 8.40, surface.secondary 6.34, surface.sunken 6.34, surface.inset 6.34, surface.overlay 7.97, you.surface 6.08, you.wash 6.08, machine.surface 8.40, machine.wash 8.40, cleared.surface 6.16, verdict.passWash 6.16, caution.surface 6.10, verdict.reviewWash 6.10, stop.surface 6.06, verdict.stopWash 6.06 |
| `text.muted` | 4.5 (text) | `#8B91A1` | 4.78 | pass | `#596070` | 4.63 | pass | night: surface.base 6.20, surface.raised 5.84, surface.field 5.40, surface.secondary 4.78, surface.sunken 4.78, surface.inset 4.78, surface.overlay 5.84; day: surface.base 5.19, surface.raised 5.82, surface.field 6.13, surface.secondary 4.63, surface.sunken 4.63, surface.inset 4.63, surface.overlay 5.82 |
| `text.inverse` | 4.5 (text) | `#0A0C12` | 7.40 | pass | `#F8F6EF` | 6.45 | pass | night: text.primary 16.10, you.base 8.24, you.strong 10.93, verdict.stop 7.40; day: text.primary 16.56, you.base 6.91, you.strong 9.61, verdict.stop 6.45 |
| `you.text` | 4.5 (text) | `#93A2FF` | 6.05 | pass | `#2A3EDB` | 5.27 | pass | night: surface.base 8.24, surface.raised 7.76, surface.field 7.18, surface.secondary 6.36, surface.sunken 6.36, surface.inset 6.36, you.surface 6.05, you.wash 6.05; day: surface.base 6.15, surface.raised 6.91, surface.field 7.27, surface.secondary 5.50, surface.sunken 5.50, surface.inset 5.50, you.surface 5.27, you.wash 5.27 |
| `you.strong` | 4.5 (text) | `#B4BEFF` | 8.03 | pass | `#1B2BB0` | 7.33 | pass | night: surface.base 10.93, surface.raised 10.30, you.surface 8.03; day: surface.base 8.56, surface.raised 9.61, you.surface 7.33 |
| `machine.text` | 4.5 (text) | `#ECE9E0` | 12.43 | pass | `#15171D` | 13.18 | pass | night: surface.base 16.10, surface.raised 15.16, surface.field 14.03, surface.secondary 12.43, surface.sunken 12.43, surface.inset 12.43, machine.surface 14.03, machine.wash 14.03; day: surface.base 14.75, surface.raised 16.56, surface.field 17.45, surface.secondary 13.18, surface.sunken 13.18, surface.inset 13.18, machine.surface 17.45, machine.wash 17.45 |
| `machine.strong` | 4.5 (text) | `#ECE9E0` | 12.43 | pass | `#15171D` | 13.18 | pass | night: surface.base 16.10, surface.raised 15.16, surface.field 14.03, surface.secondary 12.43, surface.sunken 12.43, surface.inset 12.43, machine.surface 14.03; day: surface.base 14.75, surface.raised 16.56, surface.field 17.45, surface.secondary 13.18, surface.sunken 13.18, surface.inset 13.18, machine.surface 17.45 |
| `cleared.text` | 4.5 (text) | `#5CCB95` | 7.22 | pass | `#126340` | 5.20 | pass | night: surface.base 9.71, surface.raised 9.14, surface.field 8.46, surface.secondary 7.49, surface.sunken 7.49, surface.inset 7.49, cleared.surface 7.22; day: surface.base 5.99, surface.raised 6.73, surface.field 7.09, surface.secondary 5.35, surface.sunken 5.35, surface.inset 5.35, cleared.surface 5.20 |
| `caution.text` | 4.5 (text) | `#E9B24F` | 7.60 | pass | `#7F4C00` | 5.06 | pass | night: surface.base 10.18, surface.raised 9.59, surface.field 8.87, surface.secondary 7.86, surface.sunken 7.86, surface.inset 7.86, caution.surface 7.60; day: surface.base 5.89, surface.raised 6.61, surface.field 6.96, surface.secondary 5.26, surface.sunken 5.26, surface.inset 5.26, caution.surface 5.06 |
| `stop.text` | 4.5 (text) | `#F27D72` | 5.57 | pass | `#AD2119` | 4.90 | pass | night: surface.base 7.40, surface.raised 6.97, surface.field 6.44, surface.secondary 5.71, surface.sunken 5.71, surface.inset 5.71, stop.surface 5.57; day: surface.base 5.75, surface.raised 6.45, surface.field 6.79, surface.secondary 5.13, surface.sunken 5.13, surface.inset 5.13, stop.surface 4.90 |
| `verdict.pass` | 4.5 (text) | `#5CCB95` | 7.22 | pass | `#126340` | 5.20 | pass | night: surface.base 9.71, surface.raised 9.14, surface.field 8.46, surface.secondary 7.49, surface.sunken 7.49, surface.inset 7.49, verdict.passWash 7.22; day: surface.base 5.99, surface.raised 6.73, surface.field 7.09, surface.secondary 5.35, surface.sunken 5.35, surface.inset 5.35, verdict.passWash 5.20 |
| `verdict.review` | 4.5 (text) | `#E9B24F` | 7.60 | pass | `#7F4C00` | 5.06 | pass | night: surface.base 10.18, surface.raised 9.59, surface.field 8.87, surface.secondary 7.86, surface.sunken 7.86, surface.inset 7.86, verdict.reviewWash 7.60; day: surface.base 5.89, surface.raised 6.61, surface.field 6.96, surface.secondary 5.26, surface.sunken 5.26, surface.inset 5.26, verdict.reviewWash 5.06 |
| `verdict.stop` | 4.5 (text) | `#F27D72` | 5.57 | pass | `#AD2119` | 4.90 | pass | night: surface.base 7.40, surface.raised 6.97, surface.field 6.44, surface.secondary 5.71, surface.sunken 5.71, surface.inset 5.71, verdict.stopWash 5.57; day: surface.base 5.75, surface.raised 6.45, surface.field 6.79, surface.secondary 5.13, surface.sunken 5.13, surface.inset 5.13, verdict.stopWash 4.90 |
| `pnl.up` | 4.5 (text) | `#5CCB95` | 7.49 | pass | `#126340` | 5.35 | pass | night: surface.base 9.71, surface.raised 9.14, surface.field 8.46, surface.secondary 7.49, surface.sunken 7.49, surface.inset 7.49; day: surface.base 5.99, surface.raised 6.73, surface.field 7.09, surface.secondary 5.35, surface.sunken 5.35, surface.inset 5.35 |
| `pnl.down` | 4.5 (text) | `#F27D72` | 5.71 | pass | `#AD2119` | 5.13 | pass | night: surface.base 7.40, surface.raised 6.97, surface.field 6.44, surface.secondary 5.71, surface.sunken 5.71, surface.inset 5.71; day: surface.base 5.75, surface.raised 6.45, surface.field 6.79, surface.secondary 5.13, surface.sunken 5.13, surface.inset 5.13 |
| `focus` | 3 (graphic) | `#93A2FF` | 6.36 | pass | `#2A3EDB` | 5.50 | pass | night: surface.base 8.24, surface.raised 7.76, surface.field 7.18, surface.secondary 6.36, surface.sunken 6.36, surface.inset 6.36; day: surface.base 6.15, surface.raised 6.91, surface.field 7.27, surface.secondary 5.50, surface.sunken 5.50, surface.inset 5.50 |
| `icon.primary` | 3 (graphic) | `#ECE9E0` | 12.43 | pass | `#15171D` | 13.18 | pass | night: surface.base 16.10, surface.raised 15.16, surface.field 14.03, surface.secondary 12.43, surface.sunken 12.43, surface.inset 12.43; day: surface.base 14.75, surface.raised 16.56, surface.field 17.45, surface.secondary 13.18, surface.sunken 13.18, surface.inset 13.18 |
| `icon.secondary` | 3 (graphic) | `#A6AAB7` | 6.50 | pass | `#464C58` | 6.34 | pass | night: surface.base 8.42, surface.raised 7.93, surface.field 7.34, surface.secondary 6.50, surface.sunken 6.50, surface.inset 6.50; day: surface.base 7.10, surface.raised 7.97, surface.field 8.40, surface.secondary 6.34, surface.sunken 6.34, surface.inset 6.34 |
| `icon.muted` | 3 (graphic) | `#8B91A1` | 4.78 | pass | `#596070` | 4.63 | pass | night: surface.base 6.20, surface.raised 5.84, surface.field 5.40, surface.secondary 4.78, surface.sunken 4.78, surface.inset 4.78; day: surface.base 5.19, surface.raised 5.82, surface.field 6.13, surface.secondary 4.63, surface.sunken 4.63, surface.inset 4.63 |
| `line.marker` | 3 (graphic) | `#8B91A1` | 4.78 | pass | `#596070` | 4.63 | pass | night: surface.base 6.20, surface.raised 5.84, surface.field 5.40, surface.secondary 4.78, surface.sunken 4.78, surface.inset 4.78; day: surface.base 5.19, surface.raised 5.82, surface.field 6.13, surface.secondary 4.63, surface.sunken 4.63, surface.inset 4.63 |
| `you.base` | 3 (graphic) | `#93A2FF` | 6.05 | pass | `#2A3EDB` | 5.27 | pass | night: surface.base 8.24, surface.raised 7.76, surface.field 7.18, surface.secondary 6.36, surface.sunken 6.36, surface.inset 6.36, you.wash 6.05; day: surface.base 6.15, surface.raised 6.91, surface.field 7.27, surface.secondary 5.50, surface.sunken 5.50, surface.inset 5.50, you.wash 5.27 |
| `machine.base` | 3 (graphic) | `#ECE9E0` | 12.43 | pass | `#15171D` | 13.18 | pass | night: surface.base 16.10, surface.raised 15.16, surface.field 14.03, surface.secondary 12.43, surface.sunken 12.43, surface.inset 12.43, machine.wash 14.03; day: surface.base 14.75, surface.raised 16.56, surface.field 17.45, surface.secondary 13.18, surface.sunken 13.18, surface.inset 13.18, machine.wash 17.45 |
| `signer.signed` | 3 (graphic) | `#93A2FF` | 7.76 | pass | `#2A3EDB` | 6.15 | pass | night: surface.base 8.24, surface.raised 7.76; day: surface.base 6.15, surface.raised 6.91 |
| `signer.yourSlot` | 3 (graphic) | `#93A2FF` | 7.76 | pass | `#2A3EDB` | 6.15 | pass | night: surface.base 8.24, surface.raised 7.76; day: surface.base 6.15, surface.raised 6.91 |
| `signer.cleared` | 3 (graphic) | `#93A2FF` | 7.76 | pass | `#2A3EDB` | 6.15 | pass | night: surface.base 8.24, surface.raised 7.76; day: surface.base 6.15, surface.raised 6.91 |
| `signer.gate` | 3 (graphic) | `#8B91A1` | 5.84 | pass | `#596070` | 5.19 | pass | night: surface.base 6.20, surface.raised 5.84; day: surface.base 5.19, surface.raised 5.82 |
| `brand.mark` | 3 (graphic) | `#ECE9E0` | 16.10 | pass | `#EDE9DD` | 14.75 | pass | night: brand.tile 16.10; day: brand.tile 14.75 |
| `cleared.base` | 3 (with its word) | `#5CCB95` | 9.14 | pass | `#1C8856` | 3.67 | pass | night: surface.base 9.71, surface.raised 9.14; day: surface.base 3.67, surface.raised 4.12 |
| `caution.base` | 3 (with its word) | `#E9B24F` | 9.59 | pass | `#C27E0A` | 2.75 | below 3, beside its word | night: surface.base 10.18, surface.raised 9.59; day: surface.base 2.75, surface.raised 3.09 |
| `stop.base` | 3 (with its word) | `#F27D72` | 6.97 | pass | `#C3342A` | 4.49 | pass | night: surface.base 7.40, surface.raised 6.97; day: surface.base 4.49, surface.raised 5.05 |
| `signer.rejected` | 3 (with its word) | `#F27D72` | 6.97 | pass | `#C3342A` | 4.49 | pass | night: surface.base 7.40, surface.raised 6.97; day: surface.base 4.49, surface.raised 5.05 |
| `signer.open` | none (structure) | `rgba(236,233,224,.42)` | 3.55 | reported | `rgba(21,23,29,.46)` | 2.88 | reported | night: surface.base 3.55, surface.raised 3.56; day: surface.base 2.88, surface.raised 2.95 |
| `line.subtle` | none (structure) | `rgba(236,233,224,.09)` | 1.19 | reported | `rgba(21,23,29,.11)` | 1.24 | reported | night: surface.base 1.19, surface.raised 1.23; day: surface.base 1.24, surface.raised 1.24 |
| `line.strong` | none (structure) | `rgba(236,233,224,.42)` | 3.55 | reported | `rgba(21,23,29,.46)` | 2.88 | reported | night: surface.base 3.55, surface.raised 3.56; day: surface.base 2.88, surface.raised 2.95 |
| `line.emphasis` | none (structure) | `rgba(236,233,224,.17)` | 1.50 | reported | `rgba(21,23,29,.19)` | 1.48 | reported | night: surface.base 1.50, surface.raised 1.56; day: surface.base 1.48, surface.raised 1.48 |
| `line.tick` | none (structure) | `rgba(236,233,224,.42)` | 3.55 | reported | `rgba(21,23,29,.46)` | 2.88 | reported | night: surface.base 3.55, surface.raised 3.56; day: surface.base 2.88, surface.raised 2.95 |
| `you.line` | none (structure) | `rgba(147,162,255,.45)` | 2.53 | reported | `rgba(42,62,219,.40)` | 1.94 | reported | night: surface.base 2.53, surface.raised 2.54; day: surface.base 1.94, surface.raised 2.00 |
<!-- /generated:colour -->

Translucent overlays (`surface.glass` when used as a bar, `machine.hatch`, `pressed`, `scrim`,
`chart.area`) are laid over a surface and are not measured on their own; what sits on them is measured
on the surface beneath.

### 4.3 Where Onyx's values sit below a minimum

Onyx's values ship unchanged. One pairing falls below its minimum and is kept with its condition:

| Role | Palette | Measured | Kept because |
| --- | --- | --- | --- |
| `caution.base` (`--warn-f` `#C27E0A`) | day | 2.75:1 on the page | It fills check discs, health triangles, bars and the hold's warn ring, always beside the amber word in `caution.text` (`#7F4C00`, which passes 4.5:1) or with the triangle shape. It never carries words. |

## 5. Type

### 5.1 Families

| Family | Role | Source | Licence | Weights shipped |
| --- | --- | --- | --- | --- |
| OS Sans | `font.family.sans`: every word and number | Lato 2.015, subset and renamed (Lato's licence reserves its name for unmodified copies) | SIL Open Font License 1.1 | 300, 400, 600, 700, 900 |
| OS Mono | `font.family.mono`: keys, program ids, hex | DejaVu Sans Mono 2.37, subset and renamed as its licence requires (Onyx itself named it OS Mono) | Bitstream Vera licence | 400, 700 |
| Archivo | `font.family.brand`: the word mark only | Archivo 2.001, variable | SIL Open Font License 1.1 | 100 to 900, width 62% to 125% |

Every number uses tabular lining figures (`font-variant-numeric: tabular-nums lining-nums`) and the
true minus sign. Onyx's `.mono` is set at 0.8125 of the surrounding size with no tracking.

### 5.2 Roles

<!-- generated:type -->
| Role | Family | Size px (phone; desktop; narrow) | Weight | Width | Line height | Tracking | Case | Used for |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `type.display` | OS Sans (Lato) | 48, desktop 60, narrow 48 | 300 | 100% | 1.04 | -0.025 em | as written | The one number a screen answers: net asset value (Onyx .t-display) |
| `type.metric` | OS Sans (Lato) | 24 | 600 | 100% | 1.1 | -0.01 em | as written | Figures in a stat block: reserves, runway, exposure (.stat .v) |
| `type.title` | OS Sans (Lato) | 28, desktop 32 | 600 | 100% | 1.12 | -0.015 em | as written | Page title in screen specs; the values of pageTitle |
| `type.pageTitle` | OS Sans (Lato) | 28, desktop 32 | 600 | 100% | 1.12 | -0.015 em | as written | Screen title (.ph h1) |
| `type.detailTitle` | OS Sans (Lato) | 24, desktop 28 | 600 | 100% | 1.2 | -0.012 em | as written | Proposal title on the detail screen (.dh h1) |
| `type.figure` | OS Sans (Lato) | 20 | 600 | 100% | 1.15 | -0.01 em | as written | A key figure beside a chart or in a venue head (.vstats .v, .quorum .q) |
| `type.value` | OS Sans (Lato) | 16 | 700 | 100% | 1.3 | 0 em | as written | Amounts at the end of a row (.prow .am, .arow .va) |
| `type.heading` | OS Sans (Lato) | 18 | 600 | 100% | 1.3 | 0 em | as written | Section heads and sheet sections (.sh h2, .t-head) |
| `type.squadName` | OS Sans (Lato) | 15 | 600 | 100% | 1.2 | 0 em | as written | Squadron name in the header, over the member count (Garnet's header, restated) |
| `type.rowTitle` | OS Sans (Lato) | 16 | 600 | 100% | 1.3 | 0 em | as written | Proposal row title, two lines at most (.prow .ti) |
| `type.label` | OS Sans (Lato) | 15 | 600 | 100% | 1.3 | 0 em | as written | Row, check and member names (.t-label) |
| `type.body` | OS Sans (Lato) | 16 | 400 | 100% | 1.5 | 0 em | as written | Running text and the decoded sentences (.t-body) |
| `type.bodySmall` | OS Sans (Lato) | 14 | 400 | 100% | 1.45 | 0 em | as written | Callouts, banners, popovers, the count's unit (.banner .bd, .pop) |
| `type.caption` | OS Sans (Lato) | 13 | 400 | 100% | 1.4 | 0 em | as written | Secondary line under a name or value (.t-cap, .prow .me) |
| `type.button` | OS Sans (Lato) | 16 | 700 | 100% | 1.1 | 0.002 em | as written | Button labels (.btn); the hold label is 700 17 px (.hold .lb) |
| `type.buttonSmall` | OS Sans (Lato) | 15 | 700 | 100% | 1.1 | 0.002 em | as written | Small button labels (.btn.sm) |
| `type.placard` | OS Sans (Lato) | 12 | 700 | 100% | 1.2 | 0.07 em | upper | Eyebrows and detail section heads (.t-eye, .sec>h3) |
| `type.tabLabel` | OS Sans (Lato) | 12 | 600 | 100% | 1 | 0 em | as written | Phone tab bar labels (.tab) |
| `type.tableHead` | OS Sans (Lato) | 12 | 700 | 100% | 1.2 | 0.06 em | upper | Table column heads (.tbl th) |
| `type.tag` | OS Sans (Lato) | 12 | 600 | 100% | 1 | 0 em | as written | Tags and chips (.tag) |
| `type.wordmark` | Archivo | 14.5 | 800 | 125% | 1 | 0.03 em | upper | Word mark, heavy half (SQUADRON), Topaz's lettering |
| `type.wordmarkLight` | Archivo | 14.5 | 340 | 125% | 1 | 0.03 em | upper | Word mark, light half (OPEN), Topaz's lettering |
| `type.wordmarkSplash` | Archivo | 20 | 800 | 125% | 1 | 0.04 em | upper | Word mark on the loading screen, heavy half (Topaz's splash) |
| `type.wordmarkSplashLight` | Archivo | 20 | 340 | 125% | 1 | 0.04 em | upper | Word mark on the loading screen, light half (Topaz's splash) |
| `type.callsign` | OS Sans (Lato) | 13 | 700 | 100% | 1.4 | 0 em | as written | Proposal number in a row's meta line (.prow .num) |
| `type.mono` | OS Mono (DejaVu Sans Mono) | 12.5 | 400 | 100% | 1.2 | 0 em | as written | Addresses, signatures, program ids in screen specs; the values of identifier |
| `type.identifier` | OS Mono (DejaVu Sans Mono) | 12.5 | 400 | 100% | 1.2 | 0 em | as written | Addresses, program ids, signatures, with copy (.key) |
| `type.monoData` | OS Mono (DejaVu Sans Mono) | 13 | 400 | 100% | 1.3 | 0 em | as written | Keys beside an avatar, exact facts in a row (.keychip .mono) |
| `type.monoField` | OS Mono (DejaVu Sans Mono) | 13 | 400 | 100% | 1.7 | 0.01 em | as written | A full key in groups of four (.keyfull) |
| `type.monoSmall` | OS Mono (DejaVu Sans Mono) | 12 | 400 | 100% | 1.2 | 0 em | as written | Provider ages and small machine values (.tag.prov .mono) |
| `type.monoMicro` | OS Mono (DejaVu Sans Mono) | 12 | 400 | 100% | 1 | 0 em | as written | Smallest machine values; Onyx's smallest mono size is 12 px |
| `type.raw` | OS Mono (DejaVu Sans Mono) | 12.5 | 400 | 100% | 1.6 | 0 em | as written | Raw instruction data in hex (.rawb .hex) |
| `type.badge` | OS Sans (Lato) | 12 | 700 | 100% | 1.667 | 0 em | as written | Count badges on tabs, nav items and section heads (.bdg, .cnt) |
| `type.memberLine` | OS Sans (Lato) | 12 | 400 | 100% | 1.2 | 0 em | as written | The member count line in the header (Garnet's header, restated) |
| `type.memberName` | OS Sans (Lato) | 12.5 | 600 | 100% | 1.2 | 0 em | as written | Member names under the formation at the top of the squadron page (Garnet, restated) |
| `type.memberCount` | OS Sans (Lato) | 22 | 600 | 100% | 1.15 | 0 em | as written | "2 of 3" under the formation at the top of the squadron page (Garnet, restated) |
<!-- /generated:type -->

### 5.3 Rules

- One `type.display` per screen: light 300, cents at half size raised 0.52 em in `text.secondary`, the
  currency sign light in `text.secondary`.
- Headings descend: `pageTitle` (28 px, 32 px from 720 px), `detailTitle` (24 px, 28 px), `heading`
  (18 px), `label` (15 px). Eyebrows and detail section heads are `placard`: 12 px, 700, 0.07 em,
  uppercase from style, written in sentence case in the source.
- Identifiers a person compares before signing use `type.identifier` (12.5 px mono) with copy.
- Running text at most 60 characters a line (`layout.proseMax`). Inputs are 16 px.
- Weights under 400 appear only at 18 px and larger (the display figures) and in the word mark's
  light half, which is lettering.

## 6. Grid and layout

Breakpoints are Onyx's: below `layout.tabletMin` (720 px) is the phone; from 720 px the tablet
(gutter `layout.gutterTablet`, display and titles one step larger, stats in four columns, sheets
become centred dialogs, the tab bar a 560 px floating bar); from `layout.desktopMin` (1100 px,
also `layout.wideMin`) the desktop with the sidebar; from `layout.detailSideMin` (1680 px) a proposal
puts its approvals, flags and time lock in a 340 px side column with the actions on top. At
`layout.narrowMax` (359 px) and below buttons tighten to 12 px padding and 15 px labels.

Phone (`layout.phoneWidth` 390 px reference): one column inside `layout.gutterPhone` (spec name
`layout.gutter`) 20 px gutters; top bar `layout.appBar` (spec name `layout.appbarHeight`) 60 px
plus the safe area; tab bar `layout.tabBar` (spec name `layout.tabbarHeight`) 64 px plus the safe
area; the action bar is fixed above the tab bar with a hairline on top. Sheets rise from the bottom
with a 24 px top radius and at most 92% of the height.

Desktop (`layout.desktopWidth` 1280 px reference): sidebar `layout.sidebar` (spec name
`layout.sideWidth`) 272 px with a 1 px rule; sticky top bar `layout.topBar` (spec name
`layout.topbarHeight`) 72 px; content padding `layout.gutterDesktop` (spec name `layout.gutterWide`)
40 px, at most `layout.contentMax` 1320 px. Overview: a main column beside a 380 px "Needs you" aside,
`layout.columnGapWide` 40 px apart (`layout.columnGap` 24 px between stacked blocks below that).
Proposals: a sticky list `layout.queueMin` to `layout.queueMax` (392 px) beside the detail, 40 px
apart; the detail reads at most `layout.detailMax` 780 px. Sheets become dialogs at most
`layout.readingMax` 560 px wide.

Section heads sit `layout.sectionGapPhone` and `layout.sectionGapDesktop` (36 px) below the block
before them and `layout.sectionHeadGap` (8 px) above their card; groups inside a card are
`layout.groupGap` 8 px apart; cards pad `layout.cardPadding` 16 px. The hero pads
`layout.heroPaddingPhone` and `layout.heroPaddingDesktop` 8 px. Controls: `layout.controlHeight`
52 px, `layout.controlHeightSmall` 48 px, `layout.holdHeight` 64 px, `layout.chipHeight` 44 px
(segments and range buttons), `layout.tagHeight` 24 px, `layout.iconButton` 48 px with
`layout.icon` 24 px and `layout.iconSmall` 16 px icons, `layout.avatar` 32 px. Targets:
`layout.touchTarget` 48 and `layout.touchTargetIos` 44. Onyx has no strip edge: `layout.stripEdge`
is 0.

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
| `radius.sm` | 12 px | `--radius-sm` |
| `radius.md` | 16 px | `--radius-md` |
| `radius.lg` | 24 px | `--radius-lg` |
| `radius.pill` | 999 px | `--radius-pill` |
| `radius.nav` | 12 px | `--radius-nav` |
| `radius.segment` | 14 px | `--radius-segment` |
| `radius.segmentThumb` | 10 px | `--radius-segment-thumb` |
| `radius.toast` | 24 px | `--radius-toast` |
| `radius.bubble` | 12 px | `--radius-bubble` |
| `radius.tag` | 6 px | `--radius-tag` |
| `radius.inner` | 8 px | `--radius-inner` |
| `stroke.hairline` | 1 px | `--stroke-hairline` |
| `stroke.emphasis` | 1.5 px | `--stroke-emphasis` |
| `stroke.focus` | 2 px | `--stroke-focus` |
| `stroke.focusOffset` | 2 px | `--stroke-focus-offset` |
| `stroke.indicator` | 3 px | `--stroke-indicator` |
| `stroke.stripEdge` | 0 px | `--stroke-strip-edge` |
| `stroke.icon` | 1.6 px | `--stroke-icon` |
| `stroke.iconStatus` | 1.6 px | `--stroke-icon-status` |
| `stroke.chart` | 2 px | `--stroke-chart` |
| `stroke.signerOpen` | 1.5 px | `--stroke-signer-open` |
| `stroke.signerYourSlot` | 1.5 px | `--stroke-signer-your-slot` |
| `stroke.gate` | 1 px | `--stroke-gate` |
| `stroke.arrowhead` | 1.3 px | `--stroke-arrowhead` |
| `layout.phoneWidth` | 390 px | `--layout-phone-width` |
| `layout.desktopWidth` | 1280 px | `--layout-desktop-width` |
| `layout.touchTarget` | 48 px | `--layout-touch-target` |
| `layout.touchTargetIos` | 44 px | `--layout-touch-target-ios` |
| `layout.narrowMax` | 359 px | `--layout-narrow-max` |
| `layout.tabletMin` | 720 px | `--layout-tablet-min` |
| `layout.desktopMin` | 1100 px | `--layout-desktop-min` |
| `layout.wideMin` | 1100 px | `--layout-wide-min` |
| `layout.detailSideMin` | 1680 px | `--layout-detail-side-min` |
| `layout.gutterPhone` | 20 px | `--layout-gutter-phone` |
| `layout.gutterDesktop` | 40 px | `--layout-gutter-desktop` |
| `layout.gutter` | 20 px | `--layout-gutter` |
| `layout.gutterWide` | 40 px | `--layout-gutter-wide` |
| `layout.gutterTablet` | 32 px | `--layout-gutter-tablet` |
| `layout.contentMax` | 1320 px | `--layout-content-max` |
| `layout.sidebar` | 272 px | `--layout-sidebar` |
| `layout.sideWidth` | 272 px | `--layout-side-width` |
| `layout.appBar` | 60 px | `--layout-app-bar` |
| `layout.appbarHeight` | 60 px | `--layout-appbar-height` |
| `layout.topBar` | 72 px | `--layout-top-bar` |
| `layout.topbarHeight` | 72 px | `--layout-topbar-height` |
| `layout.tabBar` | 64 px | `--layout-tab-bar` |
| `layout.tabbarHeight` | 64 px | `--layout-tabbar-height` |
| `layout.detailMax` | 780 px | `--layout-detail-max` |
| `layout.readingMax` | 560 px | `--layout-reading-max` |
| `layout.queueMin` | 392 px | `--layout-queue-min` |
| `layout.queueMax` | 392 px | `--layout-queue-max` |
| `layout.columnGap` | 24 px | `--layout-column-gap` |
| `layout.columnGapWide` | 40 px | `--layout-column-gap-wide` |
| `layout.sectionGapPhone` | 36 px | `--layout-section-gap-phone` |
| `layout.sectionGapDesktop` | 36 px | `--layout-section-gap-desktop` |
| `layout.sectionHeadGap` | 8 px | `--layout-section-head-gap` |
| `layout.groupGap` | 8 px | `--layout-group-gap` |
| `layout.cardPadding` | 16 px | `--layout-card-padding` |
| `layout.heroPaddingPhone` | 8 px | `--layout-hero-padding-phone` |
| `layout.heroPaddingDesktop` | 8 px | `--layout-hero-padding-desktop` |
| `layout.controlHeight` | 52 px | `--layout-control-height` |
| `layout.controlHeightSmall` | 48 px | `--layout-control-height-small` |
| `layout.holdHeight` | 64 px | `--layout-hold-height` |
| `layout.stripEdge` | 0 px | `--layout-strip-edge` |
| `layout.chipHeight` | 44 px | `--layout-chip-height` |
| `layout.tagHeight` | 24 px | `--layout-tag-height` |
| `layout.iconButton` | 48 px | `--layout-icon-button` |
| `layout.icon` | 24 px | `--layout-icon` |
| `layout.iconSmall` | 16 px | `--layout-icon-small` |
| `layout.avatar` | 32 px | `--layout-avatar` |
| `layout.proseMax` | 60ch | `--layout-prose-max` |
<!-- /generated:layout -->

Spacing is a 4 px scale (`space.1` to `space.8`); the layout roles above are the only other gaps.
Radii: cards 16 (`radius.md`), buttons, inputs, tiles and nav items 12 (`radius.sm`), sheets and
toasts 24 (`radius.lg`), segmented controls 14 with 10 px thumbs, tags 6, inner wells 8, pills and
avatars round.

## 7. Surfaces, lines and elevation

- A card is `surface.raised` with a 1 px `line.subtle` ring drawn as a shadow (`elevation.card`), no
  border box; `radius.md`. Rows inside a card are divided by a 1 px inset rule.
- Sheets, dialogs and popovers use `elevation.lift` (a deep shadow plus a 1 px ring); toasts use
  `elevation.toast` on an inverted pill (`text.primary` fill, `surface.base` words).
- The agent is a 135-degree hatch of `machine.hatch` on `surface.field`, on its row tile, avatar and
  tag; nothing the agent does is drawn solid.
- Tags are 24 px with a 6 px radius: wash and word of their hue; `Policy` dashed in `line.strong`;
  `Experimental` dashed in amber; `Contradicted` solid red with `surface.base` words.
- Gauges are graduated: 4 px tracks on `surface.inset`, ticks in `line.strong`, major ticks in
  `line.marker`; segmented rules (time lock, health) are 3 px apart.
- The net asset value chart is a 2 px accent line over `chart.area`, grid in `line.subtle`.

## 8. Motion

| Change | Animation | Duration | Easing | Token |
| --- | --- | --- | --- | --- |
| Press a button | scale 0.96 | 140 ms | out | `motion.pressScale`, `motion.pressMs`, `motion.easing.press` |
| Press an icon button or tab | scale 0.94, pressed tint | 140 ms | out | `motion.pressScaleIcon` |
| Press a chip, key chip or segment | scale 0.97 | 140 ms | out | `motion.pressScaleChip` |
| Hover or select a row | tint `pressed` or the accent wash | 150 ms | out | `motion.hoverMs`, `motion.fastMs` |
| Hold to approve | a ticked accent fill grows left to right; the label inverts under it | 1150 ms (2300 ms flagged) | linear progress | `motion.holdToConfirmMs`, `motion.holdToConfirmFlaggedMs` |
| Hold released early | drains from where it is | 359 ms (fill time divided by 3.2) | linear | `motion.holdReleaseMs` |
| Press the hold | scale 0.985 | 140 ms | out | `motion.pressScaleHold` |
| Phone: enter a detail view | fade in from 14 px to the right | 260 ms | out | `motion.viewInMs`, `motion.viewInShift` |
| Phone: back to a list | fade in from 10 px to the left | 200 ms | out | `motion.viewOutMs`, `motion.viewOutShift` |
| Sheet enters (phone) | rise from below | 300 ms | out | `motion.sheetMs`, `motion.enterMs` |
| Sheet leaves (phone) | fall | 180 ms | `cubic-bezier(.4,0,1,1)` | `motion.exitMs`, `motion.ease.exit` |
| Dialog enters (720 px and up) | scale 0.98 and 4% rise to rest, fade 180 ms | 260 ms | out | `motion.dialogMs` |
| Scrim | fade | 220 ms | linear | `motion.scrimMs` |
| Toast | rise 8 px and fade | 200 ms | out | `motion.toastMs` |
| Signature lands (seal) | scale from 1.14 with fade | 420 ms | out | `motion.stampMs` |
| A step is loading | Topaz's darts fly in, repeating (section 9) | 1240 ms cycle | `splash.easeFly` | `splash.*` |
| Price ticks | background flashes green or red and fades | 1000 ms | in-out | `motion.highlightMs`, `motion.ease.inOut` |
| Switch, segment thumb | slide | 220 ms | out | `motion.normalMs` |
| Theme switch, tab switch on desktop | none | 0 | none | |

`motion.ease.out` (spec name `motion.easing.standard`) is `cubic-bezier(.23,1,.32,1)`; `motion.ease.inOut`
is `cubic-bezier(.65,0,.35,1)`. Reduce motion cuts every animation and transition to an instant and
keeps only the sheet's fade.

## 9. Loading

Topaz's splash, lifted exactly; only its paper and ink are restated (`surface.base`, `text.primary`).
It shows on the first open of a session, is removed after `splash.removeAfterMs`, and never shows under
reduced motion.

| Part | Value | Token |
| --- | --- | --- |
| Page | full screen, `surface.base`, content centred | `color.surface.base` |
| Mark | 84 px, ink | `splash.markSize` |
| Gap mark to word mark | 22 px | `splash.gap` |
| Each dart | from opacity 0 and 26 units below to rest, 620 ms, `cubic-bezier(.2,.7,.1,1)` | `splash.dartRise`, `splash.dartFlyMs`, `splash.easeFly` |
| Dart delays (north, west, east, south) | 50, 170, 240, 360 ms | `splash.dart1DelayMs` to `splash.dart4DelayMs` |
| Word mark | Archivo 125%, "OPEN" 340 and "SQUADRON" 800, 20 px, 0.04 em; fades in over 500 ms after 550 ms (`ease`) | `type.wordmarkSplash`, `type.wordmarkSplashLight`, `splash.wordmarkDelayMs`, `splash.wordmarkFadeMs`, `splash.easeFade` |
| Exit | after 1250 ms, fades out and rises 8 px over 500 ms | `splash.exitDelayMs`, `splash.exitMs`, `splash.exitRise`, `splash.easeExit` |
| Removed | 1900 ms after load; once per session | `splash.removeAfterMs` |

Wherever a step is loading (a sign sheet step that runs, waiting for the keeper), the same darts fly
in at 16 px inside the step disc, repeating every 1240 ms (two dart flights). This replaces Onyx's
ring spinner; it is an extension listed in `ONYX-DELTA.md`.

## 10. Mark, signer glyph and app icon

- **Mark**: Topaz's four darts in diamond formation (`mark.darts`, 64-unit grid), unchanged from the
  shipped mark. It comes only from `brand/mark.svg` (day ink `#15171D`), `brand/mark-night.svg` (night
  ink `#ECE9E0`) or the paths in the tokens; never redrawn or set in a font.
- **Word mark**: Topaz's lettering, "OPEN" at weight 340 then "SQUADRON" at 800, Archivo at 125% width,
  0.03 em, no space; 14.5 px beside a 28 px mark with a 10 px gap in the sidebar
  (`type.wordmarkLight`, `type.wordmark`). `brand/wordmark.svg` and `brand/wordmark-night.svg` carry it
  outlined (`wordmark.open`, `wordmark.squadron`), so it renders without the font.
- **Signer glyph**: Onyx's approval pip (`signer.dart`, 12 by 13 units, 3 apart): filled in the accent
  when signed, outlined in `signer.open` at 1.5 when not. `brand/signer.svg` and `signer-night.svg`.
  Onyx's quorum and seal draw the same arrowhead as a formation (`stroke.arrowhead`).
- **App icon**: the mark in night ink on Onyx's night page (`#0A0C12`), inset 9.6 of 64 units
  (`appIcon.markInset`); the rounded browser icon uses `appIcon.tileRadius`. Android uses the adaptive
  icon in `brand/android/`; iOS and the dApp Store use the full-bleed PNGs.

## 11. Member count

Garnet's member count, lifted exactly; its colours become Onyx's (`--t1` to `text.primary`, `--t3` to
`text.muted`, cyan "you" to the accent `you.base`) and its 620 weight becomes Onyx's 600.

One chevron per member (`formation.chevron`, 12-unit box), the first threshold-count filled in ink;
the others outlined in `text.muted` at 1.3; your own chevron, when outside the threshold count, outlined
in the accent at 1.5.

| Place | Anatomy | Tokens |
| --- | --- | --- |
| Phone header (below 1100 px) | Mark 30 px, gap 10, min height 48, radius 12; squadron name 15 px 600; second line 12 px `text.muted`: chevrons 12 px, 3 apart, then "2 of 3" and the time lock, 6 px from the chevrons | `formation.cell`, `formation.gap`, `formation.lineGap`, `type.squadName`, `type.memberLine` |
| Sidebar card (1100 px and up) | Padding 12, radius 14, `surface.raised` with an inset `line.subtle` ring, hover `surface.field`; name 14.5 px 600 with a 16 px chevron; second line 6 px below, 12.5 px `text.muted`, 8 px gaps | `formation.railLineGap` |
| Top of the squadron page | Centred, 20 px above and 26 px below, a rule under it. The members in a vic 236 by 124 px: chevrons 34 px, labels 12.5 px 600 `text.secondary` 6 px below, 84 px slots; lead at the top centre, wings at 15% and 85%, 58 px lower. You are outlined in the accent at 1.1 with an accent label. Then "2 of 3" at 22 px 600 with "to approve" 14 px `text.secondary`, 18 px below; a caption 4 px under it | `formation.vic*`, `formation.hero*`, `type.memberName`, `type.memberCount` |

The parts of the second line sit apart by a gap, not a separator dot (section 12). For a squadron of
two the vic places the lead at 32% and the wing at 68%, 58 px lower; for more than three, wings
continue outwards and downwards at the same steps. Both are extensions.

## 12. Binding craft rules (plan section 2)

1. A screen shows its title, control labels, values, status tags and buttons. Explanations live behind
   a dotted-underline term (Onyx's `.term` with its popover). No status caveats on screen.
2. Tabular lining figures, the true minus sign, money never truncated; keys and signatures in
   monospace with copy.
3. Hit targets at least 48 dp (Android), 44 pt (iOS), 48 px (touch web). Buttons start with the verb.
   Contrast at least 4.5:1 for text in both palettes.
4. Fixed tags, exactly as written: `On-chain` against `Policy`; before approval `Simulated as vault`,
   `Not simulated`, `Contradicted`, and for keeper venues the pair `Request simulated` and
   `Fill by keeper` (a position is never shown as confirmed before the keeper fills it); at execute
   `Execute check passed` or `Execute check failed`; `Experimental` on Percolator; provider chips with
   their age.
5. Every signature uses hold-to-confirm. A contradicted simulation, a governance change or a config
   proposal created by an agent key needs a ticked acknowledgement first (Onyx's guard, in the hue of
   the warning), then the longer hold. An endpoint mismatch or a failed execute check cannot be
   acknowledged: the hold stays locked and says why.
6. No separator dots between items in UI text: items sit apart by a gap (12 px in row meta, 6 to 10 px
   in short lines). Hints are glyphs, not words.
7. Each UI pull request lists every on-screen word. Each screen has an id used in acceptance tests and
   a spec at desktop and at 390 px.

Also binding: one filled primary action per view; sentence case for every string; errors say what
happened and how to fix it, next to where it happened; empty states show the formation outline, say
what appears here and offer one action; truncation only with an ellipsis and a path to the full value,
never for money or a name to verify; skeletons built from the real component.
