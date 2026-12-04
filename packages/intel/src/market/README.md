# Market checks

Import `checkMarket` or an individual `check*` function from `@opensquadron/intel`. Results are the frozen `Finding`
contract. The functions make no network call, read no key and consult no clock: the caller supplies `now`, `maxAgeMs`
and the readings. Read path only; nothing here is part of signing.

| Check | Pass | Review | Stop |
| --- | --- | --- | --- |
| `market.swapMinimum` | Minimum received at or above the reference less the tolerance | Reference price missing, stale, zero or from the future (`DATA_STALE`) | Minimum more than the tolerance under the reference (`PRICE_TOLERANCE_EXCEEDED`) |
| `market.perpLimit` | Limit price on the favourable side, or within the tolerance of the reference | Reference price missing or stale (`DATA_STALE`) | Limit price past the reference on the adverse side by more than the tolerance (`PRICE_TOLERANCE_EXCEEDED`) |
| `market.poolDepth` | Trade at most `maxPoolImpactBps` of the deepest fresh pool for the pair | Trade above that share; no pool, stale pool or zero depth (`DATA_STALE`) | none |
| `market.providerSpread` | Widest gap between providers at most `maxProviderSpreadBps` | Wider gap (`PROVIDER_SPREAD_HIGH`); fewer than two fresh providers (`DATA_STALE`) | none |

## Inputs

- Tolerance is whole basis points: `TOLERANCE_PRESETS_BPS` is 25, 50, 100 and 200; the default is 50 (0.50%).
  Equality with the tolerance passes. Pool impact defaults to 100 bps (1%), provider spread to 100 bps.
- `prices` are reference prices keyed by mint (`"SOL"` for the native asset), all in one quote unit (US dollars).
  Pass the `CompositeReading` from `createCompositeMarket(...).prices` and the finding keeps every provider's reading
  (source, endpoint, ages) and the composite's disagreement. A plain `Reading` works for every check but the spread.
- `minBuyAmount` and `sellAmount` are the decoded display-unit decimals of `DecodedAction`. The reference minimum is
  `sellAmount x sellPrice / buyPrice`. Perp references are keyed by the action's `market`, in the quote unit of its
  `limitPrice`.
- A buy (open long, close short) is limited above the reference at its own risk; a sell (open short, close long) below
  it. Only the adverse side counts.
- `pools` are `PoolLiquidity` rows (for example from the composite's `pools`). The deepest fresh pool whose two mints
  are the swap's pair, in either order, is used; `SOL` and wrapped SOL are the same asset.

## Arithmetic

All comparisons are exact integer arithmetic on the decimal strings; no JavaScript number carries a price or an
amount. Comparisons are by cross-multiplication, never on a rounded figure. Displayed percentages are rounded to four
places: a shortfall or share rounds up (never understated), a premium rounds toward zero. Malformed decimals, a
tolerance that is not a whole number of basis points from 0 to 10000, and invalid timestamps throw `RangeError`.

## Validation

`npm -w @opensquadron/intel test` runs `market.test.ts` on fixed inputs: the 1.9% minimum with tolerance 0.5% is a
Stop, the 0.1% minimum passes, each tolerance preset, the exact edge, both directions for perps, pool share and pool
choice, and provider spread through the real composite reader with two providers 2% apart. No network, no key.
