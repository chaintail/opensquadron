# CoinGecko read adapter

`createCoinGecko({ plan, apiKey, fetch?, now?, maxAgeMs?, timeoutMs? })` returns the frozen `MarketData` interface. Consumers import it from `@opensquadron/market`. Pass credentials from the server environment; browser consumers use the market routes. The adapter never reads environment variables. `plan` selects both the host and authentication header together:

| Plan | Host | Header |
| --- | --- | --- |
| demo | `https://api.coingecko.com/api/v3` | `x-cg-demo-api-key` |
| pro | `https://pro-api.coingecko.com/api/v3` | `x-cg-pro-api-key` |

The attribution text and target come from `docs/listings/coingecko-attribution.md` section 3 (G-CG1). A test checks both against that file. Surfaces displaying prices or pools must also follow its logo guidance.

| Method | Endpoint | Behavior |
| --- | --- | --- |
| `prices` | `/simple/price`, `/simple/token_price/solana` | Native `SOL` and wrapped SOL use the Solana coin ID. Other mints retain their case and use batches of at most 515. Duplicates are removed. Absent or null quotes are omitted. |
| `history` | `/coins/solana/market_chart`, `/coins/solana/contract/{mint}/market_chart` | `1D`, `30D`, `1Y` request 1, 30, 365 days with provider-selected granularity. Missing historical coverage is an error. |
| `pools` | `/onchain/networks/solana/tokens/{mint}/pools?page=1` | First page of top pools. Base/quote mints and DEX come from relationships. Liquidity is total pool reserve USD, not executable depth. |
| `tokenInfo` | `/coins/solana/contract/{mint}` | Market cap and volume where present. Missing optional values remain absent; no holder or safety conclusion is inferred. Tokens absent from CoinGecko's coin catalogue return the provider's error. |

Numerical JSON lexemes are quoted before parsing, then expanded to exact decimal strings without floating point financial arithmetic. Full provider precision is requested. Timestamps alone become numbers. Price readings carry source, observation time, provider time where available and a credential-free endpoint. A price is stale when its provider time is unknown, ahead of the observation clock or more than `maxAgeMs` old (default 120 seconds). Pool, history and token-info results follow their frozen contract shapes, which do not include all `Reading` metadata.

Requests are GET only, have a 10-second default timeout and reject redirects. Errors never contain response bodies or transport messages. HTTP failures, including plan permission errors and rate limits, are explicit and never retried. There is no automatic plan fallback, cache or metered call on import. The composite reader owns caching and call logging.

Offline verification:

```sh
npm -w @opensquadron/market test
npm run typecheck
```

The fixtures are hand-written protocol fixtures based on the official response shapes, with extra precision cases. They are not live captures and do not prove endpoint entitlement. Both plans replay the same wire shapes, verifying each host/header pair independently. Tests include the smoke driver with an injected transport and make no network calls.

Documentation checked for endpoint shapes and authentication:
[token prices](https://docs.coingecko.com/reference/simple-token-price),
[free-plan token prices](https://docs.coingecko.com/demo/reference/simple-token-price),
[history](https://docs.coingecko.com/reference/contract-address-market-chart),
[pools](https://docs.coingecko.com/reference/top-pools-contract-address),
[coin information](https://docs.coingecko.com/reference/coins-contract-address).

When a key and permission to use its quota are available, run the live check from the repository root with `COINGECKO_PLAN` (`demo` or `pro`) and `COINGECKO_API_KEY` already in the environment:

```sh
node packages/market/src/coingecko/smoke.ts --live /tmp/MKT-01-coingecko-live
```

This reads SOL and USDC prices, top SOL pools (validates one), USDC history and USDC information: five HTTP calls, no retries. It writes public results to `receipt.json` and prints a single line with PASS/FAIL, call count, duration, receipt path and SHA-256. Without an explicit `--live` and key it reports SKIP with zero calls. A fixture pass establishes parser behavior; G-M2 and a keyed smoke run establish live plan coverage separately.
