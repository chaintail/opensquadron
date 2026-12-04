# G-LT1: Long-tail token shortlist

Read-only screening and verification tool for selecting a Solana long-tail token for the Cut 3 treasury liquidity-adjusted value and pool-impact workflow (`proof/gates/lt1.json`). Sends no transaction and moves no funds.

## Commands

```sh
# Offline unit and pipeline tests (no network, no keys)
node --test tools/gates/lt1/core.test.mjs tools/gates/lt1/probe.test.mjs

# Live run (keys loaded into the single command environment only)
set -a; . /home/claude/.secrets/opensquadron/coingecko.env; . /home/claude/.secrets/opensquadron/cmc.env; set +a
node tools/gates/lt1/probe.mjs
```

Without `COINGECKO_API_KEY`, `probe.mjs` prints `SKIP` and makes zero requests. Keys go only into request headers (`x-cg-pro-api-key` on `pro-api.coingecko.com`, `X-CMC_PRO_API_KEY` on `pro-api.coinmarketcap.com`), are never printed or placed in URLs, and the writer refuses to emit any payload containing a secret.

## Limits and checks

- **CoinGecko Pro** (`pro-api.coingecko.com`): at most 80 requests, at least 1.55 s apart.
- **CoinMarketCap** (`pro-api.coinmarketcap.com`): at most 20 credits, at least 1.55 s apart.
- **Jupiter keyless** (`lite-api.jup.ag/swap/v1/quote`): at most 80 requests, at least 1.05 s apart.
- **Public Solana RPC**: reads every mint account (`finalized`, `base64`) from both endpoints in `proof/rig.json` and compares them byte for byte (`ENDPOINT_MISMATCH` stops).
- **Hard qualification rules**:
  - Classic SPL Token (`TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA`) or Token-2022 (`TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb`) with no `TransferFeeConfig`, `TransferHook`, `PermanentDelegate`, `NonTransferable`, `PausableConfig`, `PermissionedBurn`, or frozen `DefaultAccountState`.
  - No active `freezeAuthority` (`null`).
  - CoinGecko onchain pool coverage on `solana` with positive reserve and 24 h volume.
  - Jupiter 25 USDC buy quote with `priceImpactPct` in `[0.015, 0.030]` (`1.5%` to `3.0%`), plus a working reverse sell quote back to USDC (`>= 75%` round-trip recovery).
- **No padding**: if fewer than three candidates qualify, `proof/gates/lt1.json` records only the qualifying candidates and states why.

## Result (`proof/gates/lt1.json`)

- `status: "PASS"` (`qualifiedCount: 2` of 3 target within the 80-request Jupiter budget; list not padded).
- **Rank 1 (recommended)**: `OTK` (Octokn, `octo82drBEdm8CSDaEKBymVn86TBtgmPnDdmE64PTqJ`) — classic SPL Token, both `mintAuthority` and `freezeAuthority` revoked, primary Orca `OTK / SOL` pool (`Df7vWhJQXNvtQACxiDBFYba8ogaAi7oqTGvsW7jYphHD`, reserve `$5,272.97`, 24 h volume `$7,866.87`), CoinGecko (`octo-gaming`) and CoinMarketCap (`id: 24381`) served, Jupiter 25 USDC buy impact `1.8729%` (`99.29%` round-trip recovery).
- **Rank 2**: `ABR` (Allbridge, `a11bdAAuV8iB2fu7X6AxAvDTo1QZ8FXB3kk5eecdasp`) — classic SPL Token, `freezeAuthority` revoked (`mintAuthority` retained by the bridge), direct Orca `ABR / USDC` pool (`rxwsjytcEBvXpXrXBL1rpsjhoh78imBn8WbxjKmLRge`, reserve `$4,991.13`, 24 h volume `$307.37`), CoinGecko (`allbridge`) and CoinMarketCap (`id: 12212`) served, Jupiter 25 USDC buy impact `2.2947%` (`97.42%` round-trip recovery).
