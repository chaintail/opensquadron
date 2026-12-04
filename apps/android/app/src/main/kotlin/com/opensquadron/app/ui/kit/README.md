# Android kit (`com.opensquadron.app.ui.kit`)

The Compose parts every Android screen builds from. Each part is lifted from the web kit
(`packages/ui-web`): same anatomy, sizes, timings and token roles. Every value comes from
`packages/ui-tokens/out/Tokens.kt`; screens name parts, never values.

## Design intent

- The person came to read a fact or sign something; every part says the fact first, in numerals with units.
- The one primary action is a hold, never a tap: the fill starts at the leading edge in the frame of the press.
- Every control has a hit area of at least 48 dp, even where the visible shape is smaller.
- Never: a signature on a tap, a dialog on top of a hold, money rounded past its display rule, a unit on its own line, a separator dot between items.
- Still while you read, quick under the finger.

## Numeric targets

| Element | Property | Target | Tolerance | Token |
| --- | --- | --- | --- | --- |
| Any control | hit area | at least 48 × 48 dp | 0 | `OsLayout.touchTarget` |
| Primary, danger, pass button | height | 52 dp | 0 | `OsLayout.controlHeight` |
| Small button | visible, hit | 38 dp, 48 dp | 0 | `OsLayout.controlHeightSmall`, `OsLayout.touchTarget` |
| Icon button | visible, hit | 40 dp, 48 dp | 0 | `OsLayout.iconButton`, `OsLayout.touchTarget` |
| Press | scale | 0.96 over 120 ms; none when disabled or with reduce motion | 1 frame | `OsMotion.pressScale`, `OsMotion.pressMs`, `OsMotion.Easing.press` |
| Hold button | height, width | 52 dp, full width | 0 | `OsLayout.controlHeight` |
| Hold fill | duration | 1100 ms; 2400 ms after an acknowledgement and for reject; linear | 1 frame | `OsMotion.holdToConfirmMs`, `OsMotion.holdToConfirmLongMs` |
| Hold fill | release | back to empty from where it is in 120 ms | 1 frame | `OsMotion.fastMs`, `OsMotion.Ease.out` |
| Hold complete | feedback | one haptic tick (`CONFIRM`), colour to pass in 120 ms | 1 frame | `OsColor.Verdict.pass` |
| Acknowledgement row | height, box | 48 dp, 24 dp box with a 1.5 dp stop border | 0 | `OsLayout.touchTarget`, `OsLayout.icon`, `OsStroke.emphasis` |
| Disabled control | opacity | 40% | 0 | spec value |
| Tag, source chip, countdown chip | height | 20 dp | 0 | `OsLayout.tagHeight` |
| Filter chip | visible, hit | 36 dp, 48 dp | 0 | `OsLayout.chipHeight`, `OsLayout.touchTarget` |
| Items in a row of tags | gap | 8 dp | 0 | `OsSpace.step2` |
| Sheet | top radius, max height | 14 dp, 92% of window height | 0 | `OsRadius.lg` |
| Sheet (900 dp and wider) | anchor, width | centre, 520 dp | 0 | `OsLayout.readingMax` |
| Sheet enter | motion | opacity 200 ms, then 24 dp rise over 320 ms starting 40 ms later | 1 frame | `OsMotion.sheetMs`, `OsMotion.Ease.out` |
| Sheet exit | motion | 12 dp fall over 250 ms, opacity 210 ms starting 40 ms later | 1 frame | `OsMotion.exitMs` |
| Sheet drag | close | past 25% of its height or faster than 0.5 dp/ms; the close keeps the finger's speed, 120 to 250 ms | 0 | `OsMotion.fastMs`, `OsMotion.exitMs` |
| Explain term | underline | dotted, 1.5 dp, 3 dp below the baseline | 0 | `OsStroke.emphasis`, `OsColor.Text.muted` |
| Value change | tint | up or down colour with a wash, fading over 1000 ms, no movement | 1 frame | `OsMotion.highlightMs` |
| Allocation bar | height, gap | 32 dp, 2 dp | 0 | `OsSpace.step6`, `OsStroke.focus` |
| Gauge | track height, min width | 6 dp, 64 dp | 0 | `OsStroke.stripEdge`, `OsSpace.step8` |

## Type roles

| Text | Role | Lines |
| --- | --- | --- |
| Button and hold labels | `OsType.label` (small buttons at `OsFont.Size.sm`) | 1 |
| Tags, verdict and settlement chips, upper case | `OsType.tag` | 1 |
| Source, countdown and check chips | `OsType.monoSmall` | 1 |
| Filter chip | `OsType.label` at `OsFont.Size.sm` | 1 |
| Acknowledgement line | `OsType.body` | 1; wraps rather than clips at font scale 2.0 |
| Sheet placard, upper case | `OsType.placard` | 1 |
| Sheet heading | `OsType.heading` | 2 |
| Keys and hashes | `OsType.mono` | 1 short, any full |
| Hero money | `OsType.display`, cents at half size in `OsColor.Text.muted` | 1 |

## Motion

| Change | Animation | Duration | Easing |
| --- | --- | --- | --- |
| Press on a control | scale to 0.96 | 120 ms | `OsMotion.Easing.press` |
| Hold | linear fill from the leading edge, driven by the frame clock so reduce motion never shortens it | 1100 ms or 2400 ms | linear |
| Hold release | fill back to empty from where it is | 120 ms | `OsMotion.Ease.out` |
| Sheet open | opacity leads, rise 24 dp; centred dialog scales from 0.96 | 200 ms and 320 ms | `OsMotion.Ease.out` |
| Sheet close | fall 12 dp and fade | 250 ms and 210 ms | `OsMotion.Ease.out` |
| Value change | tint fades | 1000 ms | `OsMotion.Ease.out` |
| Countdown tick | digits change in place on the second boundary | none | none |
| Reduce motion on | slides and scales become fades of the same length; the hold fill still runs | | |

## Values from the web kit with no token of their own

The web kit sets these in px; the Android kit takes the nearest token and the gap is listed here.
A token role for any of them is a change request to D-01.

| Part | Web | Android | Token |
| --- | --- | --- | --- |
| Button side padding | 18 px, small 14 px | 16 dp, small 12 dp | `OsSpace.step4`, `OsSpace.step3` |
| Glyph in a button | 18 px, small 16 px | 16 dp | `OsLayout.iconSmall` |
| Icon button glyph | 22 px | 24 dp | `OsLayout.icon` |
| Acknowledgement box | 22 px | 24 dp | `OsLayout.icon` |
| Tag side padding | 7 px | 8 dp | `OsSpace.step2` |
| Filter chip side padding | 14 px | 12 dp | `OsSpace.step3` |
| Check chip dot | 7 px | 8 dp | `OsSpace.step2` |
| Sheet grab bar | 36 × 4 px | 32 × 4 dp | `OsSpace.step6`, `OsSpace.step1` |
| Sheet heading | 19 px | 16 sp | `OsType.heading` |
| Allocation bar | 30 px | 32 dp | `OsSpace.step6` |
| Meter track | 14 px | 16 dp | `OsSpace.step4` |
| Copied state | 1200 ms | 1000 ms | `OsMotion.highlightMs` |

## Words the kit adds

"Hold to approve", "Hold to reject", "Hold to execute", "Hold to cancel", each with "anyway" after an
acknowledgement; "Keep holding"; "Opening wallet"; "I read the warning above"; "Endpoints disagree.
Nothing to sign."; "Execute check failed. Nothing to sign."; the fixed tags of
`docs/design/screens/cut1/README.md`; "Pass", "Review", "Stop"; "Unlocks in 0:42"; "Ready to execute";
"Waiting for keeper", "Filled", "Refund pending", "Refunded", "Failed"; "old" on a source chip;
"Close"; "Copy"; "Copied". Provider names on chips follow `docs/design/screens/cut23/README.md`
("CMC", "Coingecko").
