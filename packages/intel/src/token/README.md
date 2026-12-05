# Token security and holder-concentration checks

Import `checkToken`, `checkTokenSecurity`, `checkTokenHolders`, `decodeMintAccount`, `readOnchainMint`,
`createCmcTokenClient`, `inspectToken` or `inspectProposalTokens` from `@opensquadron/intel`.
Results use the frozen `Finding` contract. Pure checks make no network calls, consult no clock and read
no credentials; `inspectToken` reads chain accounts through the product's own RPC layer and calls only
provider endpoints proved in `proof/gates/m1.json` (G-M1) and `proof/gates/m2.json` (G-M2).

## Checks and verdicts

| Check | Pass | Review | Stop |
| --- | --- | --- | --- |
| `token.security` | Verified mint has no active freeze or mint authority, no risky Token-2022 extensions, no provider risk hits, and every proved provider answered fresh data | Active freeze or mint authority; Token-2022 transfer hook, transfer fee, permanent delegate, pausable, non-transferable, default frozen or mint close authority; transfer tax; provider authority disagreement (`TOKEN_SECURITY`); or any proved provider or chain read unavailable, stale or lacking data (`DATA_STALE`) | RPC endpoint mismatch (`ENDPOINT_MISMATCH`, unacknowledgeable); confirmed honeypot, rug-pull, fake-token or critical CMC security risk (`TOKEN_SECURITY`) |
| `token.holders` | Top-10, top-1 and developer shares at or below limits, holder count at or above minimum, and every proved provider answered fresh data | Concentration above limits or holder count below minimum (`TOKEN_SECURITY`); or any proved provider unavailable, stale or lacking holder distribution (`DATA_STALE`) | none |

## Proved endpoints

| Provider | Gate file | Endpoints used |
| --- | --- | --- |
| Solana RPC | Two independent endpoints | `readVerified([mint])` reading SPL Token and Token-2022 mint bytes, authorities and TLV extensions |
| CoinGecko | `proof/gates/m2.json` (`plan: "pro"`) | `/onchain/networks/solana/tokens/{mint}/info` via `onchainTokenInfo`; optional `/onchain/networks/solana/tokens/{mint}/pools` and `/onchain/networks/solana/pools/{pool}` via `pools` and `poolDetail` |
| CoinMarketCap | `proof/gates/m1.json` | `GET /v1/dex/security/detail`, `POST /v1/dex/holders/list`, `GET /v1/dex/holders/count` |

Endpoints that failed their tier gates (such as `/v1/dex/token-liquidity/query` and
`/v4/dex/pairs/ohlcv/latest`) are excluded and never called. When a gate disables an endpoint, the client
reports `disabled` without issuing a request; when a proved provider is down, rate-limited, stale or has
no record for the token, the check emits `review` with the reason and never `pass`.

## Exact decimals and boundaries

All tax rates, holder shares and thresholds use exact decimal strings via BigInt arithmetic; no money,
tax or percentage passes through a JavaScript number. The exported modules carry no Node built-ins and
no credential environment names, so `@opensquadron/intel` remains browser-safe.

## Verification

Offline tests run on recorded fixtures under `packages/intel/src/token/fixtures/` with no network or keys:

```sh
npm -w @opensquadron/intel test
npm run typecheck
```

A separate live check script exercises real public Solana RPC endpoints (two independent hosts) with the
gated CoinMarketCap and CoinGecko providers when invoked explicitly with `--live` and keys loaded in the
command environment:

```sh
node packages/intel/src/token/live-check.ts --live /tmp/INT-03-live
```

Without `--live` and credentials it reports `SKIP` and makes zero requests.
