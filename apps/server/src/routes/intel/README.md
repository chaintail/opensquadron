# Intelligence route

`GET /v1/squadrons/:multisig/proposals/:index/intel` answers `Finding[]` for one proposal. It is a read-path projection: it never decides what a signature authorises, and the signing screen still decodes and simulates on the device from two endpoints.

| Query | Meaning |
| --- | --- |
| `scope` | `innerAsVault` (default) or `execute`. Picks which simulation field the simulation check reads. |
| `toleranceBps` | Squadron price tolerance in whole basis points, 0 to 10000. Default 50. |

## What runs

1. The squadron snapshot and the proposal are read through the Squads loader on two endpoints (`RPC_URL` and `READ_RPC_SECONDARY`, else a public endpoint other than the first).
2. A vault proposal's stored message is decoded through its lookup tables with the core and venue decoders; a config proposal through the config decoder. A batch proposal is not decoded and answers 422 rather than a pass.
3. `checkProposal` from `@opensquadron/intel` runs the nine transaction checks over the proposal, the 50 newest proposals as history, and the proposal's share of vault NAV. A history proposal that cannot be decoded makes the history window stale, so recipient and duplicate checks answer Review instead of Pass.
4. When the proposal has a swap or a perp order, `checkMarket` runs the price, pool depth and provider spread checks against the composite reader (CoinMarketCap, CoinGecko, keyless). A provider failure leaves a reading absent and the check answers Review.
5. When the proposal touches any SPL or Token-2022 mint, `inspectProposalTokens` reads the mint on both RPC endpoints (`readVerified`) and queries proved CoinGecko (`COINGECKO_GATE_FILE`, default `proof/gates/m2.json`) and CoinMarketCap (`CMC_GATE_FILE`, default `proof/gates/m1.json`) token security and holder endpoints. Active freeze/mint authorities, Token-2022 transfer fees or hooks, and unavailable or stale providers answer Review with the reason in the finding inputs, never Pass.

The answer is validated against the frozen `FindingSchema` before it is sent. Endpoints in findings are origins only; a path or query that carries a key never leaves the server.

## Treasury share

The proposal's transfers, priced at the same readings the vault NAV uses, divided by that NAV, in percent, rounded up to four places with `@opensquadron/risk`. No payments gives 0. A payment whose asset has no valuation, or a NAV that cannot be computed, leaves the share absent and the check answers Review.

## Limits

- The server does not simulate. Without a simulation on the proposal view the simulation check answers Review ("Not simulated") for `innerAsVault` and Stop for `execute`. The signing screen runs its own simulation.
- Unchecked token transfers need the source token account's mint, which this route does not supply; they decode as unknown and the unknown-program check stops. Checked transfers decode fully.
- A perp market maps to a reference through the keyless asset table (SOL, BTC, ETH). Another market has no reference and its limit check answers Review.

## Errors

Contracts `ApiError`: 400 `INVALID_MULTISIG`, `INVALID_INDEX`, `INVALID_SCOPE`, `INVALID_TOLERANCE`; 404 `MULTISIG_NOT_FOUND`, `PROPOSAL_NOT_FOUND`; 422 `UNSUPPORTED_PROPOSAL`; 503 `INTEL_UNAVAILABLE`. Upstream error text is never forwarded.

## Configuration

`RPC_URL`, `RPC_TIMEOUT_MS`, `READ_RPC_SECONDARY`, `READ_VAULT_INDEXES` as in the read routes; `CMC_API_KEY`, `CMC_GATE_FILE`, `COINGECKO_API_KEY`, `COINGECKO_PLAN`, `COINGECKO_GATE_FILE` as in the market routes.

## Verification

```sh
node --test apps/server/src/routes/intel/intel.test.ts   # fixtures and protocol vectors, no network
npm run typecheck
CMC_API_KEY=... INTEL_MULTISIG=... INTEL_INDEX=... node apps/server/src/routes/intel/live-check.ts
```

The tests cover a fixture transfer proposal, an unknown program, the endpoint mismatch Stop, a swap 1.9% under the reference with tolerance 0.5% (Stop) and 0.1% (Pass), a perp order, unavailable market data, credential redaction and the decoding of stored messages from the Squads vectors. The live check needs a CoinMarketCap key and a rehearsal squadron proposal and has not been run.

The route builds its own call log. Calls made for intelligence do not appear in `/v1/market/calls` until the market routes share one composite with this folder.
