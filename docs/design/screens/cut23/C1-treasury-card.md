# C1 Treasury card

Surface: ChatGPT, inline card for `get_treasury` (P1, Cut 3). Builder: MCP-03 (`packages/mcp/src/cards/`), template `ui://opensquadron/treasury.html`. Shared card rules: README "Cards".

## Design intent

1. A person asks ChatGPT about the treasury and sees its worth, how long it lasts and what breaks a rule, in one card.
2. First: NAV; then reserves and runway; then allocation bars; then breach pills and the pending count.
3. The primary action is "Open in app".
4. Never show a value without the card's time, never shorten money, and never show Coingecko-priced figures without the attribution line at the foot.
5. It should read like the cover sheet of S05 folded into a pocket: one big number, three facts, one link.

## Numeric targets

| Element | Property | c360 | c560 | c760 | Tolerance | Token role |
|---|---|---|---|---|---|---|
| NAV | top edge from the card top | ≤ 56 px | ≤ 56 px | ≤ 56 px | 2 | `type.display` phone size |
| NAV | lines | 1; steps down to the narrow display size when it would not fit, never truncated | 1 | 1 | none | cents half size |
| Metric cells | count and layout | 3 in one row: reserves, runway, pending | same | same | none | `type.figure` |
| Allocation bars | rows | top 5 assets, the rest summed as "Other" | same | same | none | print patterns, ink |
| Allocation bar | height | 8 px, `radius.sm` | same | same | 0 | `color.surface.inset` track |
| Breach pills | per row | wrap to 2 rows at most; more shows "+2" | same | same | none | `radius.pill`, stop wash |
| Columns | layout | 1 | 2: NAV and metrics left, allocation right | 2 | none | gap `layout.columnGap` |
| Card height | total | ≤ 420 px | ≤ 320 px | ≤ 300 px | 8 | |
| Foot | items | attribution line, "Open in app" | same | same | none | |
| Size | template bytes | ≤ 300,000 | | | 0 | `CARD_MAX_BYTES` |

## Must not change

- The attribution line and link: exactly the values in the attribution table below, from the G-CG1 file, once per card at the foot.
- NAV, reserve and runway formats equal S05's.

## Layout structure

1. Head (README "Cards"): mark, "OpenSquadron", squadron name ("Desk treasury"), time "14:02".
2. **NAV**: label "NAV" in `type.placard`, value "$319.53" in `type.display`.
3. **Metric row**: "Reserves" "$59.84"; "Runway" "8.0 months" (absent when no monthly spend: the cell reads "Set spend"); "Pending" "2" with "proposals".
4. **Allocation**: one row per asset: symbol, bar filled to `sharePct` with its print pattern, share "81.3%", value "$259.69".
5. **Breaches**: pills with × and the rule in short form: "Single asset SOL 81%", "Runway 5.2 months". None: one pill ✓ "All rules hold" in the pass wash.
6. **Foot**: attribution line (left), "Open in app" ↗ (right).

## Attribution

Taken from `docs/listings/coingecko-attribution.md` section 3 (task G-CG1). `check-attribution.mjs` compares these two cells with that file.

| Field | Value |
|---|---|
| Attribution line | Powered by Coingecko API |
| Attribution link | https://www.coingecko.com/en/api/ |

- Placement: the card foot, once per card, as a link (`TreasuryCard.attribution.text` linked to `TreasuryCard.attribution.url`; both equal the table above).
- Form: text only; the card renders no images (the G-CG1 file allows text only on a card that renders no images).
- When `attribution` is absent (no Coingecko figure in the card), the foot shows only "Open in app".

## Type roles

| Text | Role | Lines allowed | Figures | Notes |
|---|---|---|---|---|
| Head | mark, "OpenSquadron" `type.label`, squadron `type.caption`, time `type.monoSmall` | 1 | tabular | |
| "NAV" | `type.placard` | 1 | | |
| NAV value | `type.display` (phone size) | 1 | tabular | |
| Metric labels | `type.caption` | 1 | | |
| Metric values | `type.figure` | 1 | tabular | |
| Allocation symbol | `type.label` | 1 | | |
| Allocation share and value | `type.monoSmall` | 1 | tabular | |
| Breach pills | `type.tag` | 1 each | tabular | |
| Attribution line | `type.caption`, link underlined | 1 | | |
| "Open in app" | `type.buttonSmall` | 1 | | |

## Data

`TreasuryCard`: `navUsd`, `liquidReservesUsd`, `monthlySpendUsd`, `runwayMonths`, `allocation` (`AllocationLine[]`), `breaches` (`PolicyEvaluation[]` in state breach), `pendingCount`, `attribution`, `link`, `observedAt`, `name`.

## States to render

Default (2 breaches, 2 pending), all rules hold, no monthly spend, no pending ("0"), 9 assets (top 5 and Other), no attribution field, host dark, c360, c560, c760.

## Motion

None. The card renders once in its final state (README "Card first render").

## On-screen words

"OpenSquadron", "Desk treasury", "14:02", "NAV", "$319.53", "Reserves", "$59.84", "Runway", "8.0 months", "Set spend", "Pending", "2", "proposals", "Allocation", "SOL", "USDC", "Other", "81.3%", "$259.69", "Single asset SOL 81%", "Runway 5.2 months", "All rules hold", "Powered by Coingecko API", "Open in app".

## Test ids

`c1`, `c1-nav`, `c1-reserves`, `c1-runway`, `c1-pending`, `c1-allocation`, `c1-asset-<symbol>`, `c1-breaches`, `c1-breach-<rule>`, `c1-attribution`, `c1-open`.

## Renders

`C1-c360-day-default.png`, `C1-c560-day-default.png`, `C1-c760-day-default.png`, `C1-c560-night-default.png`, `C1-c360-day-all-hold.png`, `C1-c360-day-no-spend.png`, `C1-c560-day-many-assets.png`, `C1-c360-day-no-attribution.png`.

## Open decisions

None.

## Reviewer handoff

Pass "Numeric targets", "Must not change", "Type roles", "Attribution" and "Renders" of this file unchanged.
