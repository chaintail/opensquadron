# Mainnet-fork simulation harness (G-00)

Runs the full Squads v4 path (`multisig_create_v2`, `vault_transaction_create`, `proposal_create`, `proposal_approve`, `vault_transaction_execute`, each its own transaction) against venue programs in LiteSVM 1.6.3. Program binaries and account state are cloned read-only from mainnet in one slot per venue, with the mainnet feature set. It never sends a transaction and uses no funded key.

| Gate | Entry | Result file | Gate file |
|---|---|---|---|
| G-P0 Percolator | `npm run perc`, `npm run perc:patch-adl` | `results/percolator*.json` | `proof/gates/p0.json` |
| G-J0 Jupiter Perps | `npm run jup` | `results/jupiter.json` | `proof/gates/j0.json` |
| G-P0b Percolator bilateral | `src/p0b/p0b.mjs` | `results/p0b.json` | none yet |
| G-X0 Phoenix | `src/x0/phoenix.ts` | `results/x0.json` | none yet |

## Run

```
cd tools/gates/sim
npm ci
npm run dump        # fills cache/ from public RPC (large, kept out of git)
npm run features
npm run perc && npm run jup
node write-gates.mjs   # derive proof/gates/p0.json and j0.json from results/
node check-gates.mjs   # acceptance: open ok and close 600; request ok, depth 4, 814 B
```

`perc-state.mjs` and `src/p0b/p0b.mjs` read the Percolator sources from `PERC_CLI_DIR` and the lean sources on this host; they are optional to the gate files.

## Reading the results

- Percolator: open passes; close is refused with 600 (`oracleAmm.paused`) while BTC and ETH `adlShort` sit below 1e9. A local ADL patch (not a mainnet state) lets all seven instructions pass.
- Jupiter: the increase request executes under a vault at CPI depth 4 with an 814 B execute transaction. A decrease request is refused with 6015 until the position is filled.
- What a simulation cannot show: that a keeper fills or closes a vault request (G-J1), or a real Percolator close (G-P1).
