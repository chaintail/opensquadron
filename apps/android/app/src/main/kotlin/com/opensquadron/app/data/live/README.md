# Android live data layer (`com.opensquadron.app.data.live`)

`LiveRepositories` implements the five `com.opensquadron.app.data.api` repository interfaces for live
network reads:

- **Chain reads (two-endpoint verified through `chaincore`)**: `squadrons.snapshot`,
  `proposals.list`, `proposals.get`, and the on-chain fields of `squadrons.list`. Every Squads
  account (`Multisig`, `Proposal`, `VaultTransaction`, `ConfigTransaction`, `Batch`,
  `SpendingLimit`), address lookup table, and SPL token metadata account is read from two
  independent HTTPS RPC endpoints via `SolanaRpc.readVerified` and compared byte for byte. Any
  disagreement returns `RepositoryResult.EndpointMismatch` without leaking unverified payloads or
  acknowledging it into success.
- **Server read projections**: `squadrons.overview`, `squadrons.balances`, `proposals.intel`,
  `positions.list`, `risk.report`, `risk.health`, and `market.prices`. Every JSON response is
  validated against the committed contract schema via `ContractJson`. When `serverBaseUrl` is
  omitted, server-backed calls return `RepositoryResult.Unavailable` while chain-backed reads
  continue working from the two RPC endpoints alone.
- **Cancellation**: Blocking HTTP calls execute on `Dispatchers.IO` (injectable) and
  `CancellationException` always propagates rather than converting into `RepositoryResult.Failure`.

## Tests

The MockWebServer suite is `apps/android/app/src/test/kotlin/com/opensquadron/app/data/live/LiveRepositoriesTest.kt`,
in the app's unit test source set, so it runs with `:app:testDebugUnitTest` (the Android gate's
`apptests` count) and never reaches an APK. It reads the vectors from `packages/vectors/out/squads`
and the server fixtures from `apps/android/app/src/debug/assets/fixtures/android`.
