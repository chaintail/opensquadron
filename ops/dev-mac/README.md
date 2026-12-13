# dev-mac: iOS gate

`dev-mac` is the Mac build machine (SSH alias `dev-mac` from do-box, user `claude`). Swift is
never compiled on the Linux hosts; every Swift build and test of this repository runs here.
The Mac is shared with other teams' long jobs, so this repository:

- uses only `/Volumes/Work/opensquadron-ci` and never touches another folder on the volume;
- never opens the Xcode app and never stops a process it did not start;
- refuses to run when `/Volumes/Work` is not mounted or has less than 50 GiB free;
- keeps one run folder per gate name, refreshed in place by `rsync --delete`, and never deletes
  by a computed path.

| file | runs on | does |
|---|---|---|
| `ios-gate.sh <worktree> <name>` | do-box | checks the volume, rsyncs `apps/ios` and its inputs to `<name>/src`, copies the Mac half to `<name>/gate`, runs it and prints one `IOS-GATE ...` line |
| `ios-gate-remote.sh <name>` | dev-mac | checks free space, takes the lock, runs `apps/ios/ci/test.sh` (ChainCore `swift test`), then xcodegen and the iOS Simulator app build when `apps/ios/project.yml` exists |

The Mac half is always the copy next to `ios-gate.sh`, so worktrees of branches that do not
carry `ops/dev-mac` can be gated too.

## Toolchain

Recorded on 2026-12-04 (`sw_vers`, `swift --version`, `xcodebuild -version`, `xcodegen --version`):

| tool | version | path |
|---|---|---|
| macOS | 26.6.2 (25G83) | |
| Swift | Apple Swift 6.2.1 (swiftlang-6.2.1.4.8, clang-1700.4.4.1), target arm64-apple-macosx26.0 | `/usr/bin/swift` |
| Xcode | 26.1.1 (17B100), iOS Simulator SDK 26.1 | `/Applications/Xcode-26.1.1.app` (selected by `xcode-select`) |
| xcodegen | 2.46.0 (Homebrew) | `/opt/homebrew/bin/xcodegen` |
| rsync on the Mac | openrsync, protocol 29 | `/usr/bin/rsync` |
| lock tool | `lockf` | `/usr/bin/lockf` |

The Mac half sets `PATH=/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin`, so Apple's tools win
over Homebrew's.

## On dev-mac

```
/Volumes/Work/opensquadron-ci/
  gate.lock              our lock: one gate at a time on this Mac (lockf, kept between runs)
  <name>/src/            the copy of the worktree (apps/ios, packages/vectors/out,
                         packages/contracts/{schema,fixtures}, packages/ui-tokens/{out,fonts,brand},
                         packages/decode/src/words, docs/decisions/owner.json,
                         proof/gates/js0.json)
  <name>/gate/           the Mac half, copied on every run
  <name>/gate.log        full log of the last run of <name>
  <name>/gate.first-error  lines around the first error of the last run, when it failed
  <name>/chaincore/      CHAINCORE_TEST_OUTPUT: swift.log, swift.json receipt, build/ (SwiftPM scratch)
  <name>/swiftpm/        SwiftPM cache, configuration and security folders
  <name>/derived/        Xcode derived data and cloned packages of the app build
  <name>/tmp/            TMPDIR of the run
```

- Build folders stay between runs of the same name, so builds are incremental. A ChainCore-only
  run folder takes about 190 MiB; the app build adds its derived data.
- Logs live in the run folder, never under `/tmp` on the Mac (a reboot clears it). Transport
  failures (ssh, rsync) are written on do-box to
  `~/claudes-world/tmp/opensquadron-ci/ios-gate-<name>.driver.log`.
- Lock: waits up to `OSQ_LOCK_WAIT` seconds (default 1800), then FAILs with
  `reason=lock-held` in the driver log.
- Disk: FAILs below `OSQ_MIN_FREE_GIB` (default 50) GiB free on `/Volumes/Work`.
- App scheme: the scheme named like the project, else the first one; `OSQ_IOS_SCHEME`
  overrides. The build is `xcodebuild -destination 'generic/platform=iOS Simulator'
  CODE_SIGNING_ALLOWED=NO build`; no signing identity is used.

## Running it

```
ops/dev-mac/ios-gate.sh ~/code/opensquadron-wt/<task> <task>
```

Output, exactly one line:

```
IOS-GATE PASS|FAIL chaincore=<passed>/<total> app=<OK|SKIP|FAIL> duration=<s> log=<path on the Mac>
```

`chaincore` counts XCTest cases and swift-testing tests; `0/0` means the tests did not run.
`app=SKIP` means the worktree has no `apps/ios/project.yml`. PASS needs every ChainCore test
to pass and the app to be `OK` or `SKIP`. On FAIL read the first error, not the whole log:

```
ssh dev-mac cat /Volumes/Work/opensquadron-ci/<name>/gate.first-error
```

A run folder that is no longer needed is removed by its literal path, for example
`ssh dev-mac rm -rf -- /Volumes/Work/opensquadron-ci/I-01`.

### Run application tests

Set `OSQ_IOS_APP_TESTS=1` when invoking the gate to run the app XCTest target too.
The Mac must have an iOS 26 or newer runtime for iPhone 17. Under the same lock the
gate creates one disposable simulator, runs the Debug tests without signing and
deletes that simulator on exit. It never selects a connected phone or reuses another
simulator. The summary adds `tests=passed/total failed=N skipped=N`. The gate fails
if the app test result is missing, empty or unsuccessful, including cleanup failure.
Each test run keeps its result bundle and summary under `app-tests.*/` in the run folder.
The default build checks compilation only for the app target.
