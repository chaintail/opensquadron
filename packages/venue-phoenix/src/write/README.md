# Phoenix write path

Kit-to-web3 instruction converter, web-only onboarding flow, collateral and market-order builders, chain-only position reads, and strict instruction decoding for Phoenix Eternal and Ember.

## Modules

- `kit.ts`: Bidirectional converter between `@solana/kit` instructions (`programAddress`, `accounts` with `AccountRole` `0..3`, `data`), `@solana/web3.js` `TransactionInstruction`, and contract `Ix`.
- `wire.ts`: Pinned mainnet addresses, deterministic PDA derivations (trader subaccount, global configuration, global vault, spline collections, Ember state and vault, multi-arena GTI/ATB addresses), and Kit instruction builders for `CreateAssociatedTokenAccountIdempotent`, `EmberDeposit`, `DepositFunds`, `PlaceMarketOrder`, `SplTokenApprove`, `WithdrawFunds`, `EmberWithdraw`, and `RegisterTrader`.
- `accounts.ts`: Browser-safe chain-only account decoders (`GlobalConfiguration`, `Trader`, `PerpAssetMap` including leverage tiers and maintenance risk factors, `OrderbookHeader`, arena headers, SPL token accounts) and exact BigInt margin, funding, and liquidation calculations. No Phoenix HTTP API call occurs after onboarding.
- `onboarding.ts`: Web-only onboarding flow outside `PreparedTx`. Calls `/v1/exchange/build-register-ixs`, verifies the returned `RegisterTrader` and `SetTraderCapabilitiesDelegated` instructions before compiling an unsigned v0 transaction for the human fee payer, builds the `/v1/exchange/send-register-ixs` POST request after the fee payer signs (stopping before sending unless `submitOnboarding` is invoked with a transport), and confirms onboarding directly from the chain `Trader` account.
- `decode.ts`: Single-instruction (`decode`, `decodePhoenixInstruction`) and sequence-level (`decodePhoenixInstructions`) decoders plus `explainError`. An SPL Token approval decodes as part of `perp.collateral withdraw` only when the delegate equals the pinned `PHOENIX_EMBER_STATE` on the owner's canonical Phoenix-token ATA (and, in sequence decoding, matches `WithdrawFunds` and `EmberWithdraw` with zero excess approval); any other delegate or token account raises `TOKEN_DELEGATE_OR_CLOSE`.
- `builders.ts`: Complete `PerpsVenue` adapter (`createPhoenixVenue`) plus standalone `buildDeposit`, `buildMarketOrder`, `buildOpen`, `buildClose`, `buildWithdraw`, `buildCollateral`, `buildExit`, `buildOuterPrelude`, `positions`, `quote`, `marketsFromChain`, `status`, and `settlement`.

## Verification

```bash
npm -w @opensquadron/venue-phoenix test
npm -w @opensquadron/vectors test
npm run typecheck
```
