# run-box: Android gate

`run-box` is the CI box (SSH alias `run-box` from do-box, user `ops`). It also runs the owner's
product CI; this repository uses only `~/opensquadron-ci` there and never touches the runner
service, its pools or another project's folders.

| file | runs on | does |
|---|---|---|
| `android-gate.sh <worktree> <name>` | do-box | rsyncs the Android sources and their inputs (including the QA-02 differential suite and corpus, `tools/proof/diff`) to `~/opensquadron-ci/<name>/src`, runs the box half, copies the log back to `~/claudes-world/tmp/opensquadron-ci/` and prints one `ANDROID-GATE PASS|FAIL chaincore=... app=... apptests=...` line |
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
- Lock: the box-wide heavy-job lock the owner's other gate chain takes (path: the
  `OSQ_GATE_LOCK` default in `android-gate-remote.sh`), held for both Gradle steps. Opened read-only (flock needs no
  write access). Waits up to `OSQ_LOCK_WAIT` seconds (default 1800), then reports
  `not-run:lock-held`.
- Disk: stops with `not-run:disk-<n>GiB` below `OSQ_MIN_FREE_GIB` (default 20) GiB free.
- Gradle runs with `--no-daemon --max-workers=2`, a 3 GiB heap and the Kotlin compiler in
  process. The default gate builds debug only. It never needs a release signing key.

## Running it

A cold run takes minutes. From an agent, launch detached and poll the result file:

```
setsid nohup ops/run-box/android-gate.sh ~/code/opensquadron-wt/<task> <task> >/dev/null 2>&1 &
ls -t ~/claudes-world/tmp/opensquadron-ci/*.result | head -1 | xargs cat
```

On FAIL read `<log>.first-error`, not the whole log.

For a packaging check, append `--unsigned-release` to the same command. This includes the
developer source set from `tools/gates/a1/debug`, keeps provisioning files and keystores out of
the copy, and uses the same lock. After a successful debug gate, it runs the CI APK checker
on debug, builds the unsigned release and checks it for debug code, fixtures and signatures.
Only log files and the two SHA-256 values in `<log>.apks` come back. No APK is exported.

# run-box: web gate

The web app's browser suites run on run-box, not on do-box (gates that need no GPU run on the CI
box). Every agent that needs a web suite should use this gate instead of running Playwright on
do-box.

```
ops/run-box/web-gate.sh <worktree> <name> [suite ...]
WEB-GATE PASS|FAIL suites=<passed>/<total> tests=<passed>/<total> failed=<names>|- duration=<s> log=<path>
```

| file | runs on | does |
|---|---|---|
| `web-gate.sh <worktree> <name> [suite ...]` | do-box | checks free disk on the box (refuses under `OSQ_MIN_FREE_GIB`, default 20 GiB), rsyncs the worktree to `~/opensquadron-ci/web-<name>/src`, runs the box half, copies the log back to `~/claudes-world/tmp/opensquadron-ci/` and prints one `WEB-GATE ...` line |
| `web-gate-remote.sh run <name> <log> [suite ...]` | run-box | takes a web gate slot, then in a CPU-capped scope: `npm ci`, the Playwright Chromium, typecheck and the suites |

- `<name>`: letters, digits and hyphens. `<suite>`: a folder name under `apps/web/src/features/`
  or `apps/web/src/panels/` (a panel named like a feature is `panel-<name>`),
  `shell-session` (the app shell, signing session and offline checks), `e2e` (the
  consolidated fixture suite, `apps/web/e2e/playwright.config.ts`), `e2e-rehearsal` (a production
  build, then the offline LiteSVM rehearsal approve, `apps/web/e2e/playwright.rehearsal.config.ts`),
  or `typecheck`.
  With no suite: typecheck plus every suite found. An unknown name fails as that suite.
- `shell-session` runs `apps/web/src/app/e2e/playwright.config.ts` once in the default gate.
  Request it alone by passing `shell-session` after the run name. It uses one worker
  and shares Connect’s Vite port lock, including across simultaneous gates.
- A suite is the folder's Playwright config (`*/tests/`, `*/e2e/` or `*/check/playwright*.config.ts`)
  and/or its node check script (`*/check/*.check.ts`, run with node; counted from its PASS/FAIL
  lines). Features that hold only `e2e/*.spec.ts` (settings, squadrons, notifications) run under
  the broad config `features/connect/e2e/playwright.config.ts`, each limited to its own folder;
  connect is limited to its own folder too (its testDir would otherwise also pick up the assets,
  hedge and sign specs). `tests=` counts executed tests; tests a spec skips for one project are
  logged, not counted. App-level checks (`src/app/*.check.ts`, `data/live/mainnet.check.ts`) are
  not run: they build, edit `src` or read mainnet.
- Copy: the whole worktree except `node_modules`, `.git`, `dist`, `build`, `.vite`, `coverage`,
  test output and `apps/android`, `apps/ios`, with `rsync --delete`: the same name replaces the
  same folder; nothing is deleted by a computed path.

## On run-box

```
~/opensquadron-ci/
  web-<name>/src/            sources of one gate; node_modules from npm ci
  web-<name>/src/.web-gate/  this run's per-suite logs, JSON reports and test output (cleared by the next rsync)
  web-<name>/gate/           the box half, copied on every run
  npm-cache/                 npm cache shared by all web gates (npm ci --prefer-offline)
  locks/web-gate-slot{1,2}.lock   at most two web gates at once (waits up to OSQ_LOCK_WAIT, default 1800 s)
  locks/web-port-<port>.lock      one dev server per suite port on the box
  logs/web-gate-<name>-<ts>.log   full logs
~/.cache/ms-playwright/chromium-<rev>, chromium_headless_shell-<rev>   installed by `playwright install chromium`
```

- Node: the box's `/usr/bin/node` (24.x); the gate stops with `not-run:node-...` otherwise.
- Browser: the Chromium of the locked Playwright version (1.65.2: Chrome for Testing 159,
  build 1255), installed in the ops user's home on first use. The box has no Google Chrome, so the
  configs that ask for one (`CHROME`, `CHROME_PATH`, `/usr/bin/google-chrome`, `channel: "chrome"`)
  get this Chromium through `CHROME` and `CHROME_PATH`; the others use Playwright's headless shell,
  as on do-box. No system package was installed.
- CPU: everything after the slot lock runs under `systemd-run --user --scope -p CPUQuota=600%`
  (`OSQ_WEB_CPUS`, default 6) and `nice 10`; at most 3 suites at once (`OSQ_WEB_PARALLEL`) and
  Playwright `--workers` at most CPUs/parallel (2), never above the config's own value.
- Vite 8 allows one dev server per source tree unless started with `--bypass-lock`; suites whose
  server lacks it run one after another in one of the three slots, the others share the rest.
- Ports are fixed per suite in the configs. Each step holds `locks/web-port-<port>.lock` and waits
  (up to 300 s) until nothing listens on the port, so two gates never share a dev server.
- Each step is killed after `OSQ_WEB_SUITE_TIMEOUT` seconds (default 900), with its process group.
- The Android gate's lock (`OSQ_GATE_LOCK`) is not taken.

## Running it

From an agent, launch detached and wait on the result file (a full run takes minutes):

```
setsid nohup ops/run-box/web-gate.sh ~/code/opensquadron-wt/<task> <task> [suite ...] >/dev/null 2>&1 &
ls -t ~/claudes-world/tmp/opensquadron-ci/web-gate-<task>-*.result | head -1 | xargs cat
```

On FAIL read `<log>.first-error`, then grep the log for `######## suite <name>`; never read the
whole log.
