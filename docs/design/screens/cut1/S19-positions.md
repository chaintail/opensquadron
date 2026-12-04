# S19 Positions

Apps: web desktop, web 390, Android (read). Builders: WEB-10 (`apps/web/src/features/positions/`), A-11 (`feature/positions/`). Reference: `reference.html`, screen S19.

## Design intent

1. A signer checks what the squadron holds at each venue: size, price, distance to liquidation, and who owns the account.
2. First: per venue, margin equity and unrealised PnL; then each position as a row with its health bar.
3. The primary action is "Close" on a position, which writes a close proposal; on Android the screen is read-only.
4. Never show a position as open before the keeper fills it, and never hide that the owner is the vault.
5. It should read like an instrument panel: few numbers, aligned, with one bar that tells you how close to the edge you are.

## Numeric targets

| Element | Property | Desktop 1280 × 800 | Web 390 × 844 | Android 360 × 800 dp | Tolerance | Token role |
|---|---|---|---|---|---|---|
| Venue metric row | top edge, fraction of window height | ≤ 0.22 | ≤ 0.20 | ≤ 0.20 | 0.01 | |
| Venue metric row | cells per row | 4 | 2 | 2 | none | `type.figure` |
| First position row | top edge, fraction of window height | ≤ 0.42 | ≤ 0.50 | ≤ 0.55 | 0.01 | |
| Position table | columns | market, side, size, notional, entry, mark, liquidation, carry, health, owner, state, action | card per position | card per position | none | |
| Number columns | alignment | right, tabular, shared decimal edge | right | right | 0 | |
| Health bar | width | 120 px column | full card width | full card width | 2 | `color.surface.inset` track |
| Health bar | thresholds | pass ≥ 50%, review 20% to 50%, stop < 20% | same | same | none | verdict roles |
| "Close" button | height | `layout.controlHeightSmall`, hit ≥ 44 px | ≥ 44 px | absent | 0 | |
| Owner line | lines | 1 | 1 | 1 | none | `type.mono` |

## Must not change

- Settlement chips and source chips of README.
- The venue order: venues with positions first, by gross notional; then nothing (empty venues do not get a card here; the planner lists venues).

## Layout structure

### Desktop 1280

- Page head: title "Positions", line "Positions the vaults hold at perps venues." (`type.body`, secondary).
- One section per venue with a position: section header with the venue name, its maturity tag ("Perpetual") and "Experimental" on Percolator.
  - Metric row: Margin equity, Unrealised PnL (signed, coloured), Gross notional, Leverage.
  - Table, one row per position. Row height ≥ 44 px. Owner cell: "Vault 0" and the account short key with copy; the vault PDA as owner is the proof shown in the video.
  - Row actions on the trailing edge: "Close" (outline) and an explorer icon button "Open on explorer".
- A pending open or close shows as its own row with the settlement chip and no PnL; values that do not exist yet show "—" (em dash) in `color.text.muted`.

### Web 390

- Metric row as 2 × 2.
- Each position as a card: row 1 market and side ("SOL-PERP", tag "Short"), notional on the trailing edge; row 2 a 3-column fact grid (Entry, Mark, Liquidation), row 3 (Size, Carry, PnL); health bar with its percent; owner line; settlement chip; "Close" button full width (outline).

### Android

- Same cards as web 390 without "Close". "Open on explorer" opens the browser.
- Reached from Home (positions summary row) and Risk.

## Type roles

| Text | Role | Lines allowed | Figures | Notes |
|---|---|---|---|---|
| "Positions" | `type.title` | 1 | | |
| Venue name | `type.placard` | 1 | | |
| Metric labels | `type.placard` | 1 | | |
| Metric values | `type.figure` | 1 | tabular | PnL signed |
| Table heads | `type.placard` | 1 | | |
| Table cells | `type.body` | 1 | tabular | |
| Owner key | `type.mono` | 1 | | short form |
| Fact labels (phones) | `type.placard` | 1 | | |
| Fact values (phones) | `type.mono` | 1 | tabular | |
| Health percent | `type.monoSmall` | 1 | tabular | |

## Data

- `PerpPosition[]` grouped by `venue`: `symbol`, `side`, `sizeBase`, `notionalUsd`, `entryPrice`, `markPrice`, `liquidationPrice`, `collateralUsd`, `unrealizedPnlUsd`, `leverage`, `health`, `owner`, `account`, `pending` (Settlement).
- Carry from the venue's `PerpMarket` (borrow or funding, signed, yearly percent).
- Close writes a `perp.close` proposal through the venue adapter and opens S10 of the new proposal.

## States to render

Default (one Jupiter short, filled), pending open ("Waiting for keeper"), closing (close proposal executed, waiting for keeper), refund pending, health in review and in stop, no positions (empty), loading, error, Percolator row with "Experimental", font scale 1.3, 320 px.

## Motion

Shared table in README. Mark price and PnL update in place with the change tint; the health bar width changes without animation.

## On-screen words

- "Positions", "Positions the vaults hold at perps venues.", "Jupiter Perps", "Phoenix", "Percolator", "Perpetual", "Experimental".
- Metrics: "Margin equity", "Unrealised PnL", "Gross notional", "Leverage", "$43.42", "$0.00", "$130.00", "2.99x", "after the open fee", "mark $130.00", "1 position", "cap 3.0x".
- Heads and facts: "Market", "Side", "Size", "Notional", "Entry", "Mark", "Liquidation", "Carry", "Health", "Owner", "State", "PnL".
- Values: "SOL-PERP", "Short", "Long", "1.00 SOL", "$130.00", "−10.4% yearly", "Vault 0", "—".
- States: "Filled", "Waiting for keeper", "Refund pending", "Refunded", "Failed".
- Actions: "Close", "Open on explorer".
- Empty: "No open positions", "Hedges you open from the planner show here.", action "Hedge planner".
- Error: "Could not read positions from Jupiter Perps.", "Try again".

## Test ids

`s19`, `s19-venue-<venue>`, `s19-equity-<venue>`, `s19-pnl-<venue>`, `s19-row-<account>`, `s19-row-<account>-health`, `s19-row-<account>-owner`, `s19-row-<account>-state`, `s19-close-<account>`, `s19-explorer-<account>`, `s19-empty`.

## Renders

`S19-1280-day-default.png`, `S19-1280-night-default.png`, `S19-390-day-default.png`, `S19-390-night-default.png`, `S19-a360-day-default.png`, `S19-a412-night-default.png`, `S19-390-day-pending.png`, `S19-390-day-closing.png`, `S19-390-day-review.png`, `S19-390-day-empty.png`, `S19-390-day-loading.png`, `S19-320-day-default.png`, `S19-390-day-scale130.png`, `S19-pairs.png` (against `ref-S19-1280-day.png` and `ref-S19-390-day.png`).

## Open decisions

1. **Health as percent or as distance to liquidation.** Options: venue health percent; price distance "liquidation 32.8% above mark". Recommendation: the bar shows venue health; the liquidation cell adds the distance in `type.caption` ("+32.8%"), because a signer thinks in price moves.

## Reviewer handoff

Pass "Numeric targets", "Must not change", "Type roles" and "Renders" of this file unchanged.
