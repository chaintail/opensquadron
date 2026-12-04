# Treasury: runway, concentration, liquidity-adjusted value

Import through `@opensquadron/risk`. All figures are exact decimal strings; each division takes an explicit `{ places, rounding }` or names its own.

- `calculateLiquidReserves(balances, liquidMints)` sums vault holdings in the listed mints. Venue equity and unlisted assets are not reserves; an unpriced liquid holding fails.
- `calculateRunwayMonths(reserves, monthlySpend, options)` is reserves divided by monthly spend. Zero spend has no finite runway and returns `undefined`. Use `floor` to avoid overstating.
- `calculateConcentration(balances, options, assetMap?)` returns `{ asset, sharePct }` rows, largest first, as a share of NAV. A mint in `assetMap` groups under its underlying (staked SOL under SOL); beta is not applied.
- `tokenSideReserveUsd(pools, mint)`: pools carry a total reserve in USD and are read as balanced, so the token side is half. Only pools holding the mint count. Splitting a sale across pools in proportion to depth gives the same impact as one pool with the summed reserve, so the pools are summed.
- `calculateLiquidityAdjustedUsd(value, pools, mint)` is `value * reserve / (reserve + value)`, the constant-product proceeds of selling the holding, rounded down at eight places. It is below mark value for every positive holding; with no depth it is zero.
- `calculatePoolImpactBps(sale, pools, mint)` is `sale / (reserve + sale)` in basis points, rounded up.
- `calculateMaxSaleUsd(maxImpactBps, pools, mint)` is the largest sale within the cap, `reserve * b / (10000 - b)`, rounded down. Sizers split a larger holding into tranches of at most this size.
- `applyLiquidityAdjustment(balances, poolsByMint)` sets `liquidityAdjustedUsd` on vault rows whose mint has pools, beside the unchanged mark value; rows without pool data keep no adjustment. `calculateLiquidityAdjustedNav(balances)` sums adjusted values where set, otherwise mark.

The constant-product model is an approximation of routed execution. The route quote taken at execution time, not this figure, bounds a swap.
