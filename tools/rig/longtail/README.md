# Long-tail position for the rehearsal vault (F-06d)

Purchases the first-ranked long-tail token selected by gate `G-LT1` (`proof/gates/lt1.json`) with `10 USDC` from the rig key via one plain keyless Jupiter swap (`lite-api.jup.ag`, `1%` slippage, at most `30` requests), then transfers the full received balance to the rehearsal squadron vault (`H8vtGf29iP8LyHcqThvDnyhkLFx1H4T5uNGVNpsQQThE`), creating its associated token account if absent and closing the temporary rig token account to reclaim rent.

## Commands

Run from the repository root on Node 24 after `npm ci`:

```sh
# Offline unit and LiteSVM tests (no network, no live keys)
python3 tools/rig/longtail/run.py tests node --test tools/rig/longtail/longtail.test.mjs

# Read-only preflight inspection (dual-RPC mint check, balances, Jupiter quote)
python3 tools/rig/longtail/run.py inspect node tools/rig/longtail/main.mjs --inspect

# Live mainnet purchase and transfer (spends real rig funds within cap)
python3 tools/rig/longtail/run.py execute node tools/rig/longtail/main.mjs --execute

# Dual-RPC readback verification of proof/rig-longtail.json
python3 tools/rig/longtail/run.py verify node tools/rig/longtail/main.mjs --verify
```

## Safety controls

- **Pre-buy checks on both keyless public RPCs**: re-reads the selected mint at `finalized` commitment from `https://api.mainnet-beta.solana.com` and `https://solana-rpc.publicnode.com`, compares account bytes for exact equality, and stops without buying if `mintAuthority` or `freezeAuthority` is set or if the Jupiter `10 USDC` quote shows price impact above `3%`.
- **Skip support**: if `proof/gates/lt1.json` did not pass or names no qualifying token, writes a `SKIPPED` record to `proof/rig-longtail.json` with the reason and sends zero transactions.
- **Swap construction**: reuses `@opensquadron/swap` (`createJupiterClient`, `prepareSwapInstructions`, `decodeSwapDetails`, `minimumOutRaw`, routed-then-direct fallback) without imposing the Squads vault-CPI DEX allow-list on a direct wallet swap.
- **Caps and simulation**: net rig outflow is capped at `10,000,000` lamports (`0.01 SOL`) and `10,000,000` raw USDC (`10 USDC`), with priority fee capped at `20,000` lamports per transaction. Every transaction is simulated with `sigVerify: true` immediately before submission and confirmed to `finalized` on both endpoints.
- **Resumability**: `state.json` is atomically written and synced before submission and after finalization; `journal.ndjson` records finalized receipts. Reruns reconcile any pending signature first and never double-buy or send a duplicate transfer.
