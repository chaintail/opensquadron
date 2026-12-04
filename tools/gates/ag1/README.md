# G-AG1: Initiate-only permission and index-collision proof on R2

This gate proves on Solana mainnet using the R2 rig squadron (`GMfYSHQnoznibMDudHHGCu15adbJUYKor2ehjqhfZmcc`) that:

1. The Initiate-only `test-agent` key (`33p7BX4Z4egCjQX3PLK6mgxbjP6wtPVkpTuNoK3ybvHS`, permission mask `1`) can create a `VaultTransaction` and `Proposal`.
2. Its `proposalApprove`, `proposalReject`, `proposalCancelV2`, and `vaultTransactionExecute` attempts are simulated first (each failing with Squads `Unauthorized`, error code `6004`), then submitted with `skipPreflight: true` so all four failures land finalized on chain while the proposal remains `Active`.
3. Two `vaultTransactionCreate` + `proposalCreate` transactions targeting the same `transaction_index` both pass pre-send simulation and are fired concurrently across both public endpoints; one succeeds, the loser fails on chain with Anchor `ConstraintSeeds` (`2006`) on the `transaction` PDA, and the loser succeeds on retry after re-reading `transaction_index`, re-deriving `transaction`, `proposal`, and `ephemeral_signer` PDAs, and recompiling the inner message.
4. Cleanup rejects and closes the three test proposals to R2's rent collector (R2 vault 0) and sweeps all reclaimed rent out of R2 vault 0, restoring the `test-agent` float and returning the remainder to the rig key.

## Commands

Run from the repository root on Node 24:

```sh
node tools/gates/ag1/job.mjs offline-tests node --test tools/gates/ag1/core.test.mjs
node tools/gates/ag1/job.mjs preflight node tools/gates/ag1/preflight.mjs
node tools/gates/ag1/job.mjs live-preflight node tools/gates/ag1/live.mjs preflight
node tools/gates/ag1/job.mjs live-run node tools/gates/ag1/live.mjs run
node tools/gates/ag1/job.mjs acceptance node tools/gates/ag1/verify.mjs --live
```

## Safety and accounting

- Loads only `/home/claude/.secrets/opensquadron/project-wallet.json` (rig key) and `/home/claude/.secrets/opensquadron/test-agent.json` (R2 Initiate-only agent key) by file path; never prints, logs, copies, or commits key material.
- Enforces the net rig spending cap (`20,000,000` lamports / `0.02` SOL and `0` USDC) before every send using transaction-attributed rig debits.
- Enforces the priority fee cap (`20,000` lamports per transaction).
- Reads decision-bearing accounts and finalized transactions from both public keyless endpoints (`https://api.mainnet-beta.solana.com` and `https://solana-rpc.publicnode.com`) and stops on any byte mismatch.
- Atomically persists `tools/gates/ag1/state.json` before every send and after every finalized confirmation, and appends confirmed steps to `tools/gates/ag1/confirmed.jsonl`.
- Writes durable proof to `proof/gates/ag1.json`, verifiable offline (`node tools/gates/ag1/verify.mjs`) and live (`node tools/gates/ag1/verify.mjs --live` and `npm run verify`).
