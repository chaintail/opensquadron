# OpenSquadron for iOS

SwiftUI approver app, generated with xcodegen from `project.yml`. Signing goes through wallet deeplinks.
iPhone only, iOS 16 and later, portrait, the day palette of the token file.

- `App/Shell`: app entry, tabs and navigation stacks, toolbar, sheets, links, detail panel list, the
  registry script, assets, and the Debug-only contract fixtures.
- `App/Kit`: the component kit, lifted from the web kit (`packages/ui-web`).
- `App/Features/<Name>/Feature.swift`: one screen each. `App/Panels/<id>/Panel.swift`: one S10 detail panel each.
- `App/Wallet`, `App/Push`: wallet hand-off and push, owned by their tasks.
- `ChainCore/`: Swift package with the chain codecs, pinned by the shared golden vectors.
- `ci/`: build and test scripts run on the macOS host.

## Design intent

1. The person came to read a fact or sign something; every part says the fact first, in numerals with units.
2. First seen: the value or the label, never decoration. Blue is your turn, magenta the machine, green cleared, amber look twice, red stop.
3. The one primary action is a hold, never a tap: the fill runs from the leading edge in the same frame as the touch.
4. Never: a signature on a tap, a dialog on top of a hold, a sheet that slides away under a held finger, money rounded past its display rule, a unit on its own line, a separator dot between items.
5. It should feel native to the hand (system tabs, push, sheets and haptics) and read as the same chart paper as the web and Android apps.

## Numeric targets

| Element | Property | Target | Tolerance | Token role |
| --- | --- | --- | --- | --- |
| Any control | hit area | ≥ 44 × 44 pt | 0 | `layout.touchTargetIos` |
| Page | side padding | 16 pt | 0 | `layout.gutterPhone` |
| Primary and hold button | height | 52 pt | 0 | `layout.controlHeight` |
| Small button | height | 38 pt visible inside 44 pt | 0 | `layout.controlHeightSmall` |
| Icon button | size | 40 pt visible inside 44 pt | 0 | `layout.iconButton` |
| Any control | press | scale 0.96 over 120 ms, first frame, also inside scroll views | 1 frame | `motion.pressScale`, `motion.pressMs` |
| Hold fill | duration | 1100 ms; 2400 ms for reject and after an acknowledgement; linear | 1 frame | `motion.holdToConfirmMs`, `motion.holdToConfirmLongMs` |
| Hold fill | frame rate | display rate (120 Hz on ProMotion), one shared display link | none | |
| Hold released early | return | from where it is to empty over 120 ms | 1 frame | `motion.fastMs` |
| Hold complete | haptic | one success haptic, prepared at touch-down | none | |
| Tag, source and countdown chip | height | 20 pt, digits tabular | 0 | `layout.tagHeight` |
| Filter chip | height | 36 pt visible inside 44 pt | 0 | `layout.chipHeight` |
| Flight strip | edge, padding, title | 6 pt, 12 pt, at most 2 lines | 0 | `layout.stripEdge`, `space.3`, `type.heading` |
| Formation dart | cell, gap, gate gap, height | 12, 4, 7, 15 pt | 0 | `OSSigner` |
| Sheet | detents | medium and large; large only at accessibility sizes | none | `radius.lg` |
| Value change | tint | up or down colour with a wash, fades over 1000 ms, nothing moves | 1 frame | `motion.highlightMs` |
| Start surface | mark centre | 0.40 of the safe height | 0.01 | `layout.icon` × 2 |
| Type | Dynamic Type | every role scales; placards, tags and small mono chips stop at xxxLarge | none | `OSType` |

Every colour, size, radius, stroke, duration and curve comes from `packages/ui-tokens/out/Tokens.swift`,
compiled into the app as it is. A few anatomy values have no token and are the web kit's own
(the allocation bar's 30 pt height and 2 pt gap, the gauge's 6 pt track, the print-pattern pitch);
each is named where it is used.

## Screens and panels register by folder

A screen is a folder `App/Features/<Name>/` whose `Feature.swift` declares `<Name>Feature`:

```swift
struct ProposalsFeature: Feature {
    var route: String { "proposals" }
    var title: String { "Proposals" }
    var placement: Placement { .tab }
    var order: Int { 2 }
    var screenId: String { "s09" }
    var glyph: KitGlyph? { .queue }

    func screen(_ args: RouteArgs, _ nav: ShellNavigator) -> some View {
        ProposalsScreen(nav: nav)
    }
}
```

- `placement`: `.tab` (tab bar, by `order`), `.toolbar` (trailing navigation bar button on the tabs'
  first screens, needs a `glyph`), `.sheet` (system sheet, S03), `.pushed` (opened by another screen or a link).
- A pushed route names its arguments in braces, `"proposal/{multisig}/{index}"`; `links` lists the
  link paths that open it (`"/s/{multisig}/p/{index}"`, both `opensquadron://s/...` and
  `https://<web host>/s/...`), and `homeTab` the tab it opens in.
- A feature that also conforms to `SquadronHeader` gives the navigation bar title (squadron name and "2 of 2").
- Tab counts: the data behind a tab calls `ShellBadges.set(route, count)` (environment object).
- Screens open others with `nav.open("proposal/AbC/3")`, `nav.back()`, `nav.closeSheet()`.
- The root of each screen gets `screenId` as its accessibility identifier; tabs are `ios-tab-<route>`.

A detail panel is a folder `App/Panels/<id>/` whose `Panel.swift` declares `<Id>Panel` (`VenuePanel`),
where `<id>` is a `DetailPanelId`. S10 reads `ShellPanels.panels(for: DetailPanelInput.self)` and
gets them in `DetailPanelId` order.

`xcodegen generate` first runs `App/Shell/Scripts/registry.py generate`, which checks each folder
(name, file, declared type, panel id) and writes `App/Shell/Generated/ShellRegistry.swift` (not
committed). Each build runs `registry.py check` and stops with "run xcodegen generate" when a folder
was added since. With no tab screen in the build the app shows the start surface: the mark at 40%
of the safe height and the word mark.

## Kit

Each part keeps the web part's anatomy, sizes, motion timings and token roles.

| Part | Swift | Notes |
| --- | --- | --- |
| Type roles | `.kitText(OSType.label, numeric:)`, `KitType` | Archivo and Martian Mono at the role's weight and width axes, tabular figures, Dynamic Type |
| Glyphs, mark | `KitGlyph`, `KitGlyphView`, `KitMark`, `KitWordmark` | the reference entry's glyph set plus `out` (↗) and `refresh` (↻); mark and darts drawn from the token path data |
| Buttons | `KitButton`, `KitIconButton`, `KitPressStyle` | primary, secondary, danger, pass; small; wide |
| Hold to confirm | `HoldToConfirm`, `HoldFace`, `AckGate`, `NothingToSign` | `done:` names the wallet ("Opening Phantom"); turns the sheet's drag off while held |
| Tags and chips | `KitTag`, `ToneTag`, `KeeperTags`, `CheckChip`, `SourceChip`, `CountdownChip`, `SettlementChip`, `FilterChip` | tag texts fixed; countdowns tick together on whole seconds |
| Flight strip | `FlightStrip`, `Formation`, `StripCheck` | edge colour by state; one dart per voter, gate after the threshold |
| Numbers and keys | `KitNumber`, `KitTime`, `MoneyText`, `MoneyDisplay`, `LiveValue`, `KeyText` | exact decimal strings in, digit-string arithmetic, named rounding, true minus, no-break space before units |
| Bars | `AllocationBar`, `KitGauge`, `KitPattern` | print patterns, so colour is never the only signal |
| Section, card | `SectionHead`, `KitRuler`, `.kitCard()`, `.kitElevation(_:radius:)` | shadows drawn from the `OSElevation` layers, spread included |
| Segmented control | `KitSegmented` | no animation, a selection haptic |
| Sheet | `SheetSurface`, `.kitSheet(isPresented:)`, `.kitSheet(item:)` | the system sheet with the kit's detents and surface |
| Layout helpers | `KitFlow`, `.kitImmediateTouches()`, `.kitLoading(_:)`, `.kitTestId(_:)` | wrap rows; press feedback without the scroll view's delay; stand-in content while loading |

Not lifted, because no iOS screen of Cut 3 uses them: `Table`, `Sparkline`, `MeterRows`, `Explain`.
`KitGallery` (Debug builds and Xcode previews only) shows every part on one page.

## Build, test and gate

Swift is never compiled on the Linux hosts. From do-box, the gate copies a worktree to the Mac,
runs the ChainCore tests, `xcodegen generate` and an iOS Simulator build:

```
ops/dev-mac/ios-gate.sh <worktree> <name>
```

On the Mac, from `apps/ios`:

```
xcodegen generate
xcodebuild -project OpenSquadron.xcodeproj -scheme OpenSquadron \
  -destination 'platform=iOS Simulator,name=iPhone 17' CODE_SIGNING_ALLOWED=NO test
TEST_RUNNER_KIT_RENDER_DIR=<folder> xcodebuild ... test -only-testing:OpenSquadronTests/KitRenderTests
```

Tests live in `App/**/Tests/` (any feature's own `Tests` folder joins the test target without a
project change). `KitRenderTests` writes the kit at 393 and 375 pt wide and at xxxLarge type as PNG
files when `KIT_RENDER_DIR` is set.

### What the build reads from the rest of the repository

| Input | Used for |
| --- | --- |
| `packages/ui-tokens/out/Tokens.swift` | every value of the kit and the shell; compiled as a source file, never copied |
| `packages/ui-tokens/fonts/*.ttf` | Archivo and Martian Mono, bundled and listed in `UIAppFonts` |
| `packages/ui-tokens/brand/app-icon-1024.png` | the app icon, kept in step by `registry.py generate` |
| `packages/contracts/schema/core/DetailPanelId.json` | panel ids and their order on S10 |
| `packages/contracts/fixtures/` | Debug builds only: copied into the bundle, answered on `http://127.0.0.1:8790` |
| `docs/decisions/owner.json` | the https link host (`domain`); the bundle id is checked against `appId` |

### Debug fixtures

Debug builds copy the contract fixtures into the bundle and answer the Android debug build's paths
from them through a URL protocol on `ShellFixtures.baseURL`: `/v1/health`,
`/v1/squadrons/<multisig>/positions`, `/v1/squadrons/<multisig>/health` and `/fixtures/<set>/<file>.json`;
every other path is a 404 with an `ApiError` body. The fixture code is compiled only in Debug and
the Release build stops if its bundle carries the fixture folder.

## Acceptance (I-01)

Checked on 2026-12-04 on the build Mac `dev-mac` (macOS 26.6.2, arm64):

| Tool | Version |
| --- | --- |
| Xcode | 26.1.1 (17B100) |
| Swift | 6.2.1 (swiftlang-6.2.1.4.8), app compiled in Swift 5 language mode |
| xcodegen | 2.46.0 |
| Simulator runtime | iOS 26.1 (23B80, 23B86); devices iPhone 17, iPhone 17 Pro, iPhone 17 Pro Max, iPhone Air |

Signing identities in the Mac's keychain (`security find-identity -v -p codesigning`), both in the owner's name:

| Identity | Team or user id | SHA-1 |
| --- | --- | --- |
| Apple Distribution | PHZX7AVSG3 | A4A4FBF2BC36CD8D59B24216C77CE337D06D37CD |
| Apple Development | U5CW6S8U69 | B94B946678DA0DF473D573004D52A0B47380974F |

`project.yml` sets no team; simulator builds need none. The release pipeline (I-07) passes
`DEVELOPMENT_TEAM` on the xcodebuild command line.

Results: the gate builds the app for the iOS Simulator; `xcodebuild test` on a fresh iPhone 17
simulator (iOS 26.1) runs 30 tests with 0 failures; the app installs, launches, shows the start
surface and stays up after an `opensquadron://` link.
