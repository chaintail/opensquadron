# CoinMarketCap read adapter

`createCoinMarketCap({ gate, apiKey, fetch?, now?, sleep?, maxAgeMs?, cacheTtlMs?, rateLimitPerMinute?, minIntervalMs?, timeoutMs?, dexSlugs?, pairs?, onCall?, onReading? })` returns the frozen `MarketData` interface. Import it from `@opensquadron/market`. Server consumers supply the key from their environment and read `proof/gates/m1.json` as JSON into `gate`; browser consumers use server market routes. The adapter has no environment reads, filesystem imports or calls on import.

Gate G-M1 measured live endpoint coverage and wrote `proof/gates/m1.json` (50 requests per minute, 15,000 monthly credits, no reported plan expiry). The protocol fixtures in `fixtures/` preserve the real response field shapes from G-M1 with trimmed values and exact decimal edge cases for offline replay.

The gate input shape used here is:

```json
{
  "gate": "G-M1",
  "plan": { "rateLimitMinute": 50 },
  "endpoints": [
    { "path": "/v3/cryptocurrency/quotes/latest", "status": 200 },
    { "path": "/v4/dex/spot-pairs/latest", "status": 200 }
  ]
}
```

`expiresAt` is optional and must reflect the gate's measured plan expiry when known. Only an exact supported path with numeric status 200 enables a call. Null or absent results enable nothing. Unknown paths never receive credentials. After expiry, only previously retained responses can be served, marked stale. Recreate the adapter when replacing the gate file.

Supported endpoints enabled by G-M1:

| Method | Candidate path | Behavior |
| --- | --- | --- |
| `prices`, `tokenInfo` | `/v3/cryptocurrency/quotes/latest`, `/v2/cryptocurrency/quotes/latest`, `/v1/cryptocurrency/quotes/latest` | Select the newest version the gate served; supports both the v3 array wire shape (`data[]` and `quote[]`) and v1/v2 map wire shape; ID requests with USD conversion in batches of at most 100 mapped assets. No downgrade or retry after runtime failure. Token information returns only cap and volume, with no inferred safety flags. |
| Mint resolution | `/v2/cryptocurrency/info`, `/v1/cryptocurrency/map` | Address metadata first, then paginated map if enabled. Info matches top-level Solana primary platform (coin ID 5426) or alternate-chain entries in `contract_address[]` whose `platform.coin.id` is `5426` (resolving multi-chain assets such as USDC on Solana). Map matches primary-platform Solana rows by network ID `16`. Never choose by symbol. Unknown mints are omitted; ambiguous matches fail. Native SOL and wrapped SOL use ID 5426. |
| `global` | `/v1/global-metrics/quotes/latest` | Market cap and BTC dominance. The optional method is absent when the endpoint is disabled. |
| `global` sentiment | `/v3/fear-and-greed/latest` | Add the integer index only when enabled and available. Failure without retained sentiment omits the field. |
| `pools` discovery | `/v4/dex/spot-pairs/latest` | Request Solana pools with `dex_slug` (default `raydium,orca,meteora`), matching the mint as base and quote separately; accepts case-insensitive `network_slug` (`Solana`). Deduplicates by pool address. |
| `pools` quotes | `/v4/dex/pairs/quotes/latest` | Quote explicitly supplied `pairs` not already covered by discovery (or when discovery is disabled) on Solana in batches of at most 100; selects USD by conversion ID `2781`; filters to pools containing the requested mint. Liquidity is provider-reported total USD reserve, not executable depth. |

When quotes are disabled, `prices` returns an empty record and `tokenInfo` returns no cap/volume. When DEX endpoints are disabled, `pools` returns an empty array. `history` explicitly rejects: pair OHLCV and token-liquidity query endpoints are excluded from the candidate set (`CMC_EXCLUDED_ENDPOINTS`) because G-M1 measured HTTP 500 and HTTP 400 errors on them.

Each enabled call is GET to the fixed authenticated host `https://pro-api.coinmarketcap.com`, with a default 10-second timeout and redirects rejected. The key is carried only in `X-CMC_PRO_API_KEY`. Errors expose only the static endpoint path. No response body or transport error is logged, and no retries, plan changes or public-host fallback consume further quota.

Every outbound request goes through the adapter's endpoint cache and rate limiter:

- **Cache:** identical requests inside `cacheTtlMs` (default 15 seconds) return a cloned cached reading without issuing an outbound HTTP request, and concurrent identical requests share one in-flight call. After `cacheTtlMs`, a 403, other HTTP failure, transport failure, invalid payload or expired gate serves the retained value with `stale: true`, preserving the original observation and source times. Cold failures reject. A success restores freshness.
- **Rate limiter:** outbound requests are paced through a sliding 60-second window capped at `rateLimitPerMinute` (defaulting to the G-M1 gate's `plan.rateLimitMinute`, else 30) plus optional `minIntervalMs`.

Money is parsed as JSON lexemes and expanded to exact decimal strings without floating point arithmetic. Prices carry source, endpoint, observation time and quote time. Unknown, future or older-than-`maxAgeMs` quote times are stale (default 120 seconds; sentiment uses at least 1 hour). `onCall` receives the frozen `CallLogEntry`, including last successful observation time. `onReading` receives each endpoint's `Reading` with normalized data and stale state. Treat observer callbacks as nonthrowing application hooks.

Offline acceptance and root check:

```sh
npm -w @opensquadron/market test
npm run typecheck
```

A separate keyed driver reads the G-M1 file from `CMC_GATE_FILE` (default `proof/gates/m1.json`), `CMC_API_KEY`, and optional `CMC_LONG_TAIL_MINT` from the environment:

```sh
node packages/market/src/cmc/smoke.ts --live /tmp/MKT-02-cmc-live
```

It checks SOL, USDC and the long-tail mint, token information, pools and enabled global metrics, spacing live calls at least 1.5 seconds apart. It writes credential-free endpoint calls and readings to a receipt, hashes it and prints one summary line. Without `--live` and `CMC_API_KEY` it reports SKIP with zero calls.
