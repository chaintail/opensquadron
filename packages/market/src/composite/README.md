# Composite market reader

`createCompositeMarket({ providers, now?, log?, priceOrder?, poolOrder?, cacheTtlMs?, maxAgeMs?, maxAgeBySourceMs?, disagreementBps? })` reads several providers as one. Import it, `createCallLog` and `gapBpsRoundUp` from `@opensquadron/market`. It is read path only and holds no key.

## Prices

`prices(mints)` returns a `CompositeReading` per asset: a plain `Reading<Exact>` from the reference provider, plus `disagreement` and `readings`.

- Reference: the first provider in `priceOrder` (default CoinMarketCap, CoinGecko, keyless) whose reading is fresh and above zero; if none is fresh, the first reading, marked stale.
- Disagreement: the widest gap between the reference and any other fresh provider, in basis points of the reference, rounded up to a whole basis point, computed on exact decimals. `marked` is true when it is above `disagreementBps` (default 100). With fewer than two fresh readings `bps` is `null` and nothing is marked.
- Staleness: a reading is stale when the adapter said so or when its age, from its source time (else the time it was observed), is above `maxAgeMs` (default 120 000 ms) or the per-source limit in `maxAgeBySourceMs`. Age is judged when the reading is returned, not when it was fetched.
- Cache: an answer is served from memory for `cacheTtlMs` (default 15 000 ms). When a provider fails, its last reading is returned marked stale; when every provider fails and nothing is cached the call throws.

`history`, `pools`, `tokenInfo` and `global` share the cache. Pools merge by pool address in `poolOrder` (default CoinGecko first); token information takes each field from the first provider that has it; history and global metrics come from the first provider that answers.

## Call log

`createCallLog({ now?, capacity? })` keeps one entry per provider call: provider, endpoint, time, status (0 when no response arrived), latency and the last live time. Entries are `CallLogEntry` from the contracts.

- CoinMarketCap reports its own calls: pass `onCall: log.record`.
- CoinGecko takes only a `fetch`: pass `fetch: log.fetch("coingecko")` (or wrap your own fetch as the second argument).
- Credentials in a query string are removed from the logged endpoint. Headers are never logged.
- `endpoints()` gives one row per provider and endpoint path with call count, failures, the last call and the last live time. This is what a data-sources view lists.

## Tests

`npm -w @opensquadron/market test` runs `composite.test.ts` against the real CoinGecko and CoinMarketCap adapters on the saved responses in `fixtures/`. No network, no key.
