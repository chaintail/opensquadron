# S21 Risk

Apps: web desktop and web 390, Android (read). Builders: WEB-11 (`apps/web/src/features/risk/`), A-11 (`feature/risk/`).

## Design intent

1. A signer checks how exposed the treasury is and how long it lasts: NAV, reserves, runway, net exposure per asset, and what a market move would do.
2. First: the metric row, then the net exposure bars per asset, where the SOL bar shows the hedge.
3. The primary action is "Plan a hedge" from an exposure row (opens S20 with that asset); "Monthly spend" edits in place.
4. Never present a stress figure the `risk` package did not compute, and never show net exposure without gross beside it.
5. It should read like a weight-and-balance sheet: bars against a centre line, a table of what-ifs.

## Numeric targets

| Element | Property | Desktop 1280 × 800 | Web 390 × 844 | Android 360 × 800 dp | Tolerance | Token role |
|---|---|---|---|---|---|---|
| Metric row | cells | 5 (NAV, Liquid reserves, Runway, Leverage, Held at venues) | 2 per row | 2 per row | none | `type.figure` |
| Metric row | top edge, fraction of window height | ≤ 0.22 | ≤ 0.20 | ≤ 0.20 | 0.01 | |
| Exposure bars | top edge, fraction of window height | ≤ 0.46 | ≤ 0.62 | ≤ 0.66 | 0.01 | |
| Exposure bar | height | 16 px | 16 px | 16 dp | 0 | `color.surface.inset` track |
| Exposure bar | scale | centre line at 0; left negative, right positive; same scale for every asset | same | same | none | |
| Concentration bars | rows | one per asset over 1% of NAV | same | same | none | |
| Stress table | rows | scenarios from `RiskReport.stress` | same, 3 columns | same | none | tabular |
| Monthly spend input | hit area | ≥ 44 px | ≥ 44 px | read only | 0 | |

## Must not change

- The net SOL exposure figure equals S05's.
- Stress table values equal the `risk` output for the fixture (acceptance of WEB-11).

## Layout structure

### Desktop 1280

- Head: title "Risk".
- Metric row (5 cells). Runway cell: value, caption "at $40.00 a month", an "Edit" text button turning the spend into an input.
- Two columns (58% and 42%):
  - Left: **Exposure** section: per asset row: asset, gross (`type.caption`), net value and share of NAV, the bar (spot solid, perp hatched in the opposite direction, net marker); "Plan a hedge" text button per row with spot exposure. Under it **Concentration**: horizontal bars with share percent.
  - Right: **Margin** card: "Leverage", "Margin use", "Held at venues"; **Stress** table: Scenario, SOL move, NAV after, Change (signed, coloured).

### Web 390

- Metric grid 2 × 2 plus one full-width cell, exposure rows, concentration, margin card, stress table (Scenario, NAV after, Change).

### Android

- Same as web 390, read-only (no "Plan a hedge"; the monthly spend shows the value set on web). Positions are one tap away: "Positions" row under the margin card.

## Type roles

| Text | Role | Lines allowed | Figures | Notes |
|---|---|---|---|---|
| "Risk" | `type.title` | 1 | | |
| Metric labels | `type.placard` | 1 | | |
| Metric values | `type.figure` | 1 | tabular | |
| Asset names | `type.label` | 1 | | |
| Gross and net | `type.caption`, `type.body` | 1 | tabular | signed |
| Stress cells | `type.body` | 1 | tabular | signed, coloured, sign always shown |

## Data

- `RiskReport`: `navUsd`, `liquidReservesUsd`, `monthlySpendUsd`, `runwayMonths`, `exposure` (`ExposureLine`), `concentration`, `leverage`, `marginUsePct`, `heldAtVenuesUsd`, `stress` (`StressRow`), `observedAt`.

## States to render

Unhedged (before proposal #1), hedged 50% (after the fill: SOL net 0.9976 SOL), no monthly spend set, editing spend, high concentration (review line), loading, error, 320 px, font scale 1.3.

## Motion

Shared table in README. Bars change width without animation when data updates; the change tint applies to the net value only.

## On-screen words

"Risk", "Net asset value", "Liquid reserves", "Runway", "8.0 months", "at $40.00 a month", "Edit", "Monthly spend", "Save", "Set spend", "Leverage", "Held at venues", "Exposure", "Gross", "Net", "of NAV", "Spot", "Perp", "Plan a hedge", "Concentration", "Margin", "Margin use", "Stress", "Scenario", "SOL move", "NAV after", "Change", "SOL −30%", "SOL −10%", "SOL +10%", "SOL +30%", "Positions", "Could not compute risk from the latest read.", "Try again".

## Test ids

`s21`, `s21-nav`, `s21-reserves`, `s21-runway`, `s21-spend-edit`, `s21-leverage`, `s21-venues-held`, `s21-exposure-<asset>`, `s21-exposure-<asset>-net`, `s21-plan-<asset>`, `s21-concentration`, `s21-margin-use`, `s21-stress`, `s21-stress-<scenario>`.

## Renders

`S21-1280-day-default.png`, `S21-1280-night-default.png`, `S21-390-day-default.png`, `S21-390-night-default.png`, `S21-a360-day-default.png`, `S21-a412-night-default.png`, `S21-390-day-unhedged.png`, `S21-390-day-no-spend.png`, `S21-390-day-edit-spend.png`, `S21-320-day-default.png`, `S21-a360-day-scale130.png`.

## Open decisions

None.

## Reviewer handoff

Pass "Numeric targets", "Must not change", "Type roles" and "Renders" of this file unchanged.
