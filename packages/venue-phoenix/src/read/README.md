# Phoenix read path

Markets and funding for SOL, BTC and ETH, read from two sources and compared.

- First source: the public Phoenix API (`/v1/markets/stats/latest` and `/v1/view/exchange/markets`). It needs no key.
- Second source: the Eternal program's perp asset map account (`PHOENIX_PERP_ASSET_MAP`), decoded here from raw bytes.
- A market is confirmed when the pinned market account, asset id, tick size, lot decimals, funding terms and cumulative funding agree, the marks agree within 0.5 percent, the chain mark is under 300 slots old, and the API funding rate is inside the limit the chain allows.
- A market that is not confirmed, or whose API figures are older than two minutes, returns `stale: true` on every reading and `active: false`. The API figures are still returned.
- `status()` always returns `tradable: false` and `closePath: false`. Trading belongs to the write path and its vault gate.

Units: the API's funding rate is a percent per year; positive means longs pay shorts, so a short earns it. The sign is the usual convention and matches the API's mark above index in the recording. Gate G-X1b settles it with a real funding payment.

Checks that need the network: `node packages/venue-phoenix/src/read/live-check.ts` reads the API and one account from a public RPC endpoint (set `PHOENIX_RPC_URL` for another) and sends nothing. With `--record` it replaces `fixtures/recording`, which the offline tests read.
