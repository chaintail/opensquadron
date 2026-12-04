# @opensquadron/ui-web

The web component kit. Every web screen builds from these parts and from the design tokens; the
look is the chart-paper entry (`docs/design/reference.html`), its roles are named in
`docs/design/screens/cut1/README.md`.

```
npm -w @opensquadron/ui-web test                 # formats, geometry, roles, server render of every part
node packages/ui-web/kit/shot.ts --check         # both kit pages at 1280 and 390 px against kit/baseline
node packages/ui-web/kit/shot.ts --update        # write baselines that changed; same-pixel ones stay byte for byte
node packages/ui-web/kit/shot.ts --open          # write the kit page and print its path (#parts opens page 2)
```

Components are plain TypeScript (`createElement`, no JSX) so Node runs them as it runs every
other package. Styles ship as one string: render `<KitStyles />` once near the root, or put
`kitCss` in a style element.

## Design intent

- The person came to read a fact or sign something; every part says the fact first, in numerals with units.
- First seen: the value or the label, never decoration. Colour follows the cockpit rules: blue is your turn, magenta the machine, green cleared, amber look twice, red stop.
- The one primary action is a hold, never a tap: the fill runs from the leading edge in the same frame as the press.
- Never: a signature on a tap, a dialog on top of a hold, money rounded past its display rule or cut off, a unit on its own line, a separator dot between items.
- It should feel like paper and ink: still while you read, quick under the finger.

## Numeric targets

| Element | Property | Target | Tolerance | Token role |
| --- | --- | --- | --- | --- |
| Primary button, hold button | height | 52 px | 0 | `layout.controlHeight` |
| Small button | height, hit area | 38 px visible, 44 px hit | 0 | `layout.controlHeightSmall` |
| Icon button | visible, hit area | 40 px, 44 px | 0 | `layout.touchTarget` (web touch 44) |
| Any control | press | scale 0.96 in 120 ms ease-out | 0 | `motion.fastMs`, `motion.ease.out` |
| Hold fill | duration | 1100 ms; 2400 ms after an acknowledgement and for reject | 1 frame | `motion.holdToConfirmMs`, `motion.holdToConfirmLongMs` |
| Hold fill | release | back to empty from where it is in 120 ms | 1 frame | `motion.fastMs` |
| Tag | height, padding | 20 px, 0 7 px | 0 | `type.tag`, `radius.pill` |
| Filter chip | height | 36 px | 0 | `layout.chipHeight` |
| Source and countdown chip | height | 20 px, digits tabular | 0 | `type.monoSmall` |
| Flight strip | edge, body padding | 6 px, 12 px | 0 | `layout.stripEdge`, `space.3` |
| Flight strip | title lines | at most 2 | 0 | `type.heading` |
| Formation dart | cell, gap, gate gap, height | 12, 4, 7, 15 px | 0 | signer glyph |
| Table | head rule, row padding | 1 px `color.line.strong`, 12 px | 0 | `type.placard` |
| Sheet (phone) | anchor, top radius, max height | bottom edge, 14 px, 92% of window height | 0 | `radius.lg` |
| Sheet (desktop) | anchor, width | centre, 520 px | 0 | `layout.readingMax` |
| Sheet | enter, exit | opacity leads 40 ms then 24 px rise over 320 ms; exit 12 px over 200 ms | 1 frame | `motion.sheetMs`, `motion.exitMs` |
| Explain term | underline | dotted, 1.5 px, 3 px below the baseline | 0 | `color.text.muted` |
| Value change | tint | up or down colour with a wash, fades over 900 ms, no movement | 1 frame | `motion.highlightMs` |
| Sparkline | stroke, end dot | 1.6 px, 3 px radius | 0 | `color.text.primary` |
| Allocation bar | height, segment gap | 30 px, 2 px | 0 | `color.text.primary` patterns |
| Kit page | widths | 1280 and 390 px, every part on its intended lines | 0 | `layout.gutter`, `layout.gutterWide` |
| Key-value rows | row gap, column gap | 8 px, 16 px; value end-aligned, one line | 0 | `space.2`, `space.4`, `type.body` |
| Status block | height, glyph | 52 px, 18 px; sunken, `color.text.secondary` (stop: ink, stop glyph) | 0 | `layout.controlHeight` |
| Result head | disc, glyph, word | 40 px, 16 px, `type.figure`; fades in over 250 ms | 0 | `layout.iconButton`, `motion.normalMs` |
| Signature row | height, links | 44 px, "Copy" and "Explorer" each 44 px tall | 0 | `layout.touchTargetIos` |
| Settlement step | mark, padding | 24 px circle, 12 px above and below, dashed hairline | 0 | `layout.icon`, `space.3` |
| Sending dots | dot, gap, cycle | 8 px, 4 px, 1000 ms, dots 250 ms apart, one shared clock; still under reduced motion | 0 | `motion.normalMs` |
| Key line | type, glyph | mono small, 12 px, centred, one line | 0 | `type.monoSmall`, `space.3` |
| Execute hold | face, fill | `color.verdict.pass`, fill `color.you.base` (the entry's `.btn.go.exec`) | 0 | `layout.controlHeight` |
| Cancel hold | face, fill | raised, 1 px stop outline and stop text, fill `color.verdict.stopWash` | 0 | `layout.controlHeight` |
| Selected strip | outline | 1 px ink border plus 1 px ink ring, lift | 0 | `elevation.lift` |
| Tape | hit, track, marker | 48 px, 16 px, 32 px line with a 12 px diamond; release settles to a 5% detent in 120 ms | 0 | `layout.touchTarget`, `motion.fastMs` |
| Range | height, colour | 48 px, `color.machine.base` | 0 | `layout.touchTarget` |
| Venue card | padding, facts | 16 px, 3 columns 8 px apart; the pick has a 3 px machine edge and wash | 0 | `space.4`, `stroke.indicator` |
| Dock (phone) | padding, edge | 12 px plus the bottom inset, bleeds the 16 px gutter, glass, hairline on top | 0 | `space.3`, `color.surface.glass` |
| Dock (desktop) | placement | card 16 px above the bottom edge, radius 8 px, lift | 0 | `radius.md`, `elevation.lift` |
| Toast | radius, padding, place | 10 px, 12 px 16 px, 16 px above the tab bar (24 px from the bottom on desktop) | 0 | `radius.toast`, `layout.tabbarHeight` |
| Toast | enter, stay, exit | opacity 210 ms, 8 px rise over 250 ms after 40 ms; 1600 ms; fade 250 ms | 1 frame | `motion.normalMs`, `motion.exitMs` |
| Skeleton | size, motion | the stand-in text's own box on `color.surface.inset`; no shimmer | 0.5 px | `radius.sm` |
| Dialog | width | 520 px from 900 px | 0 | `layout.dialogWidth` (new) |
| Detail column | maximum width | 780 px | 0 | `layout.detailMax` |

## Parts

| Part | Export | Notes |
| --- | --- | --- |
| Buttons | `Button`, `IconButton` | primary, secondary, danger, pass; small; wide |
| Hold to confirm | `HoldToConfirm`, `HoldFace` | verbs approve, reject, execute, cancel; Space or Enter held; pointer leaving cancels |
| Acknowledgement gate | `AckGate`, `NothingToSign` | "I read the warning above"; endpoint mismatch and failed execute check cannot be acknowledged |
| Tags and chips | `Tag`, `TAGS`, `CheckChip`, `SourceChip`, `CountdownChip`, `SettlementChip`, `Chip` | tag texts fixed, two keeper tags side by side |
| Flight strip | `FlightStrip`, `Formation` | edge colour by state; one dart per voter, gate after the threshold |
| Numbers and keys | `usd`, `usdParts`, `tokenAmount`, `tokenFromRaw`, `percent`, `leverage`, `shortKey`, `age`, `clock`, `countdown`, `Money`, `MoneyDisplay`, `LiveValue`, `KeyText` | exact decimal strings in, named rounding, true minus, units joined by a no-break space |
| Explain | `Explain`, `ExplainCard` | dotted term; a card beside it on desktop, a sheet on phones |
| Table | `Table` | placard heads, end-aligned figures, scrolls sideways inside its own box |
| Sheet | `Sheet`, `SheetSurface` | bottom sheet on phones, centred dialog from 900 px; drag down to dismiss |
| Sparkline | `Sparkline` | drawn to its measured width; one line, an end dot, optional hatch and grid |
| Bars | `AllocationBar`, `MeterRows`, `Gauge` | print patterns, so colour is never the only signal |
| Section head | `SectionHead` | placard with a ruler |
| Key values | `KvRows` | label and value rows; `[label, value]` pairs or objects with a test id and a faint value |
| Status and result | `StatusBlock`, `ResultHead`, `SendingDots`, `dotsEpoch` | the block where a hold was; pass or stop result; dots in phase on one clock |
| Signature and key | `SignatureRow`, `KeyLine` | short signature with Copy and Explorer; "Signs with Solflare, key 5Fq2…Wd8K" |
| Settlement steps | `Steps`, `Step` | done, now, todo, stop; end value and a detail line |
| Hold tones | `HoldToConfirm`, `HoldFace` with `tone` | `pass` (execute), `outlineStop` (cancel); `danger` unchanged |
| Tape and range | `Tape`, `Range`, `snapToDetent`, `tapePercent` | ratio tape with a detent on release; plain range in the machine colour |
| Dock and toast | `Dock`, `DockRow`, `Toast`, `useToast`, `TOAST_MS` | sticky glass dock, a card from 900 px; one toast at a time |
| Skeleton | `Skeleton`, `SkeletonArea` | stand-in text on a well; skeleton mode for an area of kit parts |
| Venue cards | `VenueCards`, `VenueCard` | phone form of the venue table |
| Strips and rows | `FlightStrip` `selected`, `slotTestIds`; `CheckChip` `testId`; `Table` `rowTestId`, `Column.testId` | test ids where the screen specs name them |
| Glyphs | `Glyph`, `GLYPH_NAMES` | adds phone, key, finger, plus, minus, caret, paste, scan, external, more, eye |
| Detail column | `DetailColumn` | at most `layout.detailMax`, centred |

Sections 01 to 11 are on the first kit page (`kit-<width>.png`); 12 to 22 are on the second page,
`/kit#parts` (`parts-<width>.png`), so the first page and its baselines did not change.

## Token roles read with a fallback

These roles are named in the Cut 1 spec and are not yet in `packages/ui-tokens`. Each is read as
`var(--role, value)` with the reference entry's value, so the kit follows the token file the
moment the role lands. `src/roles.ts` holds the list; `test/roles.test.ts` fails if a role
without a fallback is missing from the token file.

`color.surface.sunken`, `color.you.wash`, `color.machine.wash`, `color.verdict.passWash`,
`color.verdict.reviewWash`, `color.verdict.stopWash`, `layout.gutter`, `layout.gutterWide`,
`layout.readingMax`, `layout.dialogWidth`, `layout.detailMax`, `layout.stripEdge`, `motion.sheetMs`, `motion.exitMs`, `motion.highlightMs`,
`motion.holdToConfirmLongMs`, `motion.ease.out`, `motion.ease.inOut`, `type.title`, `type.mono`.

## Dialog width and detail column

The Cut 1 spec names one role, `layout.readingMax`, for two widths. They are two names now:

- `layout.dialogWidth`, 520 px: the centred dialog from 900 px (every `Sheet`, the S11 sign sheet).
- `layout.detailMax`, 780 px: the maximum width of a detail column (S10, the S11 page), the entry's `.qdetail .dwrap`.

The kit reads both through their CSS variables with these fallbacks. `layout.detailMax` is in
tokens.json already; `layout.dialogWidth` is not.

## Change requests

- D-01 (`packages/ui-tokens/tokens.json`, frozen): add `layout.dialogWidth` = 520. Retire
  `layout.readingMax` once its two readers move: proposals `.pp-board` (the detail beside the list)
  and connect `bridge/bridge.css` (the page width).
- Spec owner (`docs/design/screens/cut1/README.md`): split the `layout.readingMax` row into the two
  roles above; open decision 3 then reads "a centred dialog of `layout.dialogWidth`".
- Still open from batch 5, not part of this change: Switch, Field, ListRow, QR, Tile, ScanView
  (WEB-03); text link and strip heads that wrap at 320 px (WEB-04); Segmented (WEB-05); a `create`
  hold verb, input, select, menu (WEB-08); metric row and position card (WEB-10).

## Bridges the screens can swap

Each screen keeps its bridge until a later task swaps it; the kit export on the right draws the same part.

| Screen | Local bridge | Kit export |
| --- | --- | --- |
| sign (WEB-07) | `parts.tsx` `KvRows` | `KvRows` |
| sign | `StatusBlock` with `local` | `StatusBlock` with `glyph: "phone" \| "key" \| "finger"` |
| sign | `SendingDots` | `SendingDots` (as the `lead` of `StatusBlock`) |
| sign | `ResultHead` | `ResultHead` |
| sign | `SigRow` (fixed `s11-copy`, `s11-explorer`) | `SignatureRow` with `copyTestId`, `explorerTestId` |
| sign | `Step`, `Steps` | `Step`, `Steps` |
| sign | `KeyLine` (`coarse`) | `KeyLine` with `device: "phone"` or `"key"`, `testId: "s11-key"` |
| sign | `LocalGlyph` | `Glyph` phone, key, finger |
| sign | `Skeleton` line, block, strip | `Skeleton` with `kind` |
| sign | `.sg-holdwrap--execute`, `--cancel` | `HoldToConfirm` `tone: "pass"`, `"outlineStop"` (the execute fill becomes `color.you.base`, as the entry draws it) |
| sign | `.sg-page` max width | `DetailColumn` |
| hedge (WEB-09) | `RatioTape`, `.s20-tape` | `Tape` with `testId: "s20-ratio"`, `inputTestId: "s20-ratio-input"`, `detent: 5` |
| hedge | `.s20-range` input | `Range` |
| hedge | `.s20-kv` | `KvRows` |
| hedge | `.s20-dock` | `Dock` with `summary`, `lift` for the tab bar |
| hedge | `.s20-toast`, `TOAST_MS` | `Toast`, `useToast` |
| hedge | `Fig`, `.s20-sk` | `Skeleton` |
| hedge | `VenueCards`, `.s20-vc` | `VenueCards`, `VenueCard` |
| hedge | `s20-venue-*` cell test ids | `Column.testId` on `Table` |
| hedge | "+" and "−" text on the leverage steps | `Glyph` plus, minus |
| hedge | `.s20-block` | `StatusBlock` |
| proposals (WEB-06) | `.pp-sel` wrapper | `FlightStrip` `selected` |
| proposals | `<span>` wrappers for `s09-row-<n>-warning`, `-stale` | `CheckChip` `testId` |
| proposals | `StripSkeleton`, `.pp-skel`, `.pd-skel` | `SkeletonArea` around real strips, `Skeleton` |
| proposals | `.pd-dock` | `Dock`, `DockRow` |
| proposals | `os-block os-block--plain` divs | `StatusBlock` |
| proposals | `.pd-key` | `KeyLine` |
| overview (WEB-04) | `STAND_IN` strips with hidden words | `SkeletonArea` around `FlightStrip` |
| positions (WEB-10) | own `<tr data-testid>` table | `Table` with `rowTestId`, `Column.testId` |
| positions | `ExternalGlyph` | `Glyph` external |
| positions | `.s19-skel` | `SkeletonArea` |
| assets (WEB-05) | `.is-skeleton` | `SkeletonArea`, `Skeleton` |
| send (WEB-08) | `icons.tsx` `Caret`, `PasteIcon`, `ScanIcon` | `Glyph` caret, paste, scan |
| connect (WEB-03) | `MoreButton` path | `IconButton` with `glyph: "more"` |
| connect | `EyeGlyph` | `Glyph` eye |
| connect | `Dots` | `SendingDots` |
| connect | `RosterSkeleton`, `RowSkeleton`, `.ob-skel` | `Skeleton`, `SkeletonArea` |
