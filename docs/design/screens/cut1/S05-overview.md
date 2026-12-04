# S05 Overview (web) and Home (Android)

Apps: web desktop, web 390, Android. Builders: WEB-04 (`apps/web/src/features/overview/`), A-08 (`feature/home/`). Reference: `reference.html`, screen S05.

## Design intent

1. A signer opens the app to learn two things: what the treasury is worth now, and whether anything waits for them.
2. The NAV figure is the one display number; the first "Needs you" strip sits right under the hero, inside the first screen on a phone.
3. The primary action is opening the top "Needs you" strip; there is no other filled button on this screen.
4. Never show a value without its source and age, and never let a value move or resize when fresh data lands.
5. It should read like the cover sheet of a flight plan: calm paper, one big number, a short list of what needs a hand.

## Numeric targets

| Element | Property | Desktop 1280 × 800 | Web 390 × 844 | Android 360 × 800 dp | Tolerance | Token role |
|---|---|---|---|---|---|---|
| NAV figure | top edge, fraction of window height | ≤ 0.22 | ≤ 0.16 | ≤ 0.17 | 0.01 | `type.display` |
| NAV figure | lines | 1 at 320 px and font scale 1.3 | 1 | 1 | none | `type.display` |
| First "Needs you" strip | top edge, fraction of window height | ≤ 0.30 (right column) | ≤ 0.50 | ≤ 0.55 | 0.01 | `space.5` above its section header |
| First "Needs you" strip | fully visible without scrolling | yes | yes | yes | none | none |
| Content columns | width split, left to right | 62% and 38% of the content width | 1 column | 1 column | 2% | gap `space.5` |
| Metric row | cells | 2 × 2 inside the hero | 2 × 2 cards | 2 × 2 cards | none | gap `space.2` (phone), hairline dividers (desktop) |
| Metric values | lines | 1 | 1 | 1 | none | `type.figure` |
| "Needs you" strips shown | count before "All proposals" | 4 | 3 | 3 | none | none |
| Page side padding | px or dp | `layout.gutterWide` | `layout.gutter` | `layout.gutter` | 2 | |
| Hit target of a strip | height | ≥ 44 px | ≥ 44 px | ≥ 48 dp | 0 | `layout.touchTarget` |
| Filled buttons | count | 0 | 0 | 0 | none | |
| Skeleton to data | layout shift of the hero and strips | 0 px | 0 px | 0 dp | 0 | |
| First paint | shell and skeleton after navigation | ≤ 100 ms | ≤ 100 ms | ≤ 100 ms | none | |

## Must not change

- The shell of README "Shell" (rail, top bar, app bar, tab bar, bottom navigation).
- The flight strip, formation glyph, source chip and countdown chip exactly as defined in README; S09 shows the same strips.
- The vault selector looks and behaves the same on S05 and S06.

## Layout structure

### Desktop 1280

- Page head (desktop only): placard row with squadron name, "Squads v4" and the multisig short key (three items spaced by `space.4`, no dots); title "Overview" in `type.title`.
- Left column (62%):
  1. **Hero card** with the four registration corner marks: placard "Net asset value" and the vault selector on the trailing edge; NAV in `type.display` with cents at half size; a day-change row (arrow, signed percent in `type.label` bold, signed USD in `type.caption`); allocation bar by asset (hatched patterns, not colour alone) and its legend (3 columns, asset name and share percent).
  2. **Metric row** inside the hero's lower edge, 2 × 2 with hairline dividers: Liquid reserves, Runway, Net SOL exposure, Threshold; each a placard, a `type.figure` value and one `type.caption` line. Four across would wrap "8.0 months" and "1.9976 SOL" at this width.
  3. **Positions summary** (desktop only): section header "Positions" with "Positions" link; one row per venue with an open position: venue placard, "Short 1.00 SOL", notional, settlement chip.
  4. **NAV chart** (P1; absent until built, and nothing reserves its space).
- Right column (38%), top aligned with the hero:
  1. Section header "Needs you" with the count link "1 in proposals".
  2. Up to 4 strips; then "All proposals" link.
  3. Health flags that need a hand appear as strips of kind "Health" with the check name as title (S13 owns the detail).
- Anchors: both columns start under the page head; the right column scrolls with the page (no sticky).

### Web 390

- Order: hero (NAV, day change, allocation bar, legend in 2 columns), "Needs you" (3 strips, then "All proposals"), metric row as a 2 × 2 grid, nothing else.
- The vault selector moves under the NAV placard as a chip "All vaults" with a chevron; it opens a sheet with one row per vault (name, index, value).
- At 320 px reflow the NAV drops to the smaller display step of `type.display` (D-01 names the step) and the legend goes to 1 column.

### Android

- Same order as web 390. Top app bar holds the squadron name. Pull to refresh re-reads both endpoints; the source chip age resets when the read lands.
- "Needs you" strips open S10 as a pushed screen. A position row in the metric grid's "Net SOL exposure" cell opens Positions (S19).
- On a short window the metric grid gives way first (it scrolls below the fold); the first strip stays inside the first screen.

## Type roles

| Text | Role | Lines allowed | Figures | Notes |
|---|---|---|---|---|
| Section headers, metric labels, vault placard | `type.placard` | 1 | none | uppercase, ruler after the header |
| "Overview" | `type.title` | 1 | | desktop only |
| NAV | `type.display` | 1 | tabular | cents half size, `color.text.muted` |
| Day change percent | `type.label` | 1 | tabular | arrow icon and sign; colour paired with sign |
| Day change USD, SOL price | `type.caption` | 1 | tabular | |
| Metric values | `type.figure` | 1 | tabular | unit in the same line |
| Metric captions | `type.caption` | 1 | tabular | |
| Legend names and shares | `type.caption`, share in `type.monoSmall` | 1 | tabular | name ellipsizes, share never |
| Strip parts | see README flight strip | | | |
| Source chip | `type.monoSmall` | 1 | tabular | |

## Data

- `SquadronOverview` (web computes it in the browser from the packages; Android reads it from the server): `navUsd`, `dayChangeUsd`, `dayChangePct`, `liquidReservesUsd`, `monthlySpendUsd`, `runwayMonths`, `exposure` (the SOL line's `netUsd`), `pendingCount`, `observedAt`, `balances` for the allocation bar.
- `SquadronSnapshot.threshold`, `members` (count of members with `vote`), `vaults`.
- "Needs you": `ProposalView` where your key can vote and has not, or the proposal is approved, unlocked and your key can execute; plus `RiskFlag` with `code: "HEALTH"` that are `danger`.
- Positions summary: `PerpPosition` per venue with `pending` for the settlement chip.
- Every value that comes from a market carries a `Reading` and shows its source chip.

## States to render

- Default, day and night, every frame.
- Loading (skeleton from the real hero and 2 strips).
- Cached: values from the last snapshot with "Pyth 3 min old" chip in review colour.
- Nothing needs you: "Needs you" shows the empty line, no strips.
- Watch-only (no wallet): "Needs you" becomes "Waiting for votes" and lists active proposals; no "you" edge on any strip.
- Error: the read failed on both endpoints; the hero keeps the cached values and an error row sits under the hero.
- Long values: NAV of "$12,480,915.27" at 390 and 320 px on one line.
- Font scale 1.3 at 390 and Android 360.

## Motion

Shared table in README. Screen-specific: none. The NAV never counts up on first render.

## On-screen words

- Section and labels: "Overview", "Net asset value", "All vaults", "Vault 0", "Vault 1", "Needs you", "1 in proposals", "All proposals", "Liquid reserves", "Runway", "Net SOL exposure", "Threshold", "Positions", "Squads v4".
- Captions: "+$0.47 today", "−$0.47 today", "SOL $130.00", "Pyth 4 s", "Pyth 3 min old", "USDC and SOL in vaults", "at $40.00 a month", "2 of 2 signers", "1.00 SOL short at Jupiter Perps", "81% of NAV".
- Metric value forms: "$319.53", "8.0 months", "1.9976 SOL", "2 of 2".
- Runway without a monthly spend: value "Set spend", caption "Add a monthly spend in Risk".
- Strip words: see S09.
- Empty: "Nothing needs you", "New proposals and health flags show here.", action "All proposals".
- Watch-only: "Waiting for votes", "Connect a wallet to vote", action "Connect".
- Error: "Could not read the squadron from either endpoint.", "Showing values from 14:02.", action "Try again".
- Vault sheet: "Choose vault", "All vaults".

## Test ids

`s05`, `s05-nav`, `s05-day-change`, `s05-vault-select`, `s05-alloc`, `s05-needs`, `s05-needs-row-<index>`, `s05-all-proposals`, `s05-metric-reserves`, `s05-metric-runway`, `s05-metric-net-sol`, `s05-metric-threshold`, `s05-positions` (desktop), `s05-empty`, `s05-error`.

## Renders

`S05-1280-day-default.png`, `S05-1280-night-default.png`, `S05-390-day-default.png`, `S05-390-night-default.png`, `S05-a360-day-default.png`, `S05-a360-night-default.png`, `S05-a412-day-default.png`, `S05-390-day-loading.png`, `S05-390-day-cached.png`, `S05-390-day-empty.png`, `S05-390-day-watch.png`, `S05-390-day-error.png`, `S05-320-day-long.png`, `S05-390-day-scale130.png`, `S05-a360-day-scale130.png`, `S05-pairs.png` (against `ref-S05-1280-day.png` and `ref-S05-390-day.png`).

## Open decisions

1. **Metric row inside the hero or as its own row.** Options: inside the hero card under the allocation legend (desktop); a separate card row. Recommendation: inside the hero on desktop (2 × 2), a separate 2 × 2 grid of cards on phones, so the desktop hero reads as one cover sheet and the phone keeps the first strip high.

## Reviewer handoff

Pass "Numeric targets", "Must not change", "Type roles" and "Renders" of this file unchanged.
