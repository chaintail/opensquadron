# G-M1: CoinMarketCap tier gate

Reads which CoinMarketCap endpoints the key serves, at what credit cost, and writes `proof/gates/m1.json`, the file `packages/market/src/cmc` and the server routes read to decide which endpoints they may call.

```
set -a; . /path/to/cmc.env; set +a        # CMC_API_KEY=...
node tools/gates/m1/probe.mjs --info      # key info only (one request)
node tools/gates/m1/probe.mjs --run       # every candidate, SOL / USDC / one long-tail mint
node tools/gates/m1/probe.mjs --followup  # one corrected second attempt for paths that answered a parameter error
node --test tools/gates/m1/core.test.mjs
```

Without `CMC_API_KEY` the probe prints SKIP and calls nothing. The key goes only into the `X-CMC_PRO_API_KEY` header and is never printed or written. At most 60 requests per run, 1.5 s apart, one retry per path after a transport error or HTTP 429.

Proof shape: `gate: "G-M1"`, `status`, `plan`, `endpoints[{ path, status, served, method, creditsPerCall, subjects[] }]`, `servedPaths`, `notServedPaths`, and `expiresAt` only when the provider reports a plan expiry (`/v1/key/info` reports a monthly credit reset, which is not a plan expiry, so the field is absent). A path's `status` is the status of its last attempt for the first subject; earlier attempts stay in `subjects` with their `attempt` number.

`live-checks.json` records the live checks run after the gate and the differences found between real responses and the fixtures the adapter was written against.
