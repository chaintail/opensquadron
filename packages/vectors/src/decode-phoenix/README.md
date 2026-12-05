# Phoenix decode golden vectors (`decode-phoenix`)

Offline golden vectors for Phoenix Eternal and Ember instructions and the Ember withdrawal token approval rule.

## Provenance

- Byte oracle: `fixtures/sdk-oracle-0.12.1.json`, generated once from `@ellipsis-labs/rise@0.12.1` (`@solana/kit@8.6.0`), matching the version pinned by gate `G-X1a` (`tools/gates/x1a/sdk/package.json`).
- Mainnet cross-check: `ember_deposit_five_usdc`, `deposit_funds_five_usdc`, `sol_short_open_x1b`, `sol_short_close_x1b`, `approve_ember_state_x1b`, `withdraw_funds_x1b`, `ember_withdraw_x1b`, and `register_trader_x1a` match the executed mainnet transactions recorded in `proof/gates/x1a.json` and `proof/gates/x1b.json` byte for byte.
- Every expected `DecodedAction` and `RiskFlag` is authored directly from the SDK builder's parameters, never from `@opensquadron/venue-phoenix`.

## Files under `packages/vectors/out/decode-phoenix/`

- `ix.json` (`vectors-decode-v1`): 40 single-instruction cases covering Phoenix-token ATA creation, `EmberDeposit`, `DepositFunds` (single- and multi-arena), `PlaceMarketOrder` (open and reduce-only close across SOL, BTC and ETH, `> 2^53` precision, unbounded fail-closed, multi-arena), SPL `Approve` (pinned Ember state vs non-Ember delegate vs wrong token account), `WithdrawFunds`, `EmberWithdraw` (`Some` and `None`), and `RegisterTrader`.
- `withdraw-approval.json` (`vectors-decode-sequence-v1`): 6 multi-instruction sequences pinning the withdrawal approval rule (pinned Ember state collapses into `perp.collateral withdraw` with no flags; any other delegate, wrong token account, excess approval, or standalone approval raises `TOKEN_DELEGATE_OR_CLOSE`) plus the full deposit sequence.
- `ven07.json` (`vectors-decode-v1`): 8 compiled Squads vault messages (`storedMessages`) and 10 single compiled instructions (`cases`) from the mainnet R1 Phoenix proof (`proof/ven07.json`, proposals 24–27) plus compiled withdrawal/approval variants, verifying Squads-promoted vault and canonical-mint privileges.
- `manifest.json`: SHA-256 hashes, byte counts, case counts, and SDK provenance.

## Commands

```bash
node packages/vectors/src/decode-phoenix/generate.ts --check
npm -w @opensquadron/vectors test
```
