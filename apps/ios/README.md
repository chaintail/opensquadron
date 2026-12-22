# OpenSquadron for iOS

Stock SwiftUI approver app, generated with xcodegen from `project.yml`. Signing goes through wallet
deeplinks. iPhone only, iOS 16 and later, portrait, following the system Light and Dark appearance.

- `App/Shell`: app entry, stock `TabView` and `NavigationStack` stacks, toolbar, system sheets,
  links, detail panel list, the registry script, brand assets, and Debug-only contract fixtures.
- `App/Kit`: reusable SwiftUI components built on stock controls, SF Symbols, Dynamic Type system
  fonts and system semantic colours.
- `App/Features/<Name>/Feature.swift`: one screen each. `App/Panels/<id>/Panel.swift`: one S10
  detail panel each.
- `App/Wallet`, `App/Push`: wallet hand-off and push, owned by their tasks.
- `ChainCore/`: Swift package with the chain codecs, pinned by the shared golden vectors.
- `ci/`: build and test scripts run on the macOS host.

## Design intent

The app looks and behaves like a well-made stock iOS app: system fonts via Dynamic Type text styles
(`.largeTitle`, `.title2`, `.headline`, `.body`, `.subheadline`, `.footnote`, `.caption`), system
semantic colours that follow Light and Dark automatically, stock SwiftUI controls (`Button` styles,
inset grouped `List`, `Section`, `LabeledContent`, `NavigationStack`, `TabView`, `.sheet`,
segmented `Picker`, `ProgressView`, SF Symbols), default radii and materials, and no custom shadows
or gradients. The only shared brand files are the app icon and the small mark from
`packages/ui-tokens/brand/`.

Amounts use `.monospacedDigit()` and exact decimal string arithmetic; addresses use the system
monospaced design; hold-to-confirm stays a prominent button whose fill advances linearly across the
button with release-cancel, haptics and an accessibility action. Touch targets are at least 44 pt.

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
  first screens, needs a `glyph`), `.sheet` (system sheet, S03), `.pushed` (opened by another screen
  or a link).
- A pushed route names its arguments in braces, `"proposal/{multisig}/{index}"`; `links` lists the
  link paths that open it (`"/s/{multisig}/p/{index}"`, both `opensquadron://s/...` and
  `https://<web host>/s/...`), and `homeTab` the tab it opens in.
- A feature that also conforms to `SquadronHeader` gives the navigation bar title.
- Tab counts: the data behind a tab calls `ShellBadges.set(route, count)` (environment object).
- Screens open others with `nav.open("proposal/AbC/3")`, `nav.back()`, `nav.closeSheet()`.
- The root of each screen gets `screenId` as its accessibility identifier; tabs are `ios-tab-<route>`.

A detail panel is a folder `App/Panels/<id>/` whose `Panel.swift` declares `<Id>Panel` (`DetailPanel`),
where `<id>` is a `DetailPanelId`. S10 reads `ShellPanels.panels(for: DetailPanelInput.self)` and
gets them in `DetailPanelId` order.

`xcodegen generate` runs `App/Shell/Scripts/registry.py generate`, which checks each folder, checks
the bundle id against `docs/decisions/owner.json`, writes `App/Shell/Generated/ShellRegistry.swift`
(not committed), and syncs `AppIcon.png` and `BrandMark.imageset` from `packages/ui-tokens/brand/`.
Each build runs `registry.py check`. With no tab screen in the build, the app shows `StartSurface`:
the unaltered mark at 40% of the safe height on the system background with the product name.

## Proposal links on iPhone

The public review address is `https://app.opensquadron.com/s/<multisig>/proposals/<index>`.
The app still accepts the short `/p/` path and `opensquadron://s/` links. Use the squadron
switcher to paste or scan a link without a website association. A link supplies only the
multisig address and positive decimal index. A reviewer checks the address in the app.

Direct opening from the website requires [Associated Domains](https://developer.apple.com/documentation/xcode/supporting-associated-domains).
The app-only capability template is `App/Shell/AssociatedDomains.entitlements`. Default
builds omit it. Opt in only with a matching profile and the HTTPS association file at
`https://app.opensquadron.com/.well-known/apple-app-site-association`. Its app ID uses
the profile’s Application Identifier Prefix followed by `.com.opensquadron.app`.
Use the same prefix for the website’s `APPLE_APP_ID_PREFIX` build setting. Keep any
notification entitlement in the app’s combined entitlements file.

[SwiftUI delivers Universal Links](https://developer.apple.com/documentation/swiftui/view/oncontinueuseractivity(_:perform:))
to `onOpenURL`. The shell also validates continued web activities. Simulator URL tests
exercise the app handlers. Website delivery requires a separate device check.

## Kit

| Part | Swift | Notes |
| --- | --- | --- |
| Type roles | `.kitText(OSType.label, numeric:)`, `KitType` | system fonts via Dynamic Type text styles, `.monospacedDigit()`, system monospaced design |
| Glyphs, mark | `KitGlyph`, `KitGlyphView`, `KitMark`, `KitWordmark` | SF Symbols for glyphs; unaltered brand mark asset for `KitMark`; system `.headline` for `KitWordmark` |
| Buttons | `KitButton`, `KitIconButton`, `KitPressStyle` | stock `.borderedProminent`, `.bordered`, `.plain`, `.controlSize(.large)` for primary actions, >= 44 pt |
| Hold to confirm | `HoldToConfirm`, `HoldFace`, `AckGate`, `NothingToSign` | prominent button with advancing hold fill, release cancels, haptics, accessibility action; stock `Toggle` in `AckGate` |
| Tags and chips | `KitTag`, `ToneTag`, `KeeperTags`, `CheckChip`, `SourceChip`, `CountdownChip`, `SettlementChip`, `FilterChip` | semantic colours + SF Symbols; capsule `.borderedProminent`/`.bordered` filter chips |
| Proposal strip | `FlightStrip`, `Formation`, `StripCheck` | stock grouped list row with thin leading state bar, space-separated meta, semantic pips |
| Numbers and keys | `KitNumber`, `KitTime`, `MoneyText`, `MoneyDisplay`, `LiveValue`, `KeyText` | exact decimal strings, digit-string arithmetic, true minus, no-break space before units |
| Bars | `AllocationBar`, `KitGauge`, `KitPattern` | segmented bar with `LabeledContent` legend; linear `ProgressView` gauge |
| Section, card | `SectionHead`, `KitRuler`, `.kitCard()`, `.kitElevation(_:radius:)` | stock grouped surfaces and `Divider()`; no custom shadows |
| Segmented control | `KitSegmented` | stock `Picker` with `.segmented` style and selection haptic |
| Sheet | `SheetSurface`, `.kitSheet(isPresented:)`, `.kitSheet(item:)` | stock `.sheet` with `.presentationDetents` and default material |
| Layout helpers | `KitFlow`, `.kitImmediateTouches()`, `.kitLoading(_:)`, `.kitTestId(_:)` | wrapping flow layout, instant touch acknowledgement, redaction |

`KitGallery` (Debug builds and Xcode previews only) displays every part in an inset grouped `List`.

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

### What the build reads from the rest of the repository

| Input | Used for |
| --- | --- |
| `packages/ui-tokens/brand/app-icon-1024.png` | the app icon, synced by `registry.py generate` |
| `packages/ui-tokens/brand/mark.svg`, `mark-night.svg` | `BrandMark` (launch screen and small shell mark), synced by `registry.py generate` |
| `packages/contracts/schema/core/DetailPanelId.json` | panel ids and their order on S10 |
| `packages/contracts/fixtures/` | Debug builds only: copied into the bundle, answered on `http://127.0.0.1:8790` |
| `docs/decisions/owner.json` | the https link host (`domain`); the bundle id is checked against `appId` |
