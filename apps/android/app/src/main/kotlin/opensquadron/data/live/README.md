# Android live data layer (`opensquadron.data.live`)

`LiveRepositories` implements the five `opensquadron.data.api` repository interfaces for live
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

## Required build integration outside A-23b ownership

A-01 / the Android build owner controls `apps/android/app/build.gradle.kts`. Because this task
owns only `apps/android/app/src/main/kotlin/opensquadron/data/live/**`, the following build-file
changes are requested rather than applied here:

1. In `apps/android/app/build.gradle.kts`, extend the `KotlinCompile` exclude list alongside
   `data/fixture` to exclude `"opensquadron/data/live/src/**"` and
   `"opensquadron/data/live/build/**"`, so the standalone JVM test suite is not compiled into
   `:app:assembleDebug` or `:app:assembleRelease`.
2. Add the standalone JVM MockWebServer suite to CI and the run-box Android gate:

```sh
gradle -p apps/android/app/src/main/kotlin/opensquadron/data/live check
```
