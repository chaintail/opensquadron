# Market routes over CoinMarketCap

Read-path routes under `/v1/market`, beside the CoinGecko routes in `../market`. They carry no session and sit outside the signing path. Core discovers this folder at startup.

| Route | Answer |
| --- | --- |
| `GET /v1/market/composite?mints=SOL,<mint>,...` | `Record<mint, CompositeReading>`: the reference `Reading<Exact>` plus `disagreement` (basis points, mark, limit, sources compared) and every provider reading behind it |
| `GET /v1/market/global` | `GlobalMetrics`: total market cap, BTC dominance and the fear and greed index when served |
| `GET /v1/market/calls` | `CallLogEntry[]`: the last call per provider endpoint with its time, status, latency and last live time |

The composite is `createCompositeMarket` from `@opensquadron/market` over CoinMarketCap, CoinGecko and the keyless readers. Reference order is CoinMarketCap, CoinGecko, keyless. At most 50 distinct mints per request.

## Calls

Every CoinMarketCap call and every CoinGecko call made through this router is recorded. Each row is one endpoint (origin and path only; a query can carry mints or credentials). `at` and `latencyMs` describe the last call, `status` is its HTTP status (0 when no response arrived), `lastLiveAt` is when that endpoint last answered with a 2xx. The log lives in process memory and follows traffic: an endpoint appears once something has called it.

## Configuration

Read from the server environment when the router is built:

| Variable | Meaning |
| --- | --- |
| `CMC_API_KEY` | Enables CoinMarketCap. Never logged or returned. |
| `CMC_GATE_FILE` | The G-M1 result. Default `proof/gates/m1.json`. Only endpoints it records with status 200 are called; a missing file enables none. |
| `COINGECKO_API_KEY`, `COINGECKO_PLAN` | Read through the single CoinGecko configuration in `../market` (`pro` or `demo`; detected once via `/key` on the paid host when unset). |
| `RPC_URL`, `RPC_TIMEOUT_MS` | Core settings; the keyless oracle fallback reads Pyth accounts through them. |

## Errors

Contracts `ApiError`: 400 `INVALID_REQUEST`, 502 `PROVIDER_UNAVAILABLE` (no provider answered), 503 `PROVIDER_NOT_CONFIGURED` (`/global` without an enabled CoinMarketCap global endpoint). Provider messages are never forwarded.

## Verification

```sh
npm -w @opensquadron/server test        # includes market-cmc.test.ts, protocol fixtures, no network
npm run typecheck
```

The tests replay CoinMarketCap and CoinGecko wire shapes through the real adapters. They establish routing, gap marking, call listing and error handling. They do not establish which endpoints a key's plan serves; the G-M1 result does.

Live check, a few calls, key and gate from the environment only:

```sh
CMC_API_KEY=... node apps/server/src/routes/market-cmc/live-check.ts
```

Without a key it reports SKIP and makes no call.
