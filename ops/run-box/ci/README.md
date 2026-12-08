# run-box CI runners for this repository (GARM)

> **Public repository note.** This page records the self-hosted runners of the private development
> repository. The public repository's workflows run only on GitHub-hosted `ubuntu-latest`
> runners (`.github/actions/validate/validate-workflows.mjs` rejects self-hosted labels, secrets
> other than `GITHUB_TOKEN`, and `pull_request_target`), so fork pull requests never reach run-box.
> `runner-smoke.yml` is not part of the public repository.

GitHub Actions jobs of `chaintail/opensquadron` run on run-box, in one fresh, unprivileged Incus
container per job, made by GARM (GitHub Actions Runner Manager). The set-up copies the owner's
existing GARM runners for another repository on the same box.
GitHub-hosted runners are never used: they are blocked by billing for the organisation's private
repositories. Every `runs-on` in this repository names one of the labels below.

## Labels for `runs-on`

| use for | `runs-on` |
|---|---|
| Node, TypeScript, scripts, anything light | `[self-hosted, linux, x64, opensquadron-ci]` |
| Gradle: chaincore JVM tests, Android builds | `[self-hosted, linux, x64, opensquadron-android]` |

The runner images already contain the toolchain, so jobs have no `setup-node`, `setup-java` or
`setup-gradle` steps: Node 24, npm, Python 3, gh and git in both images; JDK 21
(`JAVA_HOME=/usr/lib/jvm/java-21-openjdk-amd64`) and the Android SDK (`platforms;android-35`,
`build-tools;35.0.0`, `ANDROID_HOME` set) in the Android image. The repository has no `gradlew`
script, so Android jobs download the Gradle distribution named in
`apps/android/gradle/wrapper/gradle-wrapper.properties` and check its sha256
(`.github/workflows/runner-smoke.yml` shows how). Release signing keys never go to run-box.

## What exists on run-box

GARM runs as `garm.service` on run-box; its API is only on the Incus bridge
(`http://10.77.0.1:9997`). Administer it as `ops` with `garm-cli` (profile `runbox`). Log in with
`garm-cli profile login -u admin -p "$(tr -d '\n' < /home/ops/garm-secrets/admin.pass)"`.

- GARM repository entity: `chaintail/opensquadron`, id `829f0292-a584-4663-a0cb-fa13d4cb5f1a`,
  credentials `chaintail` (the `claude-do-runner-manager` GitHub App, shared with the owner's other repository). No
  webhook: scale sets long-poll GitHub, so run-box needs no inbound port.
- Scale sets (the jobs' labels pick the set):

| scale set | labels | image | flavor (Incus profile) | min idle | max | bootstrap timeout |
|---|---|---|---|---|---|---|
| `osq-ci-garm` | `self-hosted, linux, x64, opensquadron-ci` | `folio-runner-20261007` | `osq-ci`: 2 CPUs of time (200ms/100ms), CPU priority 3, 4 GiB hard, pids 8192 | 0 | 4 | 15 min |
| `osq-android-garm` | `self-hosted, linux, x64, opensquadron-android` | `folio-android-runner-20261007` | `osq-android`: 2 CPUs of time, CPU priority 3, 6 GiB hard, pids 16384 | 0 | 2 | 20 min |

**Status 2026-12-04:** both scale sets exist and take jobs: `osq-ci-garm` (GARM id 12) and
`osq-android-garm` (GARM id 13), on the repository entity above. To make them again (as `ops` on
run-box; `/home/ops/osq-extra-specs.json` is a copy of the owner's existing scale set's extra specs):

```bash
R=829f0292-a584-4663-a0cb-fa13d4cb5f1a
garm-cli scaleset add --repo $R --name osq-ci-garm --provider-name incus \
  --image folio-runner-20261007 --flavor osq-ci --os-type linux --os-arch amd64 \
  --labels self-hosted,linux,x64,opensquadron-ci --max-runners 4 --min-idle-runners 0 \
  --runner-prefix osq-ci --runner-group Default --runner-install-template github_linux \
  --runner-bootstrap-timeout 15 --extra-specs-file /home/ops/osq-extra-specs.json --enabled
garm-cli scaleset add --repo $R --name osq-android-garm --provider-name incus \
  --image folio-android-runner-20261007 --flavor osq-android --os-type linux --os-arch amd64 \
  --labels self-hosted,linux,x64,opensquadron-android --max-runners 2 --min-idle-runners 0 \
  --runner-prefix osq-and --runner-group Default --runner-install-template github_linux \
  --runner-bootstrap-timeout 20 --extra-specs-file /home/ops/osq-extra-specs.json --enabled
```

Both sets use the owner's existing extra specs: `disable_updates` (no `apt upgrade` at boot; the image is
the update mechanism) and the `10-runner-guard.sh` pre-install script, which lets a job run only
when the GitHub actor is on the runner allow-list (the owner and the `claude-do` bot).

Min idle 0 means a container boots when a job arrives (about 30 to 60 seconds). CPU priority 3 is
below the other repository's sets (5 to 8), so under load the kernel favours those. Worst case memory for
this repository: 4 x 4 + 2 x 6 = 28 GiB of hard caps (caps, not reservations; the host has 32
GiB). Raise `max` only after checking the host's memory with the other repository's sets busy.

The images belong to the owner's other repository. If they are rebuilt under a new dated alias, point these sets at
it: `garm-cli scaleset update <id> --image <alias>`, then `sudo systemctl restart garm.service`.

## What every job that runs the repository checks needs

Two things the runner smoke (`.github/workflows/runner-smoke.yml`) found; `fast.yml` and
`runner-smoke.yml` carry both, and any new workflow that runs the checks or the web tests must too.

1. **Full history for the guards.** `scripts/verify.mjs` runs the guards under `scripts/guards`,
   which take a merge-base with main. The default checkout is depth 1 with no main ref, so five
   guards fail. Check out with `actions/checkout` `fetch-depth: 0` and set `GUARD_BASE:
   origin/main` on the steps that run `verify.mjs` or the guards.
2. **The lockfile's Playwright Chromium.** Web workspace tests launch Chromium through
   `@playwright/test` (1.65 in the lockfile); the runner image carries Playwright 1.63's browser.
   Run `npx playwright install chromium` after `npm ci` and before any step that runs those
   tests, as the owner's other gates on these runners do.

## Known failure modes and their fixes

1. **Jobs are taken and then nothing runs (a dead runner holds the set).** An ephemeral runner
   that finished can leave its container behind; GARM then keeps handing every job to the dead
   runner, and five minutes later the job "completes" with an empty runner name, in a loop. In
   `sudo journalctl -u garm` this shows as "new job assigned" followed by "job completed ...
   runner_name=\"\"". Fix, first: `garm-cli runner list`, then
   `garm-cli runner delete <name> --force-remove-runner` while the row is still `running` or
   `pending_delete`. Do not delete the container by hand with `incus delete` first: GARM keeps
   the row (status `deleted`) and counts it against max. If that already happened: stop
   `garm.service`, back up `/var/lib/garm/garm.db`, set `deleted_at` to now on that one row
   (`status='deleted' and deleted_at is null`) with python3's sqlite3, start the service; a new
   runner appears within seconds.

2. **Gradle dies with `pthread_create failed (EAGAIN)`, `OutOfMemoryError` or "runner lost
   communication".** That is the container's process limit, not host memory. Incus caps
   processes per container (`limits.processes`, the cgroup `pids.max`); Gradle, the Kotlin
   compiler and test workers can use thousands of threads. Check `cat /sys/fs/cgroup/pids.max`
   inside the container. Fix: `sudo incus profile set osq-android limits.processes=16384`
   (already set) and, for a running container, `sudo incus config set <container>
   limits.processes=16384`, which takes effect at once.

3. **Old runs block the queue and `gh run cancel` does not remove them.** On these self-hosted
   sets `gh run cancel <id>` answers 202 but a queued run stays queued. Use
   `gh api -X POST repos/chaintail/opensquadron/actions/runs/<id>/force-cancel`. List with a long
   limit (`gh run list --limit 80`), since short lists hide the old backlog, and look at the jobs,
   not the run status: a run reads `queued` while one of its jobs is running. Before assuming a
   stall, check whether runners are busy: `ssh run-box pgrep -af Runner.Worker`.

If no runner ever picks a job up, check `garm-cli scaleset list --repo
829f0292-a584-4663-a0cb-fa13d4cb5f1a`, `garm-cli runner list` and the GARM journal for "404" (the
App installation must include this repository) before anything else.
