# MKT-01 handoff

Primary deliverable: CoinGecko `MarketData` implementation, exact wire decimals, both plan host/header pairs and G-CG1 attribution.

Second deliverable: offline fixture coverage and an explicit live smoke entry point. Tests inject the transport; they need no credentials or network access.

No shared lease, port, build job or background process is needed. No dependency outside the owned folder was changed. No transaction was sent. Fixture data is hand-written and does not establish live plan permissions.

The remaining external dependency is a provisioned CoinGecko key and authorisation for its quota. G-M2 owns measured endpoint coverage. Once available, set `COINGECKO_PLAN` and `COINGECKO_API_KEY` in the environment and run:

```sh
node packages/market/src/coingecko/smoke.ts --live /tmp/MKT-01-coingecko-live
```

The script prints the receipt path and SHA-256, with five HTTP calls on success and no retries. A permission failure is not evidence for the other plan. Capture a separate receipt for each plan.
