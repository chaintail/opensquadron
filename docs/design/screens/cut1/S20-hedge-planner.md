# S20 Hedge planner

Apps: web desktop and web 390 only (no Android in Cut 1). Builder: WEB-09 (`apps/web/src/features/hedge/`). Reference: `reference.html`, screen S20.

## Design intent

1. A signer decides how much SOL exposure to remove and gets one hedge proposal sized for it.
2. First: the exposure and the hedge-ratio tape; the result (short notional) updates beside it as the marker moves.
3. The primary action is "Create proposal"; it is the only filled button.
4. Never show a result the `risk` package did not compute, and never let a venue that cannot close a position look ready.
5. It should feel like plotting a course on a chart: one marker you drag, the numbers it implies, and the scenario strip that shows both outcomes.

## Numeric targets

| Element | Property | Desktop 1280 × 800 | Web 390 × 844 | Tolerance | Token role |
|---|---|---|---|---|---|
| Hedge-ratio tape | top edge, fraction of window height | ≤ 0.46 | ≤ 0.38 | 0.01 | `color.machine.base` marker |
| Hedge-ratio tape | step | 1% (keyboard), 5% detents on drag | same | none | |
| Hedge-ratio tape | hit area height | ≥ 44 px | ≥ 44 px | 0 | `layout.touchTarget` |
| Result card | anchor | right column, sticky `space.5` under the top bar | bottom dock summary plus full card below the inputs | 0 | |
| Short notional | role | `type.display` (the screen's one display figure) | `type.display` smaller step | none | |
| Columns | split | 58% inputs and 42% result | 1 column | 2% | gap `space.6` |
| Venue table | rows | 3 (Jupiter Perps, Phoenix, Percolator) | 3 cards | none | |
| Scenario strip | cells | 11 (−50% to +50% in steps of 10) | 11, scrolls sideways with the 0% cell centred on open | none | |
| Result update | after a marker move | same frame | same frame | none | |
| Create button | anchor | bottom of the result card | dock above the bottom inset | 0 | `layout.controlHeight` |
| Filled buttons | count | 1 | 1 | none | |

## Must not change

- Every figure comes from `@opensquadron/risk` exact helpers; the screen formats and never computes money.
- The venue status words and reasons come from `VenueStatus.reasons` mapped to the words listed below.
- The created proposal decodes to the entered hedge (acceptance of WEB-09).

## Layout structure

### Desktop 1280

- Page head: title "Hedge planner", line "Short a perp to offset SOL the vaults hold."
- Left column:
  1. **Hedge ratio** card (magenta-edged plan card). Its head row is the exposure: "SOL held", the amount from holdings, its USD value, and an "Edit" text button that turns the amount into an input for a what-if (a "What-if" tag shows while edited; "Reset" returns to holdings). Under the head: placard "Drag to set the ratio", the percent and the short size on the trailing edge; the tape (0% to 100%, ticks each 10%, marker draggable, an input range underneath for keyboard and screen readers); scale labels 0%, 25%, 50%, 75%, 100%.
  2. **Price move** card: a slider from −50% to +50% (step 5%), label "If SOL moves" and the value.
  3. **Venues** table: Venue, Fee, Carry, Depth or cap, Status (word plus reason), Maturity. The chosen row has the magenta leading edge; a row whose status is not tradable is muted and cannot be chosen. Percolator carries "Experimental".
  4. **Scenario strip** (full width under both columns): 11 cells, each with the SOL move on top, then the hedged change (ink) and the unhedged change (muted, dashed underline), signed and coloured; the cell matching the price-move slider is outlined.
- Right column, sticky: **Result** card: Short notional (`type.display`) and the size in SOL; kv rows: Collateral, Leverage (with a stepper inside the leverage cap), Liquidation price (with distance), Carry, Remaining net exposure; then exposure bars "Now" and "After"; then "Create proposal" (filled) and the line "Vault 0 pays the collateral. Both signers approve it first."

### Web 390

- Order: Hedge ratio (with the exposure head), Price move, Venues as cards (name and status tag, then Fee, Carry and Depth or cap as a 3-column fact row, then the reason), Result card, Scenario strip.
- A bottom dock shows "Short $130.00" and "Create proposal" at all times after the first marker move; tapping the summary scrolls to the Result card.

## Type roles

| Text | Role | Lines allowed | Figures | Notes |
|---|---|---|---|---|
| "Hedge planner" | `type.title` | 1 | | |
| Card placards, table heads | `type.placard` | 1 | | |
| Ratio percent | `type.figure` in `color.machine.base` | 1 | tabular | |
| Short notional | `type.display` | 1 | tabular | |
| kv labels and values | `type.body` | 1 | tabular | values right-aligned |
| Venue status reason | `type.caption` | 2 | | |
| Scale labels, scenario moves | `type.monoSmall` | 1 | tabular | |
| Scenario values | `type.caption` | 1 | tabular | signed |
| Dock summary | `type.label` | 1 | tabular | |

## Data

- `ExposureLine` for SOL (spot) and `ValuedBalance` for the holdings amount.
- `PerpMarket` per venue for fee, carry, depth or cap; `VenueStatus` (`tradable`, `closePath`, `reasons`) for the status column; `VenueCapabilities`.
- `HedgeRequest` built from the ratio, venue, collateral and leverage; `PerpQuote` for the result (size, collateral, liquidation price, expected fill).
- Scenario values from `@opensquadron/risk`.
- "Create proposal" builds through the venue adapter and SQ builders, then opens the wallet and, after the create signature, S10 of the new proposal.

## States to render

Default (ratio 50%), ratio 0% (button disabled, "Pick a ratio above 0%"), what-if edited exposure, Phoenix chosen when data only (cannot be chosen; shows reason), Percolator row with "Experimental" and "No close path", leverage at the cap, price-move slider at −50% and +50%, creating (button busy "Opening wallet"), created (toast "Proposal #3 created" and S10 opens), error from the quote ("Jupiter did not return a quote. Try again."), loading, 320 px, font scale 1.3.

## Motion

| Change | Animation | Duration | Easing role | Reason |
|---|---|---|---|---|
| Marker drag | follows the pointer, snaps to 5% detents on release | none while dragging, `motion.fastMs` to the detent | `motion.ease.out` | direct manipulation |
| Result values | update in place, no tint while dragging; tint once on release | `motion.highlightMs` | `motion.ease.out` | data being read |
| Scenario highlight cell | outline moves at once | none | none | repeated action |
| Venue row choose | edge colour appears | `motion.fastMs` | `motion.ease.out` | feedback |

## On-screen words

- "Hedge planner", "Short a perp to offset SOL the vaults hold.", "Drag to set the ratio", "If SOL moves", "SOL price move", "Hedged", "Unhedged", "Scenarios", "Hedged over unhedged".
- Exposure: "Exposure", "SOL held", "1.9976 SOL", "$259.69", "Edit", "What-if", "Reset".
- Ratio: "Hedge ratio", "50%", "1.00 SOL short", "0%", "25%", "75%", "100%".
- Price move: "If SOL moves", "−20%".
- Venues: "Venues", "Venue", "Fee", "Carry", "Depth or cap", "Status", "Maturity", "Jupiter Perps", "Phoenix", "Percolator", "0.06%", "−10.4% yearly", "Ready", "Data only", "No close path", "Not in the app yet", "Experimental", "Perpetual", "Vault trading opens when its check passes", "The app cannot build a close here right now", "Its market maker refuses the close. A direct close works but is not in the web app yet.", "The web app does not build trades here yet", "Vault trading and closing work on mainnet. The web app does not build them yet."
- Result: "Result", "Short notional", "$130.00", "Collateral", "43.50 USDC", "Leverage", "2.99x", "Liquidation price", "$172.60", "+32.8%", "Carry", "−$13.52 yearly", "Remaining net exposure", "0.9976 SOL", "Now", "After", "Create proposal", "Vault 0 pays the collateral. Both signers approve it first.".
- Scenario: "Hedged", "Unhedged", "−50%", "0%", "+50%", "−$64.84", "−$129.84".
- States: "Pick a ratio above 0%", "Opening wallet", "Proposal #3 created", "Jupiter did not return a quote.", "Try again".

The word "Ready" in the venue table is the venue's status; it never appears on a proposal.

## Test ids

`s20`, `s20-exposure`, `s20-exposure-edit`, `s20-ratio`, `s20-ratio-input`, `s20-price-move`, `s20-venue-<venue>`, `s20-venue-<venue>-status`, `s20-result-notional`, `s20-result-collateral`, `s20-result-leverage`, `s20-result-liquidation`, `s20-result-carry`, `s20-result-remaining`, `s20-scenario`, `s20-scenario-<move>`, `s20-create`.

## Renders

`S20-1280-day-default.png`, `S20-1280-night-default.png`, `S20-390-day-default.png`, `S20-390-night-default.png`, `S20-390-day-zero.png`, `S20-390-day-whatif.png`, `S20-1280-day-venues.png`, `S20-390-day-creating.png`, `S20-390-day-error.png`, `S20-390-day-loading.png`, `S20-320-day-default.png`, `S20-390-day-scale130.png`, `S20-pairs.png` (against `ref-S20-1280-day.png` and `ref-S20-390-day.png`).

## Open decisions

1. **Leverage control.** Options: a stepper inside the result card; a slider in the inputs column. Recommendation: a stepper of 0.5x steps beside the leverage value, capped by the squadron's leverage cap, because leverage follows from collateral and most signers keep the default.

## Reviewer handoff

Pass "Numeric targets", "Must not change", "Type roles" and "Renders" of this file unchanged.
