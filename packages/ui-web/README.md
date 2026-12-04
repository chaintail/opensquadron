# @opensquadron/ui-web

The web component kit. Every web screen builds from these parts and from the design tokens; the
look is the chart-paper entry (`docs/design/reference.html`), its roles are named in
`docs/design/screens/cut1/README.md`.

```
npm -w @opensquadron/ui-web test                 # formats, geometry, roles, server render of every part
node packages/ui-web/kit/shot.ts --check         # /kit at 1280 and 390 px against kit/baseline
node packages/ui-web/kit/shot.ts --update        # write new baselines after a reviewed change
node packages/ui-web/kit/shot.ts --open          # write the kit page and print its path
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

## Token roles read with a fallback

These roles are named in the Cut 1 spec and are not yet in `packages/ui-tokens`. Each is read as
`var(--role, value)` with the reference entry's value, so the kit follows the token file the
moment the role lands. `src/roles.ts` holds the list; `test/roles.test.ts` fails if a role
without a fallback is missing from the token file.

`color.surface.sunken`, `color.you.wash`, `color.machine.wash`, `color.verdict.passWash`,
`color.verdict.reviewWash`, `color.verdict.stopWash`, `layout.gutter`, `layout.gutterWide`,
`layout.readingMax`, `layout.stripEdge`, `motion.sheetMs`, `motion.exitMs`, `motion.highlightMs`,
`motion.holdToConfirmLongMs`, `motion.ease.out`, `motion.ease.inOut`, `type.title`, `type.mono`.
