# iOS adaptations

The iPhone app of Cut 3 (P1): connect, squadrons, home, assets (read), proposals, decoded detail, approve, reject, cancel, execute. Builders: I-01 (shell and kit), I-05 (S01 to S03, S05, S06), I-06 (S09 to S11), I-04 (wallet hand-off), I-08 (push links). Each Cut 1 screen file stays the source for content, words and test ids; this file lists only what changes on iOS. Read screens of Cut 2 and Cut 3 (S16, S18, S22, S23) carry their own iOS block and ship only when an iOS task builds them.

## Design intent

1. The cofounder approves a proposal on his iPhone after reading it decoded on the phone, as the Seeker owner does on Android.
2. First: Home with "Needs you"; one tap opens the proposal; the dock's verb opens the sign sheet.
3. The primary action is the hold in the sign sheet; every other screen reads.
4. Never sign anything the phone did not decode from two endpoints, and never let a sheet's drag or the system back swipe interrupt a hold.
5. It should feel native to the hand (system navigation, sheets and haptics) while reading as the same chart paper as the web and Android apps.

## Numeric targets

| Element | Property | iPhone 375 × 667 pt | iPhone 393 × 852 pt | Tolerance | Token role |
|---|---|---|---|---|---|
| Hit targets | size | ≥ 44 × 44 pt | same | 0 | `layout.touchTargetIos` |
| Gutter | side padding | 16 pt | 16 pt | 0 | `layout.gutterPhone` |
| Tab bar | tabs | 3: Home, Assets, Proposals | 3 | none | system tab bar on `color.surface.overlay` |
| S05 NAV | top edge, fraction of window height | ≤ 0.20 | ≤ 0.17 | 0.01 | `type.display` (narrow size at 375) |
| S05 first "Needs you" strip | fully visible without scrolling | yes | yes | none | |
| S10 title | top edge, fraction of window height | ≤ 0.18 | ≤ 0.16 | 0.01 | `type.title` |
| S10 simulation bar | top edge, fraction of window height | ≤ 0.58 | ≤ 0.50 | 0.01 | |
| S10 dock | anchor | bottom safe area inset | same | 0 | `layout.controlHeight` buttons |
| S11 sheet | height | medium detent; large at accessibility sizes | same | none | `radius.lg` top corners |
| Hold button | distance from screen edges | ≥ 16 pt each side | same | 0 | |
| Press feedback | first visible change after touch-down | ≤ 1 frame, also inside scroll views | same | none | `motion.pressScale`, `motion.pressMs` |
| Hold fill | frame rate | display rate (120 Hz on ProMotion), one shared display link | same | none | |
| Dynamic Type | sizes checked | default, xxxLarge (about 1.3) and AX2 (about 1.9) | same | none | |
| First paint | shell and skeleton after launch from a push | ≤ 100 ms after the first frame | same | none | |

## Must not change

- Every word, tag, chip, test id and state of the Cut 1 screen files; iOS adds only the words listed below.
- The decode, the two-endpoint read and the acknowledgement gate. An endpoint mismatch or failed execute check shows the neutral block; nothing is signed.
- The look: tokens from `packages/ui-tokens/out/Tokens.swift`, Archivo and Martian Mono bundled; no system font for content text.

## Shell

- `TabView` with three tabs, each a `NavigationStack`: **Home** (S05), **Assets** (S06, read), **Proposals** (S09 with its count badge). A tab appears only in a build that ships its screen.
- Navigation bar, inline title: the squadron name and "2 of 2" (tap opens S03 as a sheet); trailing gear opens S02. No large titles: the look's page title sits in content, as on the web.
- Pushed screens use the system push and the edge back swipe; nothing overrides them.
- Sheets are system sheets with detents; drag to dismiss is the system's.
- Fonts scale with Dynamic Type through the system's font metrics per type role; placards, tags and mono chips cap at xxxLarge so they never wrap (the profile's rule: one line each).
- Haptics: selection ticks on segmented controls; the hold's completion haptic as below.

## Per screen

### S01 Connect

- Wallet list: Phantom and Solflare, each with its icon; an installed wallet shows "Connect", one not installed shows "Get" ↗ (App Store). No Mobile Wallet Adapter, no Seed Vault rows.
- "Watch an address" opens a field with paste and scan.
- Connect opens the wallet by its deeplink and returns by link; while away the row shows "Waiting for Phantom".

### S02 Settings

- Grouped list on `color.surface.base`. Rows of the Cut 1 file; "App lock" reads "Face ID" (or "Touch ID") from the device. Notification rows are absent until S26 ships on iOS.

### S03 Squadrons

- Presented as a sheet from the navigation bar. Rows of the Cut 1 file. Import by address, paste link and scan QR (camera permission asked on first scan). No "Create" (web only).

### S05 Home

- As Android Home: hero, 2 × 2 metrics, "Needs you" strips, then the market strip when S16 ships on iOS. Pull to refresh with the system control.

### S06 Assets (read)

- Vault selector, asset rows, "Receive" with address and QR. No "Send" (iOS is read-only here).

### S09 Proposals

- Segmented control "Needs you", "Active", "History" under the navigation bar, pinned while the list scrolls. Strips as in S09. Swipe actions: none (a vote always goes through the detail).

### S10 Proposal detail

- Pushed. Sections in the Cut 1 order; the intelligence panel joins when S18 ships on iOS (read). No "Why" panel on iOS.
- Dock in the bottom safe-area inset, `color.surface.overlay` material; the tab bar hides on push.
- "Copy link" in the navigation bar's trailing menu.

### S11 Sign sheet

- A system sheet at the medium detent (large at accessibility sizes). Content of the Cut 1 file.
- **Hold**: a touch-down starts the fill in the same frame; the haptic generator is prepared at touch-down; completion fires one success haptic and the label becomes "Opening Phantom".
- While the finger is down, the sheet's interactive dismiss is off and the hold button ignores the edge back swipe; lifting the finger restores both.
- VoiceOver: the button's name adds the object ("Hold to approve proposal 3"); double-tap and hold performs the hold with the same fill and duration.
- **Wallet hand-off**: the signed request opens Phantom or Solflare by deeplink; the sheet shows "Confirm in Phantom" and waits for the return link. A transaction above the measured deeplink size limit is not sent to the wallet: the sheet shows "Too large for Phantom" and "Open in web app" ↗ with the proposal link.
- Result, settlement chip and errors as in the Cut 1 file.

### From a push

- A push opens S10 of its proposal inside the Proposals stack, with Proposals selected. The phone re-decodes from chain before showing the detail (skeleton first, no stale content).

## Type roles

The Cut 1 tables apply. iOS adds: navigation bar title in `type.squadName`; segmented control labels in `type.label`; system sheet grabber unchanged.

## Data

The same contract types as the Cut 1 files, through the Swift models generated from the contracts (I-10). The approver's chain reads, decode and builders come from ChainCore (I-02, I-03).

## States to render

For each of S01 to S03, S05, S06, S09 to S11: default at `i393` and `i375`, xxxLarge, AX2 for S10 and S11, and the states the Cut 1 file lists. Plus: S01 waiting for the wallet, S11 holding at 50%, S11 too large for the wallet, S10 opened from a push.

## Motion

| Change | Animation | Duration | Easing role | Reason |
|---|---|---|---|---|
| Push and pop | system | system | system | matches every other app; interruptible by the back swipe |
| Sheet | system detent spring | system | system | finger can grab it mid-flight |
| Press | scale to `motion.pressScale`, released from where it is | `motion.pressMs` | `motion.ease.out` | feedback in the first frame |
| Hold fill | linear progress, one shared display link | `motion.holdToConfirmMs`; flagged `motion.holdToConfirmLongMs` | linear | the press is a mechanism |
| Hold released early | fill returns from its visible position | `motion.fastMs` | `motion.ease.out` | interruptible |
| Tab switch, theme | none | none | none | repeated many times a day |

Reduce motion: system transitions follow the setting; the hold fill still runs.

## On-screen words

iOS adds: "Home", "Assets", "Proposals", "Phantom", "Solflare", "Connect", "Get", "Watch an address", "Waiting for Phantom", "Waiting for Solflare", "Face ID", "Touch ID", "Opening Phantom", "Opening Solflare", "Confirm in Phantom", "Confirm in Solflare", "Too large for Phantom", "Too large for Solflare", "Open in web app".

## Test ids

The Cut 1 ids, set with `accessibilityIdentifier` on the same elements (`s05`, `s10-approve`, ...). iOS adds `ios-tab-home`, `ios-tab-assets`, `ios-tab-proposals`, `s11-too-large`, `s11-open-web`.

## Renders

`<id>-i393-day-<state>.png` and `<id>-i375-day-<state>.png` for every state above, `-xxxl` and `-ax2` suffixes for the type sizes, plus the night theme for S05, S10 and S11 at `i393`. One contact sheet per screen pairs the iOS render with the Android `a412` render of the same state (`<id>-ios-android.png`).

## Open decisions

1. **Tab count.** Options: three tabs now and more as screens ship; four tabs with Risk from the start. Recommendation: three, because Risk has no iOS task in Cut 3 and an empty tab is not allowed.

## Reviewer handoff

Pass "Numeric targets", "Must not change" and "Renders" of this file unchanged.
