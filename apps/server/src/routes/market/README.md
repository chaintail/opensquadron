# Market routes

Read-path routes under `/v1/market`. They carry no session and sit outside the signing path. Core discovers this folder at startup; no core edit is involved.

| Route | Answer | Source |
| --- | --- | --- |
| `GET /v1/market/prices?mints=SOL,<mint>,...` | `Record<mint, Reading<Exact>>` keyed by the requested mint | CoinGecko when keyed, then Jupiter and the Pyth venue oracle for every price not returned fresh |
| `GET /v1/market/pools?mint=<mint>` | `PoolLiquidity[]` | CoinGecko |
| `GET /v1/market/history?mint=<mint or SOL>&range=1D\|30D\|1Y` | `PricePoint[]`, oldest first | CoinGecko |

Each price `Reading` keeps what its provider set: `source`, `observedAt` (the age is now minus this), `sourceAt` where the provider gives one, `stale`, and a credential-free `endpoint`. A mint nobody prices is left out of the map. At most 50 distinct mints per request.

## Behaviour

- A stale or missing CoinGecko price is replaced by a fresh keyless one; if no keyless price exists, the stale CoinGecko reading is returned with `stale: true`.
- Pools and history are reused for 30 seconds by the router; all CoinGecko outbound requests also pass through the `@opensquadron/market` adapter cache (15 s default) and rate limiter.
- Errors are the contracts `ApiError`: 400 `INVALID_REQUEST`, 502 `PROVIDER_UNAVAILABLE` (every provider that was tried failed), 503 `PROVIDER_NOT_CONFIGURED` (pools or history without a CoinGecko key). Provider messages are never forwarded.

## Configuration

Read from the server environment when the router is built:

| Variable | Meaning |
| --- | --- |
| `COINGECKO_API_KEY` | Enables CoinGecko. Never logged or returned. |
| `COINGECKO_PLAN` | `pro` or `demo` (read in one place: `apps/server/src/routes/market/coingecko.ts`, shared by `market`, `market-cmc` and `intel`). When unset and `COINGECKO_API_KEY` is present, detected once at startup with a single `GET /key` call to `pro-api.coingecko.com` instead of assuming `demo`. Any other value stops startup. |
| `RPC_URL`, `RPC_TIMEOUT_MS` | Core settings; the oracle fallback reads Pyth accounts through them. |

## Verification

```sh
npm -w @opensquadron/server test        # includes market.test.ts, on protocol fixtures, no network
npm run typecheck
```

The tests replay the CoinGecko and Jupiter wire shapes through the real `@opensquadron/market` adapters. They establish routing, fallback, validation and error handling. They do not establish that a given key's plan covers each endpoint.

Live check, one call per route, keys from the environment only:

```sh
COINGECKO_API_KEY=... [COINGECKO_PLAN=pro|demo] node apps/server/src/routes/market/live-check.ts
```

Without a key it checks the keyless price route and reports pools and history as SKIP.
