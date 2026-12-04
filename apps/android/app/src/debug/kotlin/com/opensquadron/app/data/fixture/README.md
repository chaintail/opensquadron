# Android debug fixture repositories

`DataRepositories` is the constructor-injected graph for the five read domains. Screen code
uses only `com.opensquadron.app.data.api`; the live provider implements those same interfaces. All
methods are suspending so an implementation can perform cancellable I/O. Exceptions for
coroutine cancellation propagate rather than becoming a `Failure`.

`FixtureRepositories(readText).repositories` lives in the `debug` source set only
(`app/src/debug/kotlin/com/opensquadron/app/data/fixture/`), with its supplementary JSON assets
under `app/src/debug/assets/fixtures/android/`. Release builds contain none of this code or data.

`FixtureRepositories` loads the canonical core corpus with the generated `CoreFixtureLoader` and
validates the additional overview, risk and price records with `ContractJson`. Each repository call
returns a fresh decoded object graph. Unknown squadron, vault and proposal lookups return
`NotFound`; unrecorded prices or proposal intelligence return `Unavailable`. Exact values stay in
their generated string wrappers without native floating-point arithmetic.

The reader takes asset paths such as `fixtures/core/snapshot.json` and
`fixtures/android/overview.json`:

```kotlin
val repositories = FixtureRepositories { path ->
    context.assets.open(path).bufferedReader().use { it.readText() }
}.repositories
```

These are read projections only. `ProposalView.read` from a fixture is recorded data, never proof
of a current endpoint comparison. Signing flows must obtain fresh on-device reads and keep
`EndpointMismatch` locked.

Unit tests live in `app/src/testDebug/kotlin/com/opensquadron/app/data/fixture/FixtureRepositoriesTest.kt`
and run under `:app:testDebugUnitTest` in both CI and the run-box Android gate.
