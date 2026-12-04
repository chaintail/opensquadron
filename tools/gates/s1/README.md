# G-S1: Jupiter aggregator swap inside a Squads v4 vault transaction

This gate executes two real 2 USDC to SOL swaps through the Jupiter aggregator
inside Squads v4 vault transactions on the R1 squadron (`proof/rig.json`):

1. A direct single-hop route (`onlyDirectRoutes=true`).
2. A routed multi-hop path (`routePlan.length >= 2`).

Both routes use the keyless Jupiter endpoints recorded in `proof/gates/s0.json`,
strip compute-budget and tip instructions from the inner message, carry
Jupiter's address lookup tables (falling back to the Squads transaction buffer
path if an inner message exceeds a single create transaction), and execute as
versioned v0 transactions with a 256 KiB heap frame (`requestHeapFrame`).

## Commands

Run from the repository root on Node 24 after `npm ci`:

```sh
node tools/gates/s1/job.mjs offline-tests node --test tools/gates/s1/core.test.mjs
node tools/gates/s1/job.mjs live-preflight node tools/gates/s1/live.mjs preflight
node tools/gates/s1/job.mjs live-run node tools/gates/s1/live.mjs run
node tools/gates/s1/job.mjs acceptance node tools/gates/s1/verify.mjs --live
```

The offline test suite runs without network access or funded keys, covering cap
accounting, compute-budget and tip stripping, execution log invoke-depth and DEX
extraction, path selection (`inline`, `lookup_table`, `buffer`), and LiteSVM
execution of the buffer, heap-frame execute, cancel, and rent-reclaim paths.

`live.mjs preflight` reads R1, lookup tables, and live Jupiter quotes from the
two public keyless Solana RPC endpoints and `lite-api.jup.ag` without sending
any transaction. `live.mjs run` executes the mainnet flow, sweeps all funds
moved into the R1 vault plus swap proceeds back to the rig key, reclaims all
Squads transaction and proposal accounts, and writes `proof/gates/s1.json`.

## Safety and accounting

- **Rig signer**: loaded by file path only from `/home/claude/.secrets/opensquadron/project-wallet.json`; key bytes are never printed, logged, or persisted.
- **Spending cap**: 20,000,000 lamports (0.02 SOL) and 2,500,000 raw USDC atoms (2.5 USDC) net outflow from the rig key, checked before every send from transaction-attributed debits so concurrent rig activity cannot corrupt this gate's ledger.
- **Priority fee cap**: at most 20,000 lamports per transaction.
- **Dual-endpoint signing reads**: R1 multisig, VaultTransaction, Proposal, and lookup table accounts are fetched at `finalized` commitment from both `https://api.mainnet-beta.solana.com` and `https://solana-rpc.publicnode.com` and compared byte for byte. Disagreement stops immediately.
- **Simulate before send**: every transaction is simulated with `sigVerify: true` immediately before submission and sent only when simulation succeeds and simulated rig debit stays within its declared bound.
- **Resumable state**: `tools/gates/s1/state.json` is atomically replaced before each send and after each finalized confirmation; `tools/gates/s1/confirmed.jsonl` logs confirmed signatures. A local lock directory prevents concurrent invocations.
- **R1 vault isolation**: the gate tracks only its own vault deposits, swap outputs, and reclaimed rent via finalized transaction metadata and never sweeps pre-existing or concurrent vault lamports.
