# G-N1: Durable-nonce detection on mainnet

This gate exercises durable-nonce detection (health check H6) on Solana mainnet
using a deterministic nonce account owned by the rig key and an approval
transaction sent with `AdvanceNonceAccount` on the R2 squadron.

## Commands

Run from the repository root on Node 24:

```bash
node --test tools/gates/n1/core.test.mjs
node tools/gates/n1/live.mjs preflight
node tools/gates/n1/live.mjs run
node tools/gates/n1/verify.mjs
node tools/gates/n1/verify.mjs --live
```

- `core.test.mjs` runs offline unit tests and a local LiteSVM end-to-end test.
- `live.mjs preflight` checks R2 settings, rents, and rig balances across both
  public endpoints without sending transactions.
- `live.mjs run` executes the resumable five-transaction mainnet sequence.
- `verify.mjs` verifies all pinned receipts, SHA-256 hashes, wire bytes, and
  accounting offline; `--live` re-verifies every signature, on-chain account
  state, and the per-proposal signature scan on both public RPC endpoints.

## Flow and safety bounds

1. Create a deterministic 80-byte durable nonce account (`createAccountWithSeed`
   + `nonceInitialize`) with authority set to the rig key.
2. Probe the member-nonce authority filter (`getProgramAccounts` on System
   Program with `dataSize: 80` and `memcmp` at offset 8) on both public
   endpoints while the nonce account is live.
3. Create a VaultTransaction (inner Memo) and Active Proposal on R2, retrying
   on index collision.
4. Approve the R2 proposal with `AdvanceNonceAccount` at instruction index 0
   and `recentBlockhash` set to the stored nonce value.
5. Run `@opensquadron/squads` `scanProposalSignatures`, `checkDurableNonce`,
   and `loadHealth` live against R2 on both public endpoints while the nonce
   account is open.
6. Cancel the approved R2 proposal (`proposalCancelV2`) so no unexecuted
   approved proposal lingers on R2, while keeping the cancelled proposal record
   discoverable for live H6 verification.
7. Close the nonce account (`nonceWithdraw` of the full balance) so 100% of its
   rent returns to the rig key, then re-verify the closed state and H6 scan.

Bounds enforced by `core.mjs` and `live.mjs`:

- Key: `/home/claude/.secrets/opensquadron/project-wallet.json` only; never
  printed, logged, copied, or written.
- Spending cap: 15,000,000 lamports (0.015 SOL) and 0 USDC net attributed
  outflow from the rig key.
- Priority fee: at most 1,500 lamports per transaction (cap 20,000 lamports).
- Simulation: `simulateTransaction` with `sigVerify: true` immediately precedes
  every send; each step confirms to `finalized` on both public endpoints.
- Endpoints: keyless public RPCs only (`https://api.mainnet-beta.solana.com`
  and `https://solana-rpc.publicnode.com`) with exponential backoff on HTTP 429.
