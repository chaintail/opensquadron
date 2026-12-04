# Chaincore test support

Chaincore is a standalone Kotlin JVM library, included by the Android app with
`includeBuild("chaincore")` and dependency `implementation("opensquadron:chaincore:0.1.0")`.
It needs no Android SDK, wallet, API key or network access at test execution time.
Gradle resolves plugins and dependencies from the Gradle Plugin Portal and Maven Central.
Run Gradle only on CI; this host must not compile this project.

The hosted job pins Gradle 8.12.1, Kotlin 2.1.21, Temurin 17, kotlinx.serialization
1.8.1 and JUnit 5.12.2. These pins keep the compiler and serialization plugin aligned.
The Kotlin/Gradle compatibility range is documented by
[Kotlin](https://kotlinlang.org/docs/gradle-configure-project.html);
the installed Gradle command comes from
[setup-gradle](https://github.com/gradle/actions/blob/v4/docs/setup-gradle.md).
No wrapper or Android shell file is needed to run this independent build.

Area owners add sources under their own roots. Missing source directories are
intentional until their owner supplies code; A-00 creates files only in its owned paths.

| Area roots | Owner |
| --- | --- |
| `rpc` | A-02 |
| `accounts` | A-03 |
| `model` | F-02b |
| `tx/vote`, `tx/execute`, `tx/wire` | A-04 |
| `tx/create` | A-04b |
| `decode/core` | A-05 |
| `decode/extra` | A-05b |
| `decode/percolator` | A-05p |
| `decode/phoenix` | A-20 |
| `verify` | A-06 |

Each root uses `src/main/kotlin`, `src/main/java`, `src/main/resources`, and the
corresponding `src/test` directories. Tests in every area run in the same `test`
task. Keep test code in `src/test`, never beside production Kotlin sources.
The 12 initial empty JUnit tests exercise test discovery only; they make no codec,
RPC, signing, device or gameplay claim. Area owners add behavioral tests in their
own folders without changing the build. Shared loader tests exercise JSON reading,
all three committed vector manifests, exact strings, invalid input and path bounds.

`testsupport/src/main/kotlin` is added to the **test** compilation only. Neither the
loader, scaffold tests, golden vectors nor contract fixtures are production resources.
Generated contract models belong in `model/src/main/kotlin`; do not redefine them here.

```kotlin
import opensquadron.chaincore.testsupport.VectorLoader

val cases = VectorLoader().cases("squads/pda.json")
```

The path is relative to `packages/vectors/out`. The loader returns a JSON tree,
preserving exact string amounts and raw integer lexemes. It accepts `vectors-v1`
and `vectors-decode-v1`; absent files, invalid JSON, unsupported formats and empty
case lists fail. The test task provides `opensquadron.repoRoot` from this project's
location, so invocation directories and composite builds do not change data paths.
Vector and core-fixture directories are declared test inputs, so a changed oracle
invalidates an earlier test result. Manifests are checked byte for byte in JVM tests
and in the local source preflight; the loader itself checks document shape only.

The first CI commands, from the repository root with the pinned Java and Gradle
toolchains installed, are:

```sh
scripts/guards/run-job apps/android/chaincore/build/receipts/preflight -- python3 apps/android/chaincore/testsupport/verify-scaffold.py
scripts/guards/run-job apps/android/chaincore/build/receipts/check -- gradle --no-daemon --console=plain --project-dir apps/android/chaincore check
```

The workflow runs on relevant pull requests, pushes to main and release branches,
merge-queue groups and manual dispatch. It uses a GitHub-hosted Ubuntu runner with
read-only repository permissions, no secrets and no signing keys. Dependency cache
writes are disabled for pull requests. JUnit XML, HTML reports, input hashes and
hashed job receipts are uploaded even after a failed check.

For source/input checks on this host, run only the Python preflight through
`scripts/guards/run-job`. It checks package paths, test slots, vector hashes and
counts, and JSON fixture parsing. It does not execute Kotlin or prove a green CI job.
