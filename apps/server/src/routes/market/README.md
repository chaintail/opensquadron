# Market routes

Read-path routes under `/v1/market`. They carry no session and sit outside the signing path. Core discovers this folder at startup; no core edit is involved.

| Route | Answer | Source |
| --- | --- | --- |
| `GET /v1/market/prices?mints=SOL,<mint>,...` | `Record<mint, Reading<Exact>>` keyed by the requested mint | Jupiter, then the Pyth venue oracle for every price not returned fresh |
| `GET /v1/market/pools?mint=<mint>` | `PoolLiquidity[]` | DexScreener |

Each price `Reading` keeps what its provider set: `source`, `observedAt` (the age is now minus this), `sourceAt` where the provider gives one, `stale`, and a credential-free `endpoint`. A mint nobody prices is left out of the map. At most 50 distinct mints per request.

## Behaviour

- Every source here is keyless. Prices for the same mints are reused for 15 seconds, pools for 30.
- Errors are the contracts `ApiError`: 400 `INVALID_REQUEST`, 502 `PROVIDER_UNAVAILABLE` (every provider that was tried failed). Provider messages are never forwarded.

## Configuration

`RPC_URL` and `RPC_TIMEOUT_MS`, the core settings: the keyless oracle fallback reads Pyth accounts through them.

## Verification

```sh
npm -w @opensquadron/server test        # includes market.test.ts, on protocol fixtures, no network
npm run typecheck
```

The tests replay the Jupiter and DexScreener wire shapes through the real `@opensquadron/market` adapters. They establish routing, fallback, validation and error handling.

Live check, one call per route:

```sh
node apps/server/src/routes/market/live-check.ts
```
