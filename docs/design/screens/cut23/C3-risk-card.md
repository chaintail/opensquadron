# C3 Risk card

Surface: ChatGPT, inline card for `check_compliance`, `get_exposure` and `simulate_hedge` (P1, Cut 3). Builder: MCP-03 (`packages/mcp/src/cards/`), template `ui://opensquadron/risk.html`. Shared card rules: README "Cards".

## Design intent

1. A person asks whether the treasury is inside its policy and what a hedge would change, and sees the rules, the exposure and the before and after.
2. First: the breach count; then rule rows; then net exposure bars; then the hedge before and after when one was simulated.
3. The primary action is "Draft hedge" (or "Draft rebalance" when the breach is single-asset), which asks ChatGPT to call the matching `draft_*` tool; the card itself creates nothing.
4. Never show a hedge result as a position, and never drop the "Policy" or "On-chain" tag from a rule.
5. It should read like S21 Risk on one sheet: the rules first, the bars second, the scenario last.

## Numeric targets

| Element | Property | c360 | c560 | c760 | Tolerance | Token role |
|---|---|---|---|---|---|---|
| Breach summary | top edge from the card top | ≤ 56 px | ≤ 56 px | ≤ 56 px | 2 | verdict bar |
| Rule rows | count | breaches first, then at most 3 passing rules, "+4 rules" | same | same | none | rule row |
| Exposure bars | rows | 1 per asset with exposure, at most 4 | same | same | none | spot solid, perp hatched |
| Hedge block | columns | before and after stacked | side by side | side by side | none | |
| Hedge band | marker | band drawn on the hedge bar when `band` is present | same | same | none | `color.machine` band |
| Columns | layout | 1 | 1 | 2: rules left, exposure and hedge right | none | gap `layout.columnGap` |
| Card height | total | ≤ 560 px | ≤ 480 px | ≤ 360 px | 8 | |

## Must not change

- Rule rows, tags and words of S23; exposure bars of S21; the tranche bar of README.
- The hedge block is a simulation: it is labelled "Preview" and never "Position".

## Layout structure

1. Head (README "Cards").
2. **Breach summary**: × "2 breaches" in the stop wash or ✓ "All rules hold".
3. **Rules**: rule rows, compact: name, current, limit, glyph, tag.
4. **Exposure**: per asset, "SOL" spot bar and perp bar, net value "$259.69" and "81% of NAV".
5. **Hedge** (when `hedge` is present): placard "Preview", "Short SOL on Jupiter", notional "$130.00", fee "$0.07"; two rows "Before" and "After" each with spot, perp, net and "Hedged 50%"; the band "50% to 65%" with ✓ or × for "after".
6. **Foot**: attribution line when `attribution` is present; action "Draft hedge" or "Draft rebalance".

## Type roles

| Text | Role | Lines allowed | Figures | Notes |
|---|---|---|---|---|
| Summary | `type.label` | 1 | tabular | |
| Rule rows | as S23 | 1 (c760), 2 (c360) | tabular | |
| Exposure labels | `type.label`; values `type.monoSmall` | 1 | tabular | |
| Hedge placard | `type.placard` | 1 | | |
| Hedge values | `type.body` right-aligned | 1 | tabular | sign always on perp |
| Foot action | `type.buttonSmall` | 1 | | |

## Data

`RiskCard`: `evaluations` (`PolicyEvaluation[]`), `exposure` (`ExposureLine[]`), `hedge` (`HedgeSimulation` with `before` and `after` `HedgePoint`s and `band`), `attribution`, `link`, `observedAt`.

## States to render

Two breaches with a hedge preview inside the band, all rules hold with no hedge, hedge after still outside the band, single-asset breach (action "Draft rebalance"), no attribution, c360, c560, c760, host dark.

## Motion

None (README "Card first render").

## On-screen words

"2 breaches", "1 breach", "All rules hold", "+4 rules", "Policy", "On-chain", "Breach", "Exposure", "SOL", "$259.69", "81% of NAV", "Spot", "Perp", "Net", "Preview", "Short SOL on Jupiter", "Notional", "$130.00", "Fee", "$0.07", "Before", "After", "Hedged 50%", "Band 50% to 65%", "Powered by Coingecko API", "Draft hedge", "Draft rebalance"; rule names and values from S23.

## Test ids

`c3`, `c3-summary`, `c3-rules`, `c3-rule-<rule>`, `c3-exposure`, `c3-hedge`, `c3-hedge-before`, `c3-hedge-after`, `c3-band`, `c3-attribution`, `c3-draft`.

## Renders

`C3-c360-day-default.png`, `C3-c560-day-default.png`, `C3-c760-day-default.png`, `C3-c560-night-default.png`, `C3-c360-day-all-hold.png`, `C3-c360-day-outside-band.png`, `C3-c360-day-rebalance.png`.

## Open decisions

None.

## Reviewer handoff

Pass "Numeric targets", "Must not change", "Type roles" and "Renders" of this file unchanged.
