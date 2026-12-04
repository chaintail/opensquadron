# CoinGecko read adapter

`createCoinGecko({ plan, apiKey, fetch?, now?, sleep?, maxAgeMs?, cacheTtlMs?, rateLimitPerMinute?, minIntervalMs?, timeoutMs? })` returns a `CoinGeckoAdapter` extending the frozen `MarketData` interface. Consumers import `createCoinGecko`, `detectCoinGeckoPlan` and `parseCoinGeckoPlan` from `@opensquadron/market`. Pass credentials from the server environment; browser consumers use the market routes. The adapter never reads environment variables. `plan` selects both the host and authentication header together:

| Plan | Host | Header | Default rate limit |
| --- | --- | --- | --- |
| demo | `https://api.coingecko.com/api/v3` | `x-cg-demo-api-key` | 30 req/min |
| pro | `https://pro-api.coingecko.com/api/v3` | `x-cg-pro-api-key` | 500 req/min |

When `COINGECKO_PLAN` is unset in the server environment, callers use `detectCoinGeckoPlan({ apiKey, fetch? })` once at startup: a single `GET /key` to `https://pro-api.coingecko.com/api/v3/key` with `x-cg-pro-api-key` selects `pro` on HTTP 200 and falls back to `demo` on HTTP 400/401/403 (keeping free-tier keys working while never assuming `demo` for a paid key).

The attribution text and target come from `docs/listings/coingecko-attribution.md` section 3 (G-CG1). A test checks both against that file. Surfaces displaying prices or pools must also follow its logo guidance.

| Method | Endpoint | Behavior |
| --- | --- | --- |
| `prices` | `/simple/price`, `/simple/token_price/solana` | Native `SOL` and wrapped SOL use the Solana coin ID. Other mints retain their case and use batches of at most 515. Duplicates are removed. Absent or null quotes are omitted. |
| `history` | `/coins/solana/market_chart`, `/coins/solana/contract/{mint}/market_chart` | `1D`, `30D`, `1Y` request 1, 30, 365 days with provider-selected granularity. Missing historical coverage is an error. |
| `pools` | `/onchain/networks/solana/tokens/{mint}/pools?page=1` | First page of top pools. Base/quote mints and DEX come from relationships. Liquidity is total pool reserve USD, not executable depth. |
| `tokenInfo` | `/coins/solana/contract/{mint}` | Market cap and volume where present. Missing optional values remain absent; no holder or safety conclusion is inferred. |
| `poolDetail` | `/onchain/networks/solana/pools/{pool}` | Full on-chain pool detail (`Reading<PoolDetail>`): reserve, volume windows, fee, locked liquidity, FDV, price-change windows and transaction counts. |
| `poolTrades` | `/onchain/networks/solana/pools/{pool}/trades` | Recent on-chain pool trades (`Reading<PoolTrade[]>`) with exact amounts, USD prices, trader address, transaction hash and anomaly flag. |
| `poolOhlcv` | `/onchain/networks/solana/pools/{pool}/ohlcv/{timeframe}` | On-chain OHLCV candles (`Reading<OhlcvCandle[]>`) for `day`, `hour` or `minute`, with optional `limit` and `aggregate`. |
| `onchainTokenInfo` | `/onchain/networks/solana/tokens/{mint}/info` | On-chain token metadata (`Reading<OnchainTokenInfo>`): holder count and top-holder distribution, `mintAuthority`, `freezeAuthority`, `isHoneypot`, score and developer holding percentage. |
| `onchainTokenPrices` | `/onchain/simple/networks/solana/token_price/{mints}` | On-chain USD token prices (`Record<Address, Reading<Exact>>`) batched at 100 mints per call; absent or null quotes are omitted. |

Numerical JSON lexemes are quoted before parsing, then expanded to exact decimal strings without floating point financial arithmetic. Full provider precision is requested. Timestamps alone become numbers. Price readings carry source, observation time, provider time where available and a credential-free endpoint. A price is stale when its provider time is unknown, ahead of the observation clock or more than `maxAgeMs` old (default 120 seconds).

Every outbound request goes through the adapter's endpoint cache and rate limiter:

- **Cache:** identical requests inside `cacheTtlMs` (default 15 seconds) return cloned cached responses without issuing an outbound HTTP call, and concurrent identical requests share one in-flight call. Errors are never cached.
- **Rate limiter:** outbound requests pass through a sliding 60-second window capped at `rateLimitPerMinute` (500 on `pro`, 30 on `demo`) plus optional `minIntervalMs`.

Requests are GET only, have a 10-second default timeout and reject redirects. Errors never contain response bodies or transport messages. HTTP failures, including plan permission errors and rate limits, are explicit and never retried.

Offline verification:

```sh
npm -w @opensquadron/market test
npm run typecheck
```

Documentation checked for endpoint shapes and authentication:
[token prices](https://docs.coingecko.com/reference/simple-token-price),
[free-plan token prices](https://docs.coingecko.com/demo/reference/simple-token-price),
[history](https://docs.coingecko.com/reference/contract-address-market-chart),
[pools](https://docs.coingecko.com/reference/top-pools-contract-address),
[coin information](https://docs.coingecko.com/reference/coins-contract-address).

When a key and permission to use its quota are available, run the live check from the repository root with `COINGECKO_API_KEY` (and optional `COINGECKO_PLAN` as `demo` or `pro`; when unset it detects once via `/key`):

```sh
node packages/market/src/coingecko/smoke.ts --live /tmp/MKT-01-coingecko-live
```

Without `--live` and `COINGECKO_API_KEY` it reports SKIP with zero calls.
