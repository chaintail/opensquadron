# G-SIM: RPC simulation semantics on R1

This gate verifies the two simulation scopes from section 3.1 decision 13 against live Solana mainnet RPC endpoints (`https://api.mainnet-beta.solana.com` and `https://solana-rpc.publicnode.com`) using the R1 vault (`72FqnTFSA5UvLihFqcDaKaPvYbrfhraMq3ngi6zahf8J`, multisig `3Mxmq5L2bCnc5vfCSiBXVjZGUpsGHVnKvg7Twm5eGDXi`):

- **(a) Top-level inner simulation as the vault PDA:** a 0.001 SOL transfer from the R1 vault simulated with `sigVerify: false` and `replaceRecentBlockhash: true`, with the rig key as separate fee payer so fees do not obscure vault balance changes.
- **(b) Lookup-table program-id hoisting:** a Squads inner message whose invoked program (`11111111111111111111111111111111`) and destination account sit in a permanently frozen mainnet address lookup table (`8YdCE6tJAAjwr5jYUQVUKwTMWCKiptTE1u2MRVmt3o7D`). The raw unhoisted v0 message is rejected by RPC account-offset sanitization, while `@opensquadron/decode`'s hoisting envelope succeeds with the exact balance diff and keeps the destination account in the lookup table.
- **(c) Execute simulation before and after time lock:** R1's time lock is set to 45 seconds, an approved vault transfer proposal is created, and the real `vault_transaction_execute` transaction is simulated before expiry (`TimeLockNotReleased`, custom error `6021`, decoded as `locked`) and after expiry (`err: null` with the exact balance diff). The proposal is then cancelled and closed, and R1 is restored to `timeLock: 0` and `rentCollector: R1 vault` with zero net vault balance change.

## Commands

Run from the repository root on Node 24:

```sh
node --test tools/gates/sim-rpc/core.test.mjs
node tools/gates/sim-rpc/live.mjs preflight
node tools/gates/sim-rpc/live.mjs run
node tools/gates/sim-rpc/verify.mjs --live
```

- `core.test.mjs` runs offline against LiteSVM (`@opensquadron/testkit`) with no network traffic and no keys.
- `live.mjs preflight` is keyless and read-only: it verifies R1 state, the frozen lookup table, live rent rates, and runs cases (a) and (b) on both public endpoints.
- `live.mjs run` loads only `/home/claude/.secrets/opensquadron/project-wallet.json`, enforces the 0.01 SOL / 0 USDC net outflow cap and 20,000 lamport priority-fee ceiling, simulates every transaction before sending, confirms to `finalized` on both public endpoints, persists resumable state in `state.json` and `confirmed.jsonl`, restores R1, and writes `proof/gates/sim.json`.
- `live.mjs cleanup` safely finishes cancelling/closing any open G-SIM proposal and restoring R1 if an earlier run stopped midway.
- `verify.mjs` checks all pinned receipts, signature annotations, cap math, and simulation predicates offline (or against both public RPCs with `--live`).

## Keyed plan RPC check

No keyed provider RPC URL is configured in this environment. Once a plan RPC URL is available, run the read-only cases (a) and (b) against it without committing credentials:

```sh
PLAN_RPC_URL="https://..." node tools/gates/sim-rpc/keyed-check.mjs
```
