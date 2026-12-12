# RPC proxy

`POST /v1/rpc` takes one JSON-RPC 2.0 request or a batch of up to 10 and forwards it to a
Solana provider, so hosted clients read chain data without holding a provider key. The key stays in
the server environment. This is read path: a device cross-checks signing-path reads against a
second endpoint and never relies on this proxy alone.

## Allow-list

Forwarded: the read methods in `allowlist.ts` (accounts, balances, slot and block height,
blockhash, fees, rent exemption, signature statuses and history, token reads, program accounts,
version, health), plus `sendTransaction` and `simulateTransaction`. Anything else, including
`requestAirdrop`, is answered locally with JSON-RPC error `-32601` and never reaches a provider.
In a batch, refused items get that error in place and the rest go upstream as one call.

## Providers and failover

| Environment variable | Meaning |
| --- | --- |
| `HELIUS_RPC_URL` | First provider, full URL including its key |
| `ORBITFLARE_RPC_URL` | Second provider |
| `RPC_URL` | Core's own endpoint; tried last when it differs from both |
| `RPC_PROXY_TIMEOUT_MS` | Per provider deadline, default 15000 |
| `RPC_PROXY_RATE_MAX` | Items per client per core rate window (reads and refused items; re-sends are exempt), default 240 |
| `RPC_PROXY_SEND_RATE_MAX` | New `sendTransaction` and every `simulateTransaction` per client per window, default 20 |
| `RPC_PROXY_GLOBAL_RATE_MAX` | Forwarded items for all clients together per window, default 1600 (one measured web visitor peaks at 154 per minute) |
| `RPC_PROXY_TX_RESEND_MAX` | Re-sends per signed `sendTransaction` (by first signature) within 150 s; exempt from the send and item limits, charged to the global ceiling, default 60 |
| `RPC_PROXY_QUEUE_MAX_MS` | Longest a request waits for a provider paused by HTTP 429, default 6000, at most 9000 (the web client gives up at 10 s) |
| `RPC_PROXY_DRAIN_RPS` | Requests per second released to a provider after a 429 pause, default 10 |
| `RPC_PROXY_CACHE_MS` | How long a successful shared read is reused, default 2000; 0 turns the cache off |

URLs must be HTTPS (HTTP on loopback). Invalid settings fail startup and name only the variable.

A provider is skipped for 30 seconds after a network error, timeout, HTTP error other than 429,
unreadable answer, or a node-behind error (-32005, -32014, -32015). Ordinary JSON-RPC errors such
as invalid params come back as the provider sent them. When every provider fails the answer is
HTTP 502 `RPC_UNAVAILABLE`. Provider URLs and keys never appear in a response or log.

## Rate-limited providers

A provider that answers HTTP 429 is paused for the time in its `Retry-After` header (1 second
when the header is missing or not a number of seconds, never more than 5 seconds). The request
tries the other providers that are not paused first, as before; if none answers, it waits for the
paused one and asks again. Requests that arrive during the pause wait as well. When the pause
ends, the waiting requests are released oldest first at `RPC_PROXY_DRAIN_RPS` per second until
none is left. A released request that meets another 429 goes back to the front of the line, and
the line waits for the new pause; nobody loses their place. A request waits at most
`RPC_PROXY_QUEUE_MAX_MS` in total, counted from when it arrived; a request whose place in line
would come after that is answered at once. If that time runs out and every
provider's last failure was a 429, the answer is HTTP 429 `RATE_LIMITED` ("The RPC provider is
busy. Try again shortly.") with `Retry-After` in whole seconds; any other mix of failures is still
502 `RPC_UNAVAILABLE`.

## Shared reads

Requests use fresh upstream reads by default, even while an identical request is
in flight. Only same-origin portfolio displays send `X-OpenSquadron-Projection: 1`.
This is a cache preference only and grants no access. Never attach this header to
review, signing or confirmation requests. Responses tell HTTP caches not to store them.
The behavior below applies only to requests that opted in.

For account and history reads (`SHARED_METHODS` in `shared-reads.ts`: account, balance, token,
program account, signature history and transaction reads, block time, rent exemption, version and
genesis hash), identical requests in flight at the same time make one upstream call. Identical
means the same method and the same params, with object keys compared in sorted order. A
successful answer is reused for `RPC_PROXY_CACHE_MS`; an answer with an `error` member is never
reused. In a batch this works per item: items answered from the cache or from a call already in
flight are not sent upstream, the rest go upstream as one call, and every item gets the caller's
own id back. If the shared call fails, a request that joined it and still has wait time left asks
again on its own (after a failure other than 429, only once). The cache holds at most 2000
answers, skips any answer over 256 KB, drops expired answers whenever it stores a new one and
drops the oldest first. Blockhash, slot, block height, epoch, fee, prioritization fee and signature status
reads, and `sendTransaction` and `simulateTransaction`, are never shared or cached. A cached
answer still counts against the client's limits, which are charged before the proxy runs.

The client is the `CF-Connecting-IP` header when the direct peer is `TRUSTED_PROXY_PEER` (the
Cloudflare tunnel or the web container's Caddy), otherwise the direct peer; the header from any
other peer is ignored. A request is reserved as a whole before anything is forwarded: the client's
item and send budgets and the global ceiling are charged together in one store transaction, or not
at all, so a refused request costs nothing. The global ceiling is charged only for items that pass
JSON-RPC validation and the allow-list, the ones that actually reach a provider.

Core's own per-client limit on all requests still applies on top. Over a proxy limit the answer is
HTTP 429 `RATE_LIMITED` with `Retry-After`; each batch item counts as one request.

## Checks

`npm -w @opensquadron/server test` runs the fixtures. `live-check.ts` asks each configured
provider for `getSlot` with the real keys; run it once the keys are in the environment.
