# G-X1b: Phoenix trading from the R1 vault

Runs the Phoenix collateral and order instructions with the R1 vault as trader, each inside one Squads vault
transaction, on mainnet:

1. `fund` (rig key, top level): create the vault's Phoenix-token account and send 5 USDC to the vault.
2. `deposit`: EmberDeposit 5 USDC, DepositFunds 5,000,000.
3. `open`: PlaceMarketOrder SOL ask, 1 base lot (0.01 SOL), immediate-or-cancel.
4. `close`: PlaceMarketOrder SOL bid, 1 base lot, reduce-only.
5. `withdraw`: SPL approve to the Ember state, WithdrawFunds of the exact collateral, EmberWithdraw.
6. `sweep`: all vault USDC to the rig key, the empty Phoenix-token account closed to the rig key.

```
node tools/gates/x1b/x1b.mjs preflight   # chain reads and rehearsals simulated with the vault as signer; nothing sent
node tools/gates/x1b/x1b.mjs run
node tools/gates/x1b/publish.mjs         # proof/gates/x1b.json
```

- Positions and collateral are read from the trader account on chain, on both endpoints, never from Phoenix's API.
- Before each vault transaction is created, its instructions are simulated top level with the vault marked as a
  signer and signature checks off; the order must fill one lot, the close must leave no position, and the
  withdraw must leave zero collateral and zero Phoenix tokens. The execute itself is simulated with signature
  checks on immediately before it is sent.
- Limit prices sit 3% through the best live resting price on the chain order book, taking the worse of the two
  endpoints.
- After each execute the vault transaction and proposal accounts are closed; their rent goes to the vault (R1's
  rent collector) and the next vault transaction returns it to the rig key with one System transfer, which keeps
  the run under the cap. The last one, from the sweep, stays in the vault.
