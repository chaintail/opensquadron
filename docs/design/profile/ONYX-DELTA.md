# Onyx: what changes beyond token values

The token package, the brand files, `DESIGN-PROFILE.md` and `docs/design/reference.html` now carry
the Onyx look with Topaz's mark, word mark and loading animation and Garnet's member count. Token
values reach every platform through the generators. This file lists the work that values alone do
not do: anatomy in the web kit, the web shell, the phones, the captures to regenerate, and every place
where Onyx was extended. Section numbers below point into `DESIGN-PROFILE.md`; Onyx class names
(`.prow`, `.hold`) point into the reference and the Onyx entry.

## (a) Web kit, per component (`packages/ui-web`)

Every component keeps its props and test ids. Changes beyond the variables it already reads:

| Component | Now | Onyx | Change |
| --- | --- | --- | --- |
| `roles.ts` | `PENDING_ROLES` and `PENDING_TYPE` carry the paper entry's fallbacks | every pending role exists in tokens version 4 | Empty `PENDING_ROLES` and `PENDING_TYPE`; move the names to `PRESENT_ROLES`; read the added roles (`color.surface.field`, `color.line.emphasis`, `color.you.line`, `color.machine.hatch`, `color.pressed`, `color.scrim`, `radius.tag`, `radius.inner`, `layout.holdHeight`, the `motion.pressScale*`, `motion.viewIn*`, `motion.ease.exit`) |
| `styles.ts` type classes | desktop sizes at 900 px, narrow at 380 px | 720 px and 359 px | Media queries at `layout.tabletMin` and `layout.narrowMax`; title desktop size from `type.title.sizeDesktop` (32), not the 40 px fallback |
| `Button` | primary is ink; secondary a bordered raised sheet; icon button 40 px round | primary on the accent (`you.base`, words `text.inverse`), hover `you.strong`; second on `surface.inset`; line (1 px `line.strong` ring); quiet (accent words); danger outlined in `stop.base`; icon button 48 px, radius 14, pressed tint | Re-tone the variants; icon button 48 by 48, `radius.segment`, scale `motion.pressScaleIcon`; button label 700 16 px (`type.button`) |
| `HoldToConfirm`, `HoldFace` | ink block, `you.base` fill, no ticks | `.hold`: 64 px, radius 16, `surface.inset` with a `line.emphasis` ring; 10 px ticks in `line.emphasis`; accent fill with darker ticks; a second label clipped to the fill in `text.inverse`; done in `cleared.base`, danger in `stop.base`; fingerprint glyph; press scale 0.985 | Rebuild the face; fill time 1150 ms, release drains at fill time divided by 3.2 (`motion.holdReleaseMs`); keep the hint under it (`.holdhint`) |
| `AckGate` | checkbox row, red when checked | `.guard`: a 14 px radius panel on the warning's wash with a 1 px ring in its hue; 28 px box with a 2 px ring that fills when ticked | Rebuild as the guard; tone follows the warning (caution or stop) |
| `NothingToSign` | neutral block | the hold drawn at 42% opacity, `aria-disabled`, with the reason in `.holdhint` | Match |
| `Tag`, `ToneTag`, `KeeperTags` | pill, 7 px padding, 11 px glyph | 24 px, radius 6, 8 px padding, 600 12 px, 14 px glyph; `On-chain` on `surface.inset`; `Policy` dashed; `Experimental` dashed amber; `Contradicted` solid red; agent hatched | Radius `radius.tag`; new variants for dashed and solid; `KeeperTags` renders `Request simulated` and `Fill by keeper` as two tags (no separator dot) |
| `CheckChip` | dot and mono word | in rows: tags; on the detail: the checks grid (`.chk`, 2 columns on phones, 4 from 720 to 1099 px, 2 again from 1100 px beside the side column, as Onyx's cascade draws it; a 24 px disc with a check, cross or warning) | Add a `Checks` grid component; keep `CheckChip` for compact rows as a tag |
| `SourceChip`, `CountdownChip`, `SettlementChip` | outlined mono chip | `.tag.prov`: `surface.field`, `line.subtle` ring, source in 700 `text.primary`, age in `text.secondary` | Restyle |
| `Chip` | pill, ink when pressed | segmented control `.seg` (radius 14 on `surface.inset`, thumb radius 10 on `surface.field` with a `line.emphasis` ring) and range buttons; underline tabs `.tabs` with a 3 px accent bar for list tabs | Split into `Segmented` and `Tabs` |
| `Formation` | darts with a gate line, green once met | approvals as pips (`.pipwrap`, 12 by 13 units, 3 apart, accent when signed, `line.strong` outline otherwise) followed by "1 of 2"; the quorum and the seal draw Onyx's arrowhead formation | Draw pips from `signer.dart`; drop the gate line and the green fill; add `Quorum` (64 px formation, count, "Needs 1 more approval") |
| `FlightStrip` | card with a 6 px state edge, dashed foot | `.prow` inside a list card: 40 px tile with the kind icon (hatched for the agent), title 600 16 px clamped to two lines, amount 700 at the end, meta line 13 px, tags below; selected row on the accent wash; no edge (`layout.stripEdge` is 0) | Rebuild as a row; history rows carry their status tag instead of a dashed edge; meta parts sit 12 px apart |
| `Money`, `MoneyDisplay` | cents at half size in `text.muted` | display 300 48/60 px, cents half size raised 0.52 em in `text.secondary`, currency sign light | Adjust the display; change chips gain the triangle cue (`.chg`) |
| `LiveValue` | tint fades over 900 ms | background flash in the wash of the direction over 1000 ms, `motion.ease.inOut` | Match |
| `KeyText` | mono text with a copy button | `.key.copy`: 12.5 px mono in `text.secondary`, copy glyph inside a 32 px pill target, pressed tint | Restyle |
| `Explain` | underline term and card | `.term`: 1.5 px dotted underline in `text.muted`; popover on `surface.field` with `elevation.lift`, radius 12, 14 px text | Restyle |
| `ExplainCard` | bordered card | `.banner` (caution, stop, cleared) or `.hint` | Map each use |
| `Table` | 10.5 px placard heads, machine-wash best row | `.tbl`: 700 12 px uppercase heads, 14 px cells, rules as inset shadows, selected row on the accent wash | Restyle; the best row takes the accent wash with the radio of `.vrow` in the planner |
| `Sparkline` | ink line, optional print-pattern area | 2 px accent line over `color.chart.area`, grid in `line.subtle`, crosshair dashed, value tip on `surface.field` | Restyle |
| `AllocationBar`, patterns | 30 px bar in print patterns | an 8 px bar split in the accent and `line.strong`, legend swatches 10 px (an extension, see (e)) | Replace patterns with the two tones |
| `MeterRows`, `Gauge` | ink bars | `.bar` (8 px, radius 2, `surface.inset` track) and `.gauge` (6 px with a tick scale); segmented `.rule` for health and the time lock | Restyle; health colours by threshold (cleared above 50%, caution to 25%, stop below) |
| `SectionHead` | numbered placard with a ruler | list sections: `.sh` (18 px 600 heading with an optional count pill and a link on the right); detail sections: `.sec>h3` eyebrow (12 px 700 uppercase) | Two variants; drop the number and the ruler |
| `Sheet`, `SheetSurface` | paper panel rising 6 px, backdrop from ink | `.sheet`: `surface.raised`, top radius 24, `elevation.lift`, 36 by 4 px grab, 20 px 600 title with a 48 px close button, scrim `color.scrim`; enters in 300 ms, leaves in 180 ms on `motion.ease.exit`; from 720 px a centred dialog at most 560 px wide that scales from 0.98 | Rebuild the motion and the desktop dialog breakpoint (720, not 900) |
| Sign steps (new) | none | `.step` rows with a 28 px disc: number, Topaz's darts while it runs (`splash.*`), a check when done; seal disc 96 px on the accent wash stamped in 420 ms | Add `SignSteps` and `Seal` |
| `Glyph` | kit glyph set | Onyx's 24 px outline icons at stroke 1.6 (`stroke.icon`), plus Topaz's mark | Replace the set; keep names where they match |
| `Loader` (new) | none | Topaz's darts at 16 px, repeating (section 9 of the profile) | Add |

## (b) Web shell (`apps/web/src/app`)

- **Theme**: `tokens.ts` (`tokensToThemeCss`) walks the whole tree and so writes the `day` palette as
  `--day-color-*` custom properties, which nothing reads; the shell renders night only. Skip the `day`
  key in the walk and emit the day palette under the same names, as `out/tokens.css` does:
  `@media (prefers-color-scheme: light) { :root:not([data-theme="night"]) { ... } }` and
  `:root[data-theme="day"]`. Add a theme control (system, day, night) that sets `data-theme` and
  remembers the choice; set `<meta name="theme-color">` to `surface.base` of the active palette.
- **Fonts**: load OS Sans, OS Mono and Archivo from `out/tokens.css` (its `@font-face` rules) or the
  shell's own copy. `features/positions/styles.ts` and `features/hedge/e2e/render.spec.ts` name
  `Archivo`/`Martian Mono` and `MartianMono.woff2`; Martian Mono is gone, so both must read the faces
  from `font.face` instead.
- **Frame**: below 1100 px a top bar 60 px plus the safe area and a five-item tab bar (64 px, pill
  60 by 32 on the accent wash for the current tab, count badge on Proposals); from 720 to 1099 px the
  tab bar floats at 560 px with a 20 px top radius; from 1100 px the sidebar (272 px, rule on its
  edge) and a 72 px top bar with the breadcrumb (squadron / page), the theme button, the price chip
  and the key chip. The current `md:` (768 px) breakpoints move to 720 and 1100.
- **Header member count (Garnet)**: on the phone the top bar starts with the squadron button (mark
  30 px, name in `type.squadName`, second line in `type.memberLine` with one chevron per member, the
  threshold filled, then "2 of 3" and the time lock, apart by a gap); on a detail screen it gives way
  to a back link. In the sidebar the squadron card sits under the brand (section 11 of the profile).
  Both open the squadron switcher. The count comes from the multisig account (members, threshold,
  time lock) and updates with it.
- **Sidebar**: brand lockup (Topaz's mark 28 px and word mark, 10 px apart), the squadron card,
  grouped navigation (group eyebrows 12 px 700 uppercase; items 44 px, radius 12, 22 px icon, accent
  wash when current, count badge on the accent), then a foot with settings and the network line (a
  health circle, "Mainnet" and the endpoint latencies, apart by a gap).
- **Navigation**: groups Treasury (Overview, Assets, Proposals), Hedging (Positions, Hedge planner,
  Risk), Squadron (Members, Health); tabs Overview, Assets, Proposals, Risk, More. Phone detail views
  enter from 14 px right in 260 ms and return from 10 px left in 200 ms; desktop changes are instant.
- **Squadron page top (Garnet)**: the members in formation above the member list (section 11 of the
  profile), owned by the squadrons feature.
- **Loading**: Topaz's splash on the first open of a session (once, removed after 1900 ms, skipped
  under reduced motion) before the first route renders; `Loader` wherever a route or a step waits.
- **Action bar**: on phones fixed above the tab bar with a hairline; from 1100 px sticky at the
  bottom of the detail column; from 1680 px the actions move to the top of the side column.

## (c) What Compose and iOS must mirror

- **Palettes**: choose `OsColor`/`OsColorDay` and `OsElevation`/`OsElevationDay` by
  `isSystemInDarkTheme()` (and an in-app override); build both a `darkColorScheme` and a
  `lightColorScheme` in `OsTheme.kt` (today only `lightColorScheme` from `OsColor`). iOS: pick
  `OSColor`/`OSColorDay` by `colorScheme` (no iOS UI exists yet; this applies when it lands).
- **Fonts, Android build (breaks now)**: `apps/android/app/build.gradle.kts` copies `Archivo.ttf` and
  `MartianMono.ttf` and requires exactly 2 resource names in `OsFontFace`. Tokens now list 8 files
  (`os_sans_light`, `os_sans_regular`, `os_sans_semibold`, `os_sans_bold`, `os_sans_black`,
  `os_mono_regular`, `os_mono_bold`, `archivo`) under `OsFontFace.<Family>.files`. Copy every
  `OsFontFile` by its resource name.
- **Fonts, Compose (breaks now)**: `OsTheme.kt` maps `OsFontFamily.Sans -> R.font.archivo` and
  `Mono -> R.font.martian_mono` in an exhaustive `when`; the enum now has `Brand`. OS Sans and OS Mono
  are static files, so build each `FontFamily` from `Font(resId, FontWeight(w))` per file; only
  Archivo (the word mark) keeps `FontVariation` for weight and width.
- **iOS fonts**: list the 8 TTFs under `UIAppFonts`; `OSFontFace.*.files` gives file and PostScript
  names.
- **Anatomy**: the components of (a) in Compose and SwiftUI: the hold (64 dp, radius 16, ticks, the
  inverted label, 1150 ms, drain at 3.2 times, scale 0.985, haptics at press and at completion), the
  bottom sheet (top radius 24, grab, scrim), proposal rows, the checks grid, pips and quorum, tags,
  the guard, sign steps and the seal, segmented controls, tabs with the pill.
- **Motion**: press scales 0.96, 0.94, 0.97, 0.985; view enter 14 dp over 260 ms and back 10 dp over
  200 ms on `motion.ease.out`; sheet 300 ms in, 180 ms out on `motion.ease.exit`.
- **Loading**: Topaz's splash as the first frame after the system launch screen (once per process
  start, skipped with reduced motion), timings from `OsSplash`/`OSSplash`; the small darts loader for
  waiting steps.
- **Member count**: the header line and the squadron page vic from `OsFormation`/`OSFormation`.
- **Brand**: the adaptive icon background is now `#0A0C12` with the mark in `#ECE9E0`
  (`brand/android/`); regenerate the launcher resources from it. Day and night mark and word mark SVGs
  are in `brand/` for any in-app use.

## (d) Captures to regenerate

All change because the palette, type and anatomy changed. Regenerate after the kit and shell work:

| Captures | Command or owner |
| --- | --- |
| `packages/ui-web/kit/baseline/` (1280 and 390 px). Fails now: 100% of pixels differ | `node packages/ui-web/kit/shot.ts --update` after review |
| `apps/web/src/features/overview/renders/` (15 PNGs, including `ref-S05-1280-day.png`, `ref-S05-390-day.png` taken from the reference and `S05-pairs.png`) | `apps/web/src/features/overview/tests/capture.ts`; add night renders now that the night palette exists |
| `apps/web/src/app/proof/mainnet-relay-390.png`, `offline-390.png` and their hashes in `acceptance.json` | the proof scripts in `apps/web/src/app/` (`acceptance.check.ts`, `release.check.ts`) |
| Proposal, send, positions and sign captures (`features/proposals/tests/shots.ts`, `features/send/check/shot.ts`, `features/positions/check/positions.check.ts`, `features/sign/e2e/sign.spec.ts`) | their scripts |
| Hedge render spec (`features/hedge/e2e/render.spec.ts`) | update its font faces first (see (b)) |
| Android and iOS screenshot tests, when they exist | per platform |

## (e) Every place Onyx was extended

| Where | Onyx has | Extension | In Onyx's language because |
| --- | --- | --- | --- |
| Separator dots in UI text | " · " between items in meta lines, the squadron line, the network line, keeper tags | Items sit apart by a gap: 12 px in row meta and short lines, 6 to 10 px in the member line; the keeper tag pair becomes two tags | The product rule bans separator dots; Onyx's tags already sit 6 px apart |
| Loading indicator | a 14 px ring spinner (`.step.run`, `.spinner`) | Topaz's darts, 16 px, flying in on a 1240 ms cycle (rise to 50%, hold to 80%, fade), the splash delays and easing | The owner picked Topaz's loading animation for wherever loading shows |
| Day caution fill | `#C27E0A` at 2.75:1 on the day page | Kept, and the contrast measure gained a "cue" need for status fills that always sit beside a word or a shape | Copying Onyx's values exactly |
| Member count for a squadron of two | Garnet draws three (lead and two wings) | Lead at 32%, the wing at 68% and 58 px lower; more than three continue the wings outwards and downwards | Garnet's own steps |
| Member count tokens | none | `formation.*`, `type.memberLine`, `type.memberName`, `type.memberCount`, Garnet's 620 weight as 600 | Onyx's weight scale |
| Word mark | Onyx's Lato 900 and 300 "OpenSquadron" | Topaz's Archivo lettering as `font.family.brand` and an outlined asset (`brand/wordmark*.svg`) | The owner picked Topaz's word mark |
| Allocation bar (reference S05) | none (Onyx shows a chart) | Onyx's 8 px `.bar`, split in the accent and `line.strong` with 3 px gaps, legend swatches 10 px radius 2 | The scenario chart's pair of tones and the bar anatomy |
| Before and after exposure (S10, S20) | `.diff` boxes | Two `.bar` rows labelled Now and After, the after bar in `line.strong` | The same pair of tones |
| Settles check | checks are pass, caution or stop | A fourth tone: accent wash with a clock for "Fill by keeper" | Onyx's keeper tag is accent with a clock |
| Settlement stages for Jupiter | four Percolator stages | Three: Request sent, Waiting for keeper, Filled | Onyx's `.settle` bar |
| Step sub-lines (keeper sheet) | step name and time | A 13 px `text.secondary` line under the name for the transaction key or the fill | Onyx's caption size and colour |
| Positions table at 1280 px | nine columns that scroll | Owner and explorer folded under the market, mark under entry | Onyx's `.tbl small` |
| Detail instruction view | "What this does" sentences only | Decoded and Raw toggle (`.seg.compact`) in the section head, the program name and id under each sentence, decoded fields as a two-column list | Onyx's raw block and `.kv` |
| Empty positions | Onyx's empty state with its three-member ring | The formation drawn for the squadron's member count | Onyx's own empty anatomy |
| Tokens with no Onyx value | | `signer.gateGap` 7, `signer.heightLarge` 26, `stroke.gate` 1 and `layout.proseMax` 60ch kept from version 3; `layout.detailMax` 780 kept | Code reads them; Onyx draws no gate line and sets prose width per block (34ch, 36ch) |
| Hold for a flagged signature | one hold, 1150 ms | `motion.holdToConfirmFlaggedMs` and `motion.holdToConfirmLongMs` 2300, twice the hold | The plan requires a longer hold for a flagged signature; Onyx's fill and drain are unchanged |
| Venues that cannot take the vault (S20) | every venue row can be chosen | No opacity: name and fee in `text.secondary`, the rest in `text.muted`, the radio ring in `line.emphasis` (`--line-2`) | Onyx's own text tones; every word stays above 4.5:1 |
| Phone action bar over the page end | `main` pads for the tab bar only, so the bar covers the last 35 px | From 0 to 1099 px a page with an action bar pads by the tab bar, the bar (76 px) and 40 px | Onyx's padding rule, counted for both bars |
| Hit areas under 48 px | `.key.copy` has `.k-hit`; `.seg.compact` is 40 px | `keyBtn` carries `.k-hit`; `.seg.compact` buttons and the table's explorer link reach 48 px through an `::after`, drawn size unchanged | Onyx's `.k-hit` and `.hit` |
| Squadron page (reference frame `members`) | a quorum card, then squadron tabs and member rows | Garnet's formation at the top, then Onyx's `.kvl` (time lock, config authority, rent collector) and `.mem` rows; no squadron tabs, as no other squadron view is built | The owner picked Garnet's top; the rest is Onyx's members view |
| More (reference frame `more`) | grouped `.setrow` links; Appearance (Night, Day, System) on the settings page | The same rows for the frames that exist (Positions, Hedge planner, Members), with Onyx's Appearance control under them | Onyx's More and Settings anatomy |
| Theme on the reference | Onyx stores the choice (`os-theme`) and otherwise follows the system | The same, in the reference and its frames | Onyx's own script |
| Font file names on iOS | | `font.face.<family>.postScriptNames` names a file's PostScript name where it differs from the file name (Archivo.ttf is `Archivo-Regular`) | iOS registers fonts by PostScript name |
| Text on accent and status fills | `--acc-on` and `--bg` | `text.inverse` measured against `text.primary`, the accent, `you.strong` and `verdict.stop` | Onyx's toast, primary button and solid tag |

## Review response

The independent review (`review-look-onyx-gemini.md`) measured `b171273`. Each BLOCK and HIGH finding was checked
against the Onyx page; where it held it is fixed, where it does not the line says why.

| Finding | Response |
| --- | --- |
| 1 Kotlin word mark family | Fixed: `kotlin.ts` writes `OsFontFamily.${pascal(family)}`; the native test checks every role's family on both platforms |
| 2 Space in a CSS variable name | Fixed: `font.face.*` leaves become `@font-face` rules only; the build test checks every custom property name |
| 3 S10 endpoints at 390 px | Fixed: the rows end in Onyx's latency (`41 ms`, `58 ms`) and the slot moves into the verdict line as Onyx writes it; the host name ellipsizes; the page pads for the action bar (section (e)) |
| 4 S20 disabled venue contrast | Fixed: opacity removed; tones as in section (e) |
| 5 `formation.vicSideInset` as pixels | Fixed: `"15%"` (CSS `15%`, Kotlin `15f`, Swift `15`) |
| 6 Leftover `glyph.*` | Fixed: removed from `tokens.json`; nothing read it (the web kit draws its own glyphs) |
| 7 Raw program id in sans | Fixed: `.fields dd.key` is OS Mono 12.5 px |
| 8 Touch targets | Fixed without changing what is drawn: `.k-hit` on copy keys, `::after` hit areas on `.seg.compact` (Onyx draws it at 40 px) and the table's explorer link |
| 9 Keeper tag tone and settlement while voting | Fixed: `Request simulated` is accent with a clock everywhere, as Onyx's `simTag('keeper')`; no stage is marked while #3 is voting |
| 10 Token mismatches | `type.memberName` fixed to 12.5. `motion.holdToConfirmFlaggedMs`, `layout.proseMax` and `stroke.gate` are now listed in section (e). `layout.sectionGap*` stays 36: refuted, Onyx's list section head `.sh` sits `margin:36px 0 8px` (line 232); 28 px is the detail `.sec` gap, a different role |
| 11 Archivo PostScript name (MEDIUM) | Fixed: `Archivo-Regular`, read back from the file's name table by the native test |
| 12 Signer key in sans (MEDIUM) | Fixed: the key is a `.key` span |
| 13 Header mark indent (MEDIUM) | Fixed: `.top .sqbtn` sits 8 px left so the mark is on the 20 px gutter, as in Garnet |
| 14 Checks grid at 1280 px (MEDIUM) | Onyx draws 2 columns from 1100 px; kept, and section (a) now says so |
| 15 Percolator tag glyph and carry (MEDIUM) | Fixed: Onyx's flask on `Experimental`; `Carry —` when there is none |
| 16 Desktop sidebar at 800 px height (MEDIUM) | Not changed: desktop only; the sidebar scrolls, as Onyx's does |
| 19 Splash word mark gap (LOW) | Fixed: `.splash .wm` keeps Topaz's 1.45 line height, so the gap is Topaz's |
