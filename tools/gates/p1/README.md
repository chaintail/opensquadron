# Gate G-P1: Percolator mainnet proof from the R1 Squads vault

Runs the live Percolator Round-4 open, close, exact-capital withdraw, `CloseAccount`, Squads account rent reclaim, and vault sweep from the R1 1-of-1 Squads vault (`72FqnTFSA5UvLihFqcDaKaPvYbrfhraMq3ngi6zahf8J`) using the rig key (`J7Cr5aBJ91sYx9HsBVP9omHdeWw5DmjaGixzrQj9fQcY`).

## Paths

1. Read live BTC/ETH market, AMM context, LP portfolio, Pyth feeds, and program deploy slots from both public keyless endpoints (`https://api.mainnet-beta.solana.com` and `https://solana-rpc.publicnode.com`).
2. If the OracleAmm matcher accepts a short close (`closeOfShortAllowed`), run `TradeWithMatcher` (op 23) with the `RefreshLeg` outer prelude.
3. Otherwise run bilateral `Trade` (op 11) between the R1 vault ephemeral portfolio (`E0`, short 0.0001 BTC, 3 USDC capital) and a rig-owned counterparty portfolio (long 0.0001 BTC, 0.95 USDC capital so peak outflow stays under the 4 USDC cap).
4. Scan every Percolator portfolio account (`dataSize: 976`) for off-curve owners before and after, cross-checking every discovered account's `owner@56` bytes on the secondary endpoint.

## Commands

```sh
# Offline unit tests + full LiteSVM rehearsal of the exact bilateral sequence
node --test tools/gates/p1/p1.test.mjs

# Read-only dual-endpoint preflight (no key loaded, no transactions sent)
node tools/gates/p1/run.mjs --dry-run

# Resumable mainnet run (loads /home/claude/.secrets/opensquadron/project-wallet.json by path)
node tools/gates/p1/run.mjs --live

# Regenerate proof/gates/p1.json from recorded state
node tools/gates/p1/run.mjs --write-proof
```

## Guardrails

- Hard spending caps enforced before every send: `0.04 SOL` (`40,000,000` lamports) and `4.00 USDC` (`4,000,000` raw) running net outflow from the rig key.
- Priority fee capped at `20,000` lamports per transaction.
- Every transaction is simulated immediately before sending (`simulateTransaction`) and confirmed to `finalized` before the next dependent step.
- Resumable state is written atomically to `tools/gates/p1/state.json` (public addresses and signatures only; no secret key bytes).
