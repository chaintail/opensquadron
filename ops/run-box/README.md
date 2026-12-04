# run-box: Android gate

`run-box` is the CI box (SSH alias `run-box` from do-box, user `ops`). It also runs the owner's
product CI; this repository uses only `~/opensquadron-ci` there and never touches the runner
service, its pools or another project's folders.

| file | runs on | does |
|---|---|---|
| `android-gate.sh <worktree> <name>` | do-box | rsyncs the Android sources and their inputs to `~/opensquadron-ci/<name>/src`, runs the box half, copies the log back to `~/claudes-world/tmp/opensquadron-ci/` and prints one `ANDROID-GATE PASS|FAIL chaincore=... app=... apptests=...` line |
| `android-gate-remote.sh <name> <log>` | run-box | checks free disk, prepares the toolchain, takes the lock, runs chaincore `check`, `:app:assembleDebug` and `:app:testDebugUnitTest` |

The box half is always the copy next to `android-gate.sh`, so worktrees of branches that do
not carry `ops/run-box` can be gated too. Commands and the versions that built are in
`apps/android/README.md`.

## On run-box

```
~/opensquadron-ci/
  <name>/src/          sources of one gate (kept between runs, so Gradle stays incremental)
  <name>/gate/         the box half, copied on every run
  logs/                full logs, android-gate-<name>-<ts>.log
  toolchain/gradle-<v> Gradle distribution, downloaded once, sha256 from gradle-wrapper.properties
  gradle-home/         GRADLE_USER_HOME (dependency caches)
  android-sdk/         our SDK root: links to the box SDK's platforms, build-tools and
                       platform-tools plus a copy of its licences, so anything AGP writes stays here
```

- JDK and Android SDK: the ones already installed on the box, used read-only, from
  `/home/ops/clanworld-ci/tools/{jdk21,android-sdk}` (Temurin 21, `platforms;android-35`,
  `build-tools;35.0.0`). The box has no system JDK. Override with `OSQ_JAVA_HOME`,
  `OSQ_SDK_SOURCE` or `OSQ_BOX_TOOLS`.
- Lock: `/var/lib/folio-gate/gate-chain.lock`, the box-wide heavy-job lock the owner's
  `gate-remote.sh` chain takes, held for both Gradle steps. Opened read-only (flock needs no
  write access). Waits up to `OSQ_LOCK_WAIT` seconds (default 1800), then reports
  `not-run:lock-held`.
- Disk: stops with `not-run:disk-<n>GiB` below `OSQ_MIN_FREE_GIB` (default 20) GiB free.
- Gradle runs with `--no-daemon --max-workers=2`, a 3 GiB heap and the Kotlin compiler in
  process. Debug builds only; no signing key is on the box.

## Running it

A cold run takes minutes. From an agent, launch detached and poll the result file:

```
setsid nohup ops/run-box/android-gate.sh ~/code/opensquadron-wt/<task> <task> >/dev/null 2>&1 &
ls -t ~/claudes-world/tmp/opensquadron-ci/*.result | head -1 | xargs cat
```

On FAIL read `<log>.first-error`, not the whole log.
