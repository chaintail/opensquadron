# G-M2: CoinGecko tier gate

`probe.mjs` asks which CoinGecko endpoints a key serves, on the demo host (`api.coingecko.com`, header `x-cg-demo-api-key`) and on the paid host (`pro-api.coingecko.com`, header `x-cg-pro-api-key`), and writes `proof/gates/m2.json`.

```sh
set -a; . /home/claude/.secrets/opensquadron/coingecko.env; set +a
node tools/gates/m2/probe.mjs              # full run: 4 demo-host calls, then /key, 15 pro-host candidates, /key
node tools/gates/m2/probe.mjs --demo-only  # re-measure the demo host and merge it into the existing file
node --test tools/gates/m2/probe.test.mjs  # offline, injected transport
```

Without `COINGECKO_API_KEY` the probe prints SKIP. The key goes only into a request header; it is never printed, never in a URL and never written (the tool refuses to write a result that contains it). Requests are spaced 1.6 s apart, each endpoint is tried once, with one retry only after a transport failure or a 429, and the run stops at 40 requests.

## Result shape

`proof/gates/m2.json` has the shape of the G-M1 result so a reader can treat both alike: `gate` is `"G-M2"`, `endpoints` is a list with one entry per path template (`path`, `host`, `plan`, `status`, `adapter`, `samples`). `status` is 200 only when every sample answered 200; paths are unique. `plans.demo` records the demo-host checks and whether the key is accepted there; `plans.pro` records what `/key` reports (plan name, requests per minute, monthly credits). `credits` is the counter delta across the run. The `adapter` field names the `MarketData` method of `packages/market/src/coingecko` that uses the path; `null` means no adapter method uses it yet.
