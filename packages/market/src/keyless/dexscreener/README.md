# DexScreener pools

`createDexScreener()` reads the pools of one Solana token from DexScreener's public API. It needs no key and returns `PoolLiquidity[]` with exact decimal strings.

- Endpoint: `GET https://api.dexscreener.com/token-pairs/v1/solana/{mint}`, at most 30 pools per token.
- Documented limit: 300 requests per minute ([API reference](https://docs.dexscreener.com/api/reference), read 2026-12-24). Each reader sends at most 60 a minute and holds further requests until a slot is free.
- Cache: an answer is reused for 30 seconds, and callers asking at the same time share one request. A failure is not cached.
- A pool without a dollar reserve or a 24-hour volume is left out. It is never counted as zero.

`npm -w @opensquadron/market test` runs it on a saved response, with no network.
