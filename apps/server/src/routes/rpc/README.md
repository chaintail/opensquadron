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

URLs must be HTTPS (HTTP on loopback). Invalid settings fail startup and name only the variable.

A provider is skipped for 30 seconds after a network error, timeout, HTTP error (including 401
and 429), unreadable answer, or a node-behind error (-32005, -32014, -32015). Ordinary JSON-RPC
errors such as invalid params come back as the provider sent them. When every provider fails the
answer is HTTP 502 `RPC_UNAVAILABLE`. Provider URLs and keys never appear in a response or log.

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
