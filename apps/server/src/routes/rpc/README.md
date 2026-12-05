# RPC proxy

`POST /v1/rpc` takes one JSON-RPC 2.0 request or a batch of up to 10 and forwards it to a
Solana provider, so hosted clients read chain data without holding a provider key. The key stays in
the server environment. This is read path: a device cross-checks signing-path reads against a
second endpoint and never relies on this proxy alone.

## Allow-list

Forwarded: the read methods in `allowlist.ts` (accounts, balances, slot and block height,
blockhash, fees, signature statuses and history, token reads, program accounts, version,
health), plus `sendTransaction` and `simulateTransaction`. Anything else, including
`requestAirdrop`, is answered locally with JSON-RPC error `-32601` and never reaches a provider.
In a batch, refused items get that error in place and the rest go upstream as one call.

## Providers and failover

| Environment variable | Meaning |
| --- | --- |
| `HELIUS_RPC_URL` | First provider, full URL including its key |
| `ORBITFLARE_RPC_URL` | Second provider |
| `RPC_URL` | Core's own endpoint; tried last when it differs from both |
| `RPC_PROXY_TIMEOUT_MS` | Per provider deadline, default 15000 |
| `RPC_PROXY_RATE_MAX` | Read requests per peer per core rate window, default 240 |
| `RPC_PROXY_SEND_RATE_MAX` | `sendTransaction` and `simulateTransaction` per peer per window, default 20 |
| `RPC_PROXY_TX_RESEND_MAX` | Re-sends per signed `sendTransaction` (by first signature) within 150 s exempt from the send limit, default 60 |

URLs must be HTTPS (HTTP on loopback). Invalid settings fail startup and name only the variable.

A provider is skipped for 30 seconds after a network error, timeout, HTTP error (including 401
and 429), unreadable answer, or a node-behind error (-32005, -32014, -32015). Ordinary JSON-RPC
errors such as invalid params come back as the provider sent them. When every provider fails the
answer is HTTP 502 `RPC_UNAVAILABLE`. Provider URLs and keys never appear in a response or log.

Core's own per-peer limit on all requests still applies on top. Over the proxy limit the answer is
HTTP 429 `RATE_LIMITED` with `Retry-After`; each batch item counts as one request.

## Checks

`npm -w @opensquadron/server test` runs the fixtures. `live-check.ts` asks each configured
provider for `getSlot` with the real keys; run it once the keys are in the environment.
