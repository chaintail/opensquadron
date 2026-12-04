# G-X1a: Phoenix onboarding of the R1 vault

Asks Phoenix's builder onboarding API to register a trader account whose authority is the R1 vault, a Squads
program-derived address with no private key. The rig key is the fee payer and the only local signer; Phoenix adds
its onboarder signature, simulates and submits.

```
(cd tools/gates/x1a/sdk && npm ci --ignore-scripts)   # Rise SDK 0.12.1, pinned by its own lockfile
node tools/gates/x1a/x1a.mjs probe     # build-register-ixs + simulation, nothing sent
node tools/gates/x1a/x1a.mjs run       # adds the fee payer signature and posts send-register-ixs
node tools/gates/x1a/publish.mjs       # proof/gates/x1a.json
```

- The API's instructions are accepted only if they are exactly `RegisterTrader` (rig pays, vault read-only and not
  a signer, trader PDA `[trader, vault, 0, 0]`) and the onboarder's capability grant, which never lists the rig key.
- The transaction is simulated on both public endpoints before it is posted; the rent it debits is checked
  against the spending cap shared with G-X1b (0.04 SOL and 6 USDC of net rig outflow).
- Every HTTP exchange is kept under `receipts/http-*.json` with its status and body, so a refusal is on record word
  for word. `state.json` is rewritten after each step; a rerun settles a submitted signature before anything else
  and never registers twice.
- `lib.mjs` holds the shared mainnet plumbing used by both gates: two-endpoint reads, simulate-then-send with the
  cap ledger, and Squads vault transactions on R1 (create, proposal and approval in one transaction, execute,
  then the accounts closed to R1's rent collector, the vault).
