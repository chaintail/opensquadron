# Jupiter read adapter

`createJupiterReader()` returns the `markets`, `quote`, `positions`, and `status` methods of the frozen `PerpsVenue` contract. VEN-02 composes these with the write methods. Import from `@opensquadron/venue-jupiter`.

The adapter uses the contract's injected `Ctx.rpc`. It reads accounts directly, derives vault Position PDAs, and exposes SOL, BTC, and ETH. It does not sign, simulate, or submit transactions. These are read-path projections; signing-path consumers must independently verify their accounts through the signing-path reader.

All six current pool custodies are pinned and decoded. Long positions use their market custody for collateral; short positions use USDC or USDT. Quotes use USDC for shorts. The sixth stable custody adds no derivatives symbol. Owners, discriminators, pools, Position PDA/bump, aggregate oracle mint, account identities and truncation are checked. Unexpected state fails the read; status returns its reason with trading disabled.

Prices come from each supported custody's `dovesAgOracle`, decoded using the on-chain Doves IDL. The older `dovesOracle` feeds are stale at the recorded slot. The aggregate USDT feed is also stale; it is never treated as fresh. The default USDC markets remain available, while an open USDT-collateral position requires a fresh USDT price. Readings preserve endpoint, slot, source time, observation time, and staleness. The stricter of custody and aggregate feed age limits applies. Future timestamps beyond five seconds also mark a price stale. No HTTP price service or API key is required.

The acceptance recording contains three Position accounts owned by `7LdHT9DUys31vKLPUum9UkiyeKUTRdqNRDFyXRoPq5RX`, including its BTC short. Their present sizes are all zero. `positions()` excludes closed positions and the zero-size account of an unfilled request. A separate offline test changes recorded Position bytes to exercise open-exposure projection; it is not evidence of a new on-chain fill.

## Integer equations and rounding

Protocol equations use USD6, raw token units, BPS, and RATE (1e9). PnL and liquidation use the exact decimal helpers exported by `@opensquadron/risk` on integer strings, retaining each protocol rounding step before returning wire integers. Effective leverage uses `calculateLeverage` with explicit six-place upward rounding. The liquidation equation remains venue-specific; risk supplies its arithmetic. No money or price becomes a JavaScript number. The f32 impact exponent is a configuration value; its exact binary fraction is processed with integer square roots.

The reference equations are from [the IDL examples at commit 630cfd7](https://github.com/julianfssen/jupiter-perps-anchor-idl-parsing/tree/630cfd72cad499f45453a53383d7ac6d3e09e022/src/examples): `get-position-pnl.ts`, `get-liquidation-price.ts`, `get-borrow-fee-and-funding-rate.ts`, `get-price-impact-fee.ts`, and `price-impact-fee.ts`. The implementation is independently written; no upstream source or IDL repository code is vendored. Wire layouts are recorded from the on-chain IDL accounts.

- PnL is before fees, truncating the signed raw USD6 result toward zero. Base size is size-at-entry divided by entry price, truncated to 18 decimals.
- Borrow carry is a cost: contract APR is negative, including for shorts. Debt is rounded up from DEBT units before adding it to owned and locked balances. Linear and jump curves follow the reference rounding. Elapsed interest and outstanding borrow fees round upward. Position interest uses the collateral custody, consistent with the liquidation example; the borrow example fetches the market custody instead. This distinction matters for shorts.
- Quote fees include base, linear impact and rolling additive impact; charging rounds upward to USD6. Fractional powers use 36 guard decimals and upward rounding, conservatively bounding the fee. This can overestimate at an exact integer boundary. The rolling minute buffer, decrease sign, expiry, threshold and fee cap are accounted for.
- Liquidation price reproduces the reference's stored-interest and linear-close-fee estimate, with floor divisions. It is clamped at zero. It does not predict future interest or additive close impact. Quotes disclose this limitation. Keeper execution and minimum interest charges can change realized results.
- Leverage is notional divided by current equity after accrued borrow (upward to six decimals; zero if equity is nonpositive). Health is positive equity divided by maintenance margin plus estimated close fees (downward to six decimals). Health at or below one indicates insufficient equity for this estimate. PnL remains before fees.
- Quote capacity is the minimum of per-position cap, remaining global short cap, and available collateral liquidity. Long quotes use the configured global long cap and warn that current aggregate long headroom is unavailable. Leverage checks use collateral after the estimated opening fee. Limits round inward, inside the slippage band: downward for buys and upward for sells, so the builder's exact band check accepts every quote. Caller slippage does not include a time-lock allowance; the planner supplies it before requesting a quote.

## v1.1 market terms

Every market and side explicitly reports `minCollateral: { state: "unknown" }` until G-J1 measures a minimum. The legacy `minCollateralUsd: "0"` remains for compatibility; it is not a verified minimum.

Top-level fee, carry, capacity and active status retain their USDC-short meaning. Each market also includes three `sides`: a long backed by the market asset, a USDC short, and a USDT short. Fees are the market custody's base opening fee; quotes add impact. Carry uses the backing custody's borrow curve and oracle provenance. Each side checks the market and backing custody's increase permission and price freshness. The recorded USDT feed is stale, so that side is inactive without disabling fresh long or USDC terms.

Long capacity is bounded by the configured aggregate cap (`maxSizeBasis: "configured"`); aggregate long headroom is unavailable. Short capacity subtracts aggregate short exposure (`"remaining"`). Both also apply the per-position cap and backing custody's available liquidity. Stale-side capacity is descriptive and cannot authorize a trade. Quotes still select USDC for shorts because `HedgeRequest` has no collateral selector.

The original minimum, side metadata and shared-risk requests are resolved by contracts v1.1 and this follow-up. No new contract or manifest changes are requested.

## Cross-owner change request

VEN-02: make `src/write/wire.ts` import its `Buffer` implementation explicitly. Its top-level `Buffer.from` constants prevent the public package root from loading in a browser without a Buffer global. The unchanged baseline reader plus the integrated write module reproduces the failure. VEN-01b does not modify the write area; its browser proof is scoped to the read entry until the write owner fixes public-root loading.

## Reproduction

Offline checks:

```
npm -w @opensquadron/venue-jupiter test
npm run typecheck
node packages/venue-jupiter/src/read/tools/browser-proof.mjs
node scripts/verify.mjs --offline
```

The browser proof bundles `src/read/index.ts` and invokes all four read methods in a browser-like VM without Node's `Buffer` or `process` globals. It is a read-entry bundle execution check, not a public-root, screen or wallet test; the public-root blocker is recorded above.

VEN-01b regenerates `proof/acceptance.json` with current read inputs, imported risk implementation hashes, workspace tests (including the integrated write tests), root typechecking, browser execution, and offline verification. It preserves the original capture and reference-generation checks as historical evidence for unchanged inputs. Chain bytes, reference vectors and their integrity pins are unchanged. The receipt replaces the obsolete helper/contract open items with G-J1's outstanding live keeper and measured-minimum checks.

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
