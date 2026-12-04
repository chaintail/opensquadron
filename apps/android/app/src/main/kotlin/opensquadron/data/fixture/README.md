# Android read repositories

`DataRepositories` is the constructor-injected graph for the five read domains. Screen code
uses only `opensquadron.data.api`; the live task implements those same interfaces. All
methods are suspending so an implementation can perform cancellable I/O. Exceptions for
coroutine cancellation must propagate, rather than become a `Failure`.

`FixtureRepositories(readText).repositories` loads the canonical core corpus with the
generated `CoreFixtureLoader` and validates the additional overview, risk and price records
with `ContractJson`. No generated contract is redefined. Each repository call returns a
fresh decoded object graph. Unknown squadron, vault and proposal lookups return `NotFound`;
an unrecorded price or proposal intelligence returns `Unavailable`. The complete findings
corpus is available through `risk.health`. No per-proposal finding association is invented.
The optional member filter matches membership in the snapshot. Exact values stay in their
generated string wrappers. Fixed recorded projections are never recalculated with native
floating point arithmetic.

The reader takes asset paths such as `fixtures/core/snapshot.json` and
`fixtures/android/overview.json`. On Android the debug composition root can supply:

```kotlin
val repositories = FixtureRepositories { path ->
    context.assets.open(path).bufferedReader().use { it.readText() }
}.repositories
```

The graph has no global singleton or provider mode flag. These are read projections:
`ProposalView.read` from a fixture is recorded data, never proof of a current endpoint
comparison. A signing flow must obtain fresh on-device reads and keep `EndpointMismatch`
locked. This module does not build, sign or send transactions.

# Required integration changes outside A-23a ownership

A-01 owns the app build and shell; A-07 owns the squadron screen. This task may edit only
`data/api/**` and `data/fixture/**`. The checked-in app has Compose dependencies but no
`opensquadron:chaincore` dependency and no data registry or composition root. Its generated
registry discovers only feature and panel folders. The following changes require those
owners; they have deliberately not been made here:

1. In `apps/android/app/build.gradle.kts`, add
   `implementation("opensquadron:chaincore:0.1.0")`. The existing composite build resolves it.
2. Exclude `opensquadron/data/fixture/**` from the main Kotlin source root. Add this directory
   as a debug Kotlin source root, excluding `src/test/**` and `build/**` relative to that
   root. Add `data/fixture/assets` as a debug asset root. Do not add it to release assets.
   The existing contract fixture assets already supply `fixtures/core/**` in debug.
3. Have the debug composition root assemble the graph and pass its repository interfaces to
   registered features. The squadron feature must render `squadrons.list()`'s successful
   rows and use the multisig as its fallback title when `name` is absent. This implements
   the required visible squadron list without adding an unfinished screen to this task.
4. Run the standalone JVM repository suite in CI as well as the existing chaincore and APK
   jobs. The standard Android gate currently runs only chaincore `check` and
   `:app:assembleDebug`; it does not discover tests in this owned data directory.

No JavaScript workspace is touched, so the brief's npm steps do not apply.

# CI commands

Run on the CI box only, from the repository root:

```sh
gradle -p apps/android/app/src/main/kotlin/opensquadron/data/fixture check
gradle -p apps/android/chaincore check
gradle -p apps/android -Pandroid.useAndroidX=true :app:assembleDebug :app:assembleRelease
```

The standalone build includes the existing chaincore build and uses JUnit 5 without an
Android runtime. It exercises every entry in `packages/contracts/fixtures/core/index.json`,
all eight proposal lookups, membership filtering, exact amounts and price provenance,
unknown resource isolation, corrupt inputs, result mutation isolation and mismatch Stops.
`verify-source.py` is a headless preflight only; it does not claim compilation or runtime
coverage. The local Android gate entry point remains the command required by the brief:

```sh
ops/run-box/android-gate.sh /home/claude/code/opensquadron-wt/A-23a A-23a
```
