# VEN-01b handoff

Primary: every Jupiter market now supplies v1.1 unknown-minimum and long/USDC-short/USDT-short terms, with configured versus remaining cap basis. PnL, liquidation and effective leverage use shared risk helpers with the existing rounding. Secondary: refreshed offline acceptance, browser proof and integration notes are delivered in this area.

No VM lease, shared CI slot, funded key or API key is used. No live process is required. There is no transaction submission path in these read methods or capture tools.

Integration dependencies: VEN-02 composes the four methods returned by `createJupiterReader()` with its write methods; the venue registry owns live gate policy. G-J1 must settle keeper execution and minimum collateral. The three historical vault Position accounts are closed at capture time. No new open-position or keeper-fill claim is made.

The original RISK-01 dependency/helper and market-contract requests are resolved. A new VEN-02 request in README.md covers the integrated write module's implicit Buffer global, reproduced with the baseline reader. Browser proof is explicitly limited to the read entry. No file outside the read area was changed. The original mainnet bytes and reference vectors are unchanged. Recorded USDT terms are inactive because their price is stale; quotes continue selecting USDC for shorts.

Next executable step after integration: compare the owned proof receipt's input hashes before reusing evidence. For changed inputs, run `npm -w @opensquadron/venue-jupiter test`, `npm run typecheck`, `node packages/venue-jupiter/src/read/tools/browser-proof.mjs`, and `node scripts/verify.mjs --offline`. Refresh chain bytes only when new state is needed. No live process, lease or user dependency remains; G-J1 owns the remaining live proof.
