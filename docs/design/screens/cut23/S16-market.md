# S16 Market strip and asset market data

Apps: web desktop and web 390 (P0, Cut 2); Android read (A-16 reads it on Home); iOS read (on Home, when the iOS Home ships with Cut 3). Builder: WEB-17 (`apps/web/src/features/market/`). S16 is two parts: the **market strip** on S05 Overview, and the **market stats** section of the asset detail opened from S06.

## Design intent

1. A signer glances at the market around the treasury: how its assets moved today and the mood of the whole market.
2. First: each held asset's price and day change; then global market cap, BTC dominance and fear and greed; then the stablecoin peg row.
3. The primary action is opening an asset's detail; the strip has no filled button.
4. Never show a price without its provider and age, and never let a value move or resize when a new reading lands.
5. It should read like the price tape pinned above a trading desk: one line, quiet, always current.

## Numeric targets

| Element | Property | Desktop 1280 × 800 | Web 390 × 844 | Android 360 × 800 dp | iOS 375 × 667 pt | Tolerance | Token role |
|---|---|---|---|---|---|---|---|
| Market strip | position on S05 | under the hero, above "Needs you" (right column top) | under the metric grid, above "Needs you" | under the metric grid | under the metric grid | 0 | `layout.sectionGapDesktop` / `layout.sectionGapPhone` above |
| Market strip | height | one row, ≤ 64 px | one row, ≤ 72 px, scrolls sideways | ≤ 72 dp | ≤ 72 pt | 2 | |
| First "Needs you" strip on S05 | top edge, fraction of window height after S16 lands | ≤ 0.34 (right column) | ≤ 0.58 | ≤ 0.62 | ≤ 0.70 | 0.01 | S05 target relaxed by this row; change request to D-02 |
| Asset cells in the strip | count before sideways scroll | 4 | 2.5 (a half cell shows there is more) | 2.5 | 2.5 | none | |
| Asset cell | width | equal fractions | 148 px | 148 dp | 148 pt | 2 | |
| Global cells | count | 3 (market cap, BTC dominance, fear and greed) | 3, after the asset cells | 3 | 3 | none | |
| Values | lines | 1 | 1 | 1 | 1 | none | `type.figure` |
| Peg row | rows | 1 per stablecoin held | same | same | same | none | |
| Peg off-band | threshold | price outside $0.995 to $1.005 turns review | same | same | same | none | |
| Market stats (asset detail) | first value top edge, fraction of window height | ≤ 0.40 | ≤ 0.45 | read only | read only | 0.01 | |
| Skeleton to data | layout shift | 0 px | 0 px | 0 dp | 0 pt | 0 | |
| Hit target of a cell | size | ≥ 44 px high | ≥ 44 px | ≥ 48 dp | ≥ 44 pt | 0 | `layout.touchTarget` |
| Filled buttons | count | 0 | 0 | 0 | 0 | none | |

## Must not change

- S05's hero, metric row and "Needs you" list; the strip is inserted between them, nothing else moves.
- S06's asset rows; market stats sit in the asset detail, under the price chart.
- Reading chip, spread mark and attribution row of this folder's README.

## Layout structure

### Market strip (S05)

- Section placard "Market" with ruler, and on its trailing edge the reading chip of the oldest value in the strip ("CMC 8 s").
- **Asset cells**, one per held asset, in the S06 order (largest value first): symbol (`type.label`), price (`type.figure`), day change under it ("+2.4%", "−0.8%") in `color.pnl.up` or `color.pnl.down` with the sign; spread mark after the price when providers disagree. A cell opens the asset detail.
- **Global cells**: "Market cap" "$2.41T" with day change; "BTC dominance" "58.2%"; "Fear and greed" "62 Greed" with a 5-step scale under it (0 to 100, marker at the value).
- **Peg row** (only when the treasury holds a stablecoin): one line per stablecoin, "USDC $1.0001" with ✓ when inside $0.995 to $1.005, ! and the review colour outside it.
- At the foot of the section: the attribution row, logo form, only when a value in the strip is a Coingecko reading.

### Desktop 1280

The strip is a card across the right column top: 4 asset cells in one row, global cells and peg row in a second row with hairline dividers.

### Web 390

One row that scrolls sideways with scroll snapping per cell; the global cells follow the asset cells. The peg row is a separate line under the strip. No scroll indicator; the half cell at the trailing edge shows there is more.

### Market stats (asset detail, from S06)

- Section "Market" under the price chart: "Price" with both providers (CMC and Coingecko rows, each with its chip), "Day change", "Market cap", "Volume 24 h", and, for tokens with pools, "Pools": top 3 pools by reserve (DEX name, pair, reserve, volume 24 h) with their source chip.
- For a long-tail token (Cut 3): "Mark value" and "Liquidity value" side by side (the value a sale of the holding would fetch through the pools), with the gap "−18.4%".
- Attribution row, logo form, under the section when a Coingecko reading is in it.

### Android (read)

Home shows the strip as on web 390, cells not tappable into a detail until the P1 asset detail ships; the peg row under it. A-16 builds it.

### iOS (read)

Home shows the strip as on web 390 inside the iOS shell ([ios.md](ios.md)); horizontal `ScrollView` with paging per cell; same words.

## Type roles

| Text | Role | Lines allowed | Figures | Notes |
|---|---|---|---|---|
| "Market" placard | `type.placard` | 1 | | |
| Symbol | `type.label` | 1 | | |
| Price | `type.figure` | 1 | tabular | |
| Day change | `type.caption` in pnl colour | 1 | tabular | sign always |
| Global labels | `type.caption` | 1 | | |
| Global values | `type.figure` | 1 | tabular | |
| Fear and greed word | `type.caption` | 1 | | |
| Peg line | `type.body` | 1 | tabular | |
| Market stats labels and values | `type.body`, values right-aligned | 1 | tabular | |
| Pool rows | DEX `type.label`, pair `type.caption`, values `type.monoSmall` | 1 each | tabular | |
| Chips | `type.monoSmall` | 1 | tabular | |

## Data

- `usePrices` (`Reading<Exact>` per mint and provider), `useGlobalMarket` (`GlobalMetrics`), `usePools` (`PoolLiquidity[]`), `usePriceHistory` for the asset chart.
- `TokenInfo` for market cap and volume; `ValuedBalance` for the held assets and order.
- `MarketData.attribution` for the attribution row.

## States to render

Default, one provider old ("CMC 6 min old"), providers apart (spread mark), stablecoin off peg, fear and greed missing (the cell is absent, never "—"), loading (skeleton cells), no market data at all (the strip is absent; S05 is unchanged), market stats of SOL, market stats of a long-tail token, 320 px, font scale 1.3.

## Motion

Shared tables. Values update in place with the change tint. Sideways scroll is native scroll; no auto-scroll, no ticker animation.

## On-screen words

"Market", "SOL", "USDC", "BTC", "ETH", "$130.00", "+2.4%", "−0.8%", "Market cap", "$2.41T", "BTC dominance", "58.2%", "Fear and greed", "62 Greed", "Extreme fear", "Fear", "Neutral", "Greed", "Extreme greed", "USDC $1.0001", "Off peg", "CMC 8 s", "Coingecko 12 s", "CMC 6 min old", "CMC and Coingecko 1.20% apart", "Price", "Day change", "Volume 24 h", "Pools", "Reserve", "Mark value", "Liquidity value", "Data powered by".

## Test ids

`s16`, `s16-strip`, `s16-cell-<symbol>`, `s16-global-cap`, `s16-global-dominance`, `s16-global-feargreed`, `s16-peg-<symbol>`, `s16-attribution`, `s16-stats`, `s16-stats-price-cmc`, `s16-stats-price-coingecko`, `s16-stats-pools`, `s16-stats-liquidity-value`.

## Renders

`S16-1280-day-default.png`, `S16-1280-night-default.png`, `S16-390-day-default.png`, `S16-390-night-default.png`, `S16-390-day-old.png`, `S16-390-day-spread.png`, `S16-390-day-offpeg.png`, `S16-390-day-loading.png`, `S16-1280-day-stats-sol.png`, `S16-390-day-stats-longtail.png`, `S16-a360-day-default.png`, `S16-i375-day-default.png`, `S16-320-day-default.png`, `S16-390-day-scale130.png`, and the S05 pair `S05-390-day-with-market.png` against `S05-390-day-default.png`.

## Open decisions

1. **Which price the strip shows.** Options: CMC in Cut 2 and the policy's source in Cut 3; always the median of the providers. Recommendation: one named provider per value, never a blend, so every number keeps a single source and age.

## Reviewer handoff

Pass "Numeric targets", "Must not change", "Type roles" and "Renders" of this file unchanged.
