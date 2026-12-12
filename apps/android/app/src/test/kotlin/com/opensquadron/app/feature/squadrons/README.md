# Android access checks

Run the Android gate from this worktree with a fresh name. Use the team job wrapper when working on a shared box.

```sh
name="access-$(git rev-parse --short HEAD)-$(date +%s)"
ops/run-box/android-gate.sh "$PWD" "$name"
```

The gate runs chaincore checks, assembles the debug app and runs the app JVM tests. The gate log and result stay on the host. The five Roborazzi images stay under the named run on run-box. Fetch only the access images into an untracked review folder.

```sh
mkdir -p "$review"
rsync -a --include='*.png' --exclude='*' \
  "run-box:opensquadron-ci/$name/src/apps/android/app/build/roborazzi/access/" "$review/"
```

| Capture | What to inspect |
| --- | --- |
| `s01-360-night-seeker-scale130` | Two identical wallet labels, Seeker badge only on the system wallet, large text, target ordering |
| `s02-1280-tested` | Provider draft, latency, test result and save eligibility at tablet width |
| `s03-390-welcome` | Registered shell, first-use actions and reading order |
| `s03-390-mismatch` | Both providers must agree before an open action exists |
| `s26-320-night` | Notification scope, system permissions and short-width wrapping |

The access tests inject RPC envelopes using the committed Squads account vector. Discovery treats the primary index as hints and rechecks every candidate with both providers. These tests also cover stale contexts, mismatched bytes, invalid PDAs, cancellation, QR round trips, local history, archive and selection state. The app lock test checks that the registered first screen disappears from accessibility semantics while locked.

The suite uses a simulated wallet list and does not start a wallet session, use a camera, sign, send a message or reach a live RPC. Confirm actual wallet discovery, Android permissions, image capture and platform notification delivery separately on a device. Local alerts only compare successful refreshes of unarchived squadrons. There is no Android server login in this flow.
