# Jupiter read adapter

`createJupiterReader()` returns the `markets`, `quote`, `positions`, and `status` methods of the frozen `PerpsVenue` contract. VEN-02 composes these with the write methods. Import from `@opensquadron/venue-jupiter`.

The adapter uses the contract's injected `Ctx.rpc`. It reads accounts directly, derives vault Position PDAs, and exposes SOL, BTC, and ETH. It does not sign, simulate, or submit transactions. These are read-path projections; signing-path consumers must independently verify their accounts through the signing-path reader.

All six current pool custodies are pinned and decoded. Long positions use their market custody for collateral; short positions use USDC or USDT. Quotes use USDC for shorts. The sixth stable custody adds no derivatives symbol. Owners, discriminators, pools, Position PDA/bump, aggregate oracle mint, account identities and truncation are checked. Unexpected state fails the read; status returns its reason with trading disabled.

Prices come from each supported custody's `dovesAgOracle`, decoded using the on-chain Doves IDL. The older `dovesOracle` feeds are stale at the recorded slot. The aggregate USDT feed is also stale; it is never treated as fresh. The default USDC markets remain available, while an open USDT-collateral position requires a fresh USDT price. Readings preserve endpoint, slot, source time, observation time, and staleness. The stricter of custody and aggregate feed age limits applies. Future timestamps beyond five seconds also mark a price stale. No HTTP price service or API key is required.

The acceptance recording contains three Position accounts owned by `7LdHT9DUys31vKLPUum9UkiyeKUTRdqNRDFyXRoPq5RX`, including its BTC short. Their present sizes are all zero. `positions()` excludes closed positions and the zero-size account of an unfilled request. A separate offline test changes recorded Position bytes to exercise open-exposure projection; it is not evidence of a new on-chain fill.

## Integer equations and rounding

Protocol calculations remain bigint wire integers: USD6, raw token units, BPS, and RATE (1e9). Conversion to contract `Exact` strings occurs at the adapter boundary. No money or price becomes a JavaScript number. The f32 impact exponent is a configuration value; its exact binary fraction is processed with integer square roots.

The reference equations are from [the IDL examples at commit 630cfd7](https://github.com/julianfssen/jupiter-perps-anchor-idl-parsing/tree/630cfd72cad499f45453a53383d7ac6d3e09e022/src/examples): `get-position-pnl.ts`, `get-liquidation-price.ts`, `get-borrow-fee-and-funding-rate.ts`, `get-price-impact-fee.ts`, and `price-impact-fee.ts`. The implementation is independently written; no upstream source or IDL repository code is vendored. Wire layouts are recorded from the on-chain IDL accounts.

- PnL is before fees, truncating the signed raw USD6 result toward zero. Base size is size-at-entry divided by entry price, truncated to 18 decimals.
- Borrow carry is a cost: contract APR is negative, including for shorts. Debt is rounded up from DEBT units before adding it to owned and locked balances. Linear and jump curves follow the reference rounding. Elapsed interest and outstanding borrow fees round upward. Position interest uses the collateral custody, consistent with the liquidation example; the borrow example fetches the market custody instead. This distinction matters for shorts.
- Quote fees include base, linear impact and rolling additive impact; charging rounds upward to USD6. Fractional powers use 36 guard decimals and upward rounding, conservatively bounding the fee. This can overestimate at an exact integer boundary. The rolling minute buffer, decrease sign, expiry, threshold and fee cap are accounted for.
- Liquidation price reproduces the reference's stored-interest and linear-close-fee estimate, with floor divisions. It is clamped at zero. It does not predict future interest or additive close impact. Quotes disclose this limitation. Keeper execution and minimum interest charges can change realized results.
- Leverage is notional divided by current equity after accrued borrow (upward to six decimals; zero if equity is nonpositive). Health is positive equity divided by maintenance margin plus estimated close fees (downward to six decimals). Health at or below one indicates insufficient equity for this estimate. PnL remains before fees.
- Quote capacity is the minimum of per-position cap, remaining global short cap, and available collateral liquidity. Long quotes use the configured global long cap and warn that current aggregate long headroom is unavailable. Leverage checks use collateral after the estimated opening fee. Limits round upward for buys and downward for sells. Caller slippage does not include a time-lock allowance; the planner supplies it before requesting a quote.

## Contract change requests

1. `PerpMarket.minCollateralUsd` must represent an unknown minimum. Until G-J1 measures it, the required field is `"0"`, and every quote explicitly says that this denotes unavailable data. It must not be presented as a verified venue minimum. A nullable minimum or accompanying verification field avoids this ambiguity.
2. RISK-01 must expose its agreed exact/integer helpers and the frozen `venue-jupiter/package.json` must receive an `@opensquadron/risk` dependency through a contract change request before shared monetary arithmetic can be routed through those helpers. The current RISK-01 area is empty and VEN-01 cannot edit it or the manifest. Current protocol equations are contained at the adapter's raw-integer boundary in `math.ts`; consolidation remains open.
3. `PerpMarket` carries one fee, APR and maximum without a side or collateral dimension. These markets describe USDC-backed shorts, with the base opening fee in `feeBps`. `quote()` selects the requested side's collateral and full estimated fee. A side/collateral-aware market contract would expose both carry curves and distinguish aggregate-cap availability.

## Reproduction

Offline checks:

```
npm -w @opensquadron/venue-jupiter test
npm run typecheck
node packages/venue-jupiter/src/read/tools/browser-proof.mjs
```

The browser proof bundles the public package and invokes all four read methods in a browser-like VM without Node's `Buffer` or `process` globals. It is a bundle execution check, not a screen or wallet test.

`fixtures/integrity.json` pins the bytes of the chain recording, IDL layouts, and reference formula outputs. Nine reference cases were produced by executing the pinned upstream equations with RPC fetch and display formatting replaced; formulas were unchanged. Tests compare raw integer outputs for both sides, exhausted margin, linear/jump borrow, debt and zero-owned liquidity. The independent IDL walker checks every current custody against the measured layout. The other tests cover exactness above 2^53, fractional impact, caps, staleness and corrupt state.

To regenerate formula expectations, supply a local checkout of the reference commit:

```
node packages/venue-jupiter/src/read/tools/reference-vectors.mjs /path/to/jupiter-perps-anchor-idl-parsing
```

The tool verifies the commit and pinned source hashes, executes its equations locally, and updates formula/integrity files. It makes no network calls. To refresh the mainnet acceptance bytes, the separate capture script makes only keyless public `getMultipleAccounts` and `getBlockTime` calls:

```
node packages/venue-jupiter/src/read/capture.ts
```

Re-run offline acceptance after either regeneration. No transaction was sent for VEN-01. Keeper fill/close behavior and a measured minimum collateral remain G-J1's live gate.
