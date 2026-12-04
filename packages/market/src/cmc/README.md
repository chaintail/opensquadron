# CoinMarketCap read adapter

`createCoinMarketCap({ gate, apiKey, fetch?, now?, maxAgeMs?, timeoutMs?, pairs?, onCall?, onReading? })` returns the frozen `MarketData` interface. Import it from `@opensquadron/market`. Server consumers supply the key from their environment and read `proof/gates/m1.json` as JSON into `gate`; browser consumers use server market routes. The adapter has no environment reads, filesystem imports or calls on import.

G-M1 has not run in this checkout. No endpoint entitlement, cost or expiry is established. The protocol fixtures here are hand-written, saved wire responses for offline replay, with deliberately precise numbers; they are not captures from an event key. Event and reduced describe test entitlement sets only.

The gate input shape used here is:

```json
{
  "gate": "G-M1",
  "expiresAt": "2026-12-25T00:00:00Z",
  "endpoints": [
    { "path": "/v2/cryptocurrency/quotes/latest", "status": 200 },
    { "path": "/v4/dex/spot-pairs/latest", "status": 403 }
  ]
}
```

`expiresAt` is optional and must reflect the gate's measured plan expiry when known; the date above illustrates the format. Only an exact supported path with numeric status 200 enables a call. Null or absent results enable nothing. Unknown paths never receive credentials. After expiry, only previously retained responses can be served, marked stale. Recreate the adapter when replacing the gate file. The G-M1 owner must align its output with this shape; no result file was manufactured by this task.

The following are implemented candidate parsers, not a list of verified live endpoints:

| Method | Candidate path | Behavior |
| --- | --- | --- |
| `prices`, `tokenInfo` | `/v3/cryptocurrency/quotes/latest`, `/v2/cryptocurrency/quotes/latest`, `/v1/cryptocurrency/quotes/latest` | Select the newest version the gate served; ID requests with USD conversion; batches of at most 100 mapped assets. No downgrade or retry after runtime failure. Token information returns only cap and volume, with no inferred safety flags. |
| Mint resolution | `/v2/cryptocurrency/info`, `/v1/cryptocurrency/map` | Address metadata first, then paginated map if enabled. Require the exact mint on Solana (platform ID 5426); never choose by symbol. Map covers primary platform addresses; metadata can cover alternate-chain contracts. Unknown mints are omitted; ambiguous matches fail. Native SOL and wrapped SOL use ID 5426. |
| `global` | `/v1/global-metrics/quotes/latest` | Market cap and BTC dominance. The optional method is absent when the endpoint is disabled. |
| `global` sentiment | `/v3/fear-and-greed/latest` | Add the integer index only when enabled and available. Failure without retained sentiment omits the field. |
| `pools` discovery | `/v4/dex/spot-pairs/latest` | Request up to 100 pools per side, matching the mint as base and quote separately; deduplicate. This is bounded coverage, not an exhaustive pool inventory. |
| `pools` quotes | `/v4/dex/pairs/quotes/latest` | Quote discovered or explicitly supplied `pairs` on Solana in batches of at most 100; select USD by conversion ID 2781; filter to pools containing the requested mint. Liquidity is provider-reported total USD reserve, not executable depth. |

When quotes are disabled, `prices` returns an empty record and `tokenInfo` returns no cap/volume. When DEX endpoints are disabled, `pools` returns an empty array. `history` explicitly rejects: history and OHLCV are outside this task's supported methods. Security and holders are not requested.

Each enabled call is GET to the fixed authenticated host `https://pro-api.coinmarketcap.com`, with a default 10-second timeout and redirects rejected. The key is carried only in `X-CMC_PRO_API_KEY`. Errors expose only the static endpoint path. No response body or transport error is logged, and no retries, plan changes or public-host fallback consume further quota.

The last validated successful result is retained independently by full endpoint URL, including sorted query parameters. A 403, other HTTP failure, transport failure, invalid payload or expired gate serves the retained value with `stale: true`, preserving the original observation and source times. Cold failures reject. A success restores freshness. The cache is process-local; a different query never receives another mint's result. Dispose of the adapter to release retained responses. Consumers cannot mutate retained values through returned objects or callbacks.

Money is parsed as JSON lexemes and expanded to exact decimal strings without floating point arithmetic. Prices carry source, endpoint, observation time and quote time. Unknown, future or older-than-`maxAgeMs` quote times are stale (default 120 seconds). `onCall` receives the frozen `CallLogEntry`, including last successful observation time. `onReading` receives each endpoint's `Reading` with normalized data and stale state, including cached mapping results. Treat observer callbacks as nonthrowing application hooks.

The frozen `GlobalMetrics`, `TokenInfo` and `PoolLiquidity` contracts do not carry `stale` or full endpoint metadata. Those method results preserve available times, while `onReading` carries their endpoint state. Consumers must consult that metadata when using retained results. Contract change requested: carry `Reading` metadata for these values and dependencies, so a stale global metric or sentiment cannot lose its mark when passed through the server interface. No frozen contracts were changed.

Offline acceptance and root check:

```sh
npm -w @opensquadron/market test
npm run typecheck
```

A separate keyed driver reads the G-M1 file from `CMC_GATE_FILE` (default `proof/gates/m1.json`), `CMC_API_KEY` and `CMC_LONG_TAIL_MINT` from the environment:

```sh
node packages/market/src/cmc/smoke.ts --live /tmp/MKT-02-cmc-live
```

It checks SOL, USDC and the supplied mint, token information, pools and enabled global metrics. It writes credential-free endpoint calls and readings to a receipt, hashes it and prints one summary line. Without the explicit switch and environment inputs it reports SKIP with zero calls. A pass proves only enabled requests in that run, not all candidate entitlement or the G-M1 credit measurements. No live driver was run with a key for this task.

Official protocol references consulted for the parser shapes: [cryptocurrency mapping, metadata and quotes](https://coinmarketcap.com/api/documentation/pro-api-reference/cryptocurrency), [global metrics and sentiment](https://coinmarketcap.com/api/documentation/pro-api-reference/global-metrics), [DEX pair listings and quotes](https://coinmarketcap.com/api/documentation/pro-api-reference/token). Fixture tests establish parser behavior; G-M1 establishes live entitlement.
