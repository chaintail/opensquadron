# Agent tools

The deterministic steps of an agent run (PLAN section 3.7, steps 1 to 4 and the draft of step 6).

| Tool | Export | What it does |
| --- | --- | --- |
| Treasury snapshot | `readTreasury` | Squadron, vault holdings and venue positions from chain, through a `TreasurySource`. |
| Prices and pools | `readCoinGecko` | Prices of every held asset and pool depth of every asset the agent may sell, from the CoinGecko adapter only. |
| Evaluate | `assessTreasury` | Values the vaults at fresh CoinGecko prices and runs `@opensquadron/policy` `evaluate`. |
| Size a rebalance | `sizeConcentrationSale`, `sizeRunwaySales` | The smallest sale that restores `singleAsset` or `runway` against the pool's constant-product depth, rounded up to cents, then capped by `maxPoolImpactBps`. When the cap binds the sale splits into equal tranches and the proposal sells the first. |
| Size a hedge | `sizeHedges` | Brings `hedgeBand` back into its band: a short of the missing notional sized by `@opensquadron/risk` `planHedge`, or a close of the part of the largest short over the band. |
| All of the above | `runTools`, `sizeOptions` | Options in rule order, each with an `InnerPlan` from the swap route or the venue and its effect figures. |
| Draft (server) | `draftProposal`, `signDraftStep` | Builds the proposal with the Squads write builders (creator and rent payer: the agent key, memo `agent:<runId>`) and gives every transaction the agent's own `SignIntent`. Signing goes through `signProposalOnly`. |

## No CoinGecko reading, no option

With no CoinGecko adapter, a failed request, another provider's figures or a stale price for any holding,
the result is `status: "advised"` with no option and the reason. Hedges also need the CoinGecko valuation.

## The intent of an agent proposal

`draftProposal` compiles the vault message from the chosen plan itself (`compileVaultMessage`, the key order
the Squads SDK uses, tested byte for byte against it) and hashes it. The intent names `vault.create` (or
`buffer.write` for buffer steps), the squadron, the plan's vault, the index the options were sized for and that
hash. When the plan names lookup tables the builders may carry the message with or without them; both
encodings are the agent's own, and the one the bytes carry is the one that passes the guard. A create from a
buffer is signed only with the buffer account read from two endpoints after the writes land
(`readTransactionBuffer`).

## Checks

- `node --test src/tools` in `packages/agent`: table tests on the breach fixture and the draft tests.
- `COINGECKO_API_KEY=<key> COINGECKO_PLAN=<plan> node packages/agent/src/tools/live-check.ts`: sizes the fixture
  treasury on live CoinGecko prices and pools. It needs a key and has not run yet.
