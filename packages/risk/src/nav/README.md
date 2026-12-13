# NAV and exposure

Import helpers through `@opensquadron/risk`. They accept the frozen contracts' `ValuedBalance`, `PerpPosition`, `ExposureLine`, `Exact` and `U64` types. Runtime code has no external dependency or network access.

`valueBalance(balance)` converts raw token units using the asset's decimals and multiplies by its price reading. It preserves the entire reading, including stale status, source, endpoint, slot and timestamps. It recomputes value and drops existing shares and liquidity adjustments. A missing price leaves the value absent; a negative price fails. Stale readings remain visible for the consumer's freshness policy.

`calculateNav(balances)` sums `valueUsd` without rounding. Include each vault holding and each venue account's equity once. Venue equity includes collateral, PnL and liabilities; position notional is exposure and is never NAV. For a multi-leg venue account, supply one account-equity balance rather than repeating shared collateral for every leg. Missing valuations fail explicitly. An empty treasury has zero NAV.

`calculateExposure(balances, positions, betaMap?, options?)` returns contract exposure rows in stable asset order. Spot values and signed perp notionals form net exposure. Gross exposure sums the absolute values of individual legs before netting, so opposing positions remain visible. `navSharePct` is signed net exposure divided by total NAV times 100; an overhedge can have a negative share. The default percentage precision is eight decimal places with half-even rounding; callers can supply another precision and named rounding mode. Nonempty exposure requires positive NAV because its percentage is otherwise undefined.

The beta map is keyed by verified mint address. For each supported staking mint, supply `{ asset: "SOL", beta: "1" }` to count its USD value toward SOL. A sensitivity of `"0.8"` contributes 80% of that value. Beta measures return sensitivity; the staking token's price already includes its redemption ratio, which must not be multiplied a second time. Native SOL groups under `SOL`; wrapped SOL requires its own verified mint mapping. Unmapped tokens remain separate by mint, even when their display symbol is SOL. This avoids identifying an asset from an untrusted symbol. There is no hardcoded staking rate or network-fetched registry.

Supply positions representing filled exposure. Requests to open, reduce or close a position are settlement state, not a second position. For an existing position with a pending request, its notional must remain the currently filled notional until settlement. The calculation does not infer a fill from the request status. Venue equity rows supply collateral exposure; position collateral and PnL are not added again.

Run `npm -w @opensquadron/risk test` for the valuation, NAV, exposure, exact-arithmetic and no-float checks. The rule scans all production areas of the risk package, including hedge and treasury, using the installed TypeScript compiler's type information. It rejects number arithmetic, numeric coercion, noninteger or unsafe numeric literals, dynamic evaluation and external runtime imports. Integer metadata such as token decimals, precision, indexes and timestamps may be compared or carried; financial arithmetic uses decimal strings and BigInt.
## Account-level treasury valuation

`calculateTreasuryValuation(snapshot, holdings, positions, at, betaMap?, precision?, idleEquity?)`
accepts an optional array of `IdleVenueEquity` from the verified Phoenix trader read for each
vault. Pass the trader receipt plus `venue: "phoenix"`. Keep vault holdings and live positions
separate. Idle USDC is held at the venue. It contributes to NAV and collateral, never to liquid
vault cash or open exposure. A negative value reduces NAV with zero nonnegative collateral.
Negative total treasury equity remains unavailable.

The caller verifies each account's owner, PDA and source coverage. Supply no idle row for a
verified absent or zero trader. A missing or failed venue read cannot establish zero equity.
Each row must be current, at or above the snapshot slot, exact to six decimals, and unique
by account and Phoenix vault owner. An active Phoenix position for that vault precludes a
second margin row.

`calculateTreasuryValuation(snapshot, holdings, positions, at, betaMap?, options?)` accepts raw vault balances carrying price readings and settled venue legs. It checks owners, prices and times, reprices raw units, reconciles margin accounts and sizes each exposure against total net equity. `calculateVenueEquity(positions)` accepts exact accrued fees or reported equity, reconciles both when present and counts collateral once per account. A future close cost is excluded.

`checkedTreasuryTime(reading, now, maxAgeMs?)` checks both publication and observation timestamps. The default window is 60 seconds. Use the completion time of the read and retain the oldest contributing timestamp through any later quote, simulation or summary.
