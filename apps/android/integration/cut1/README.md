# Android rehearsal • proposals and time locks

## Reproduce the offline pass

Use a clean combined checkout, the local Node workspace and the approved Android run-box. The UI tests use Android 34 with a 390 × 844 dp viewport. `MobileRehearsalTest` connects a disposable account through the app's wallet bridge, opens a squadron preview, resolves a proposal from the inbox and checks a transfer. Its navigation and transports are in-process test fixtures. No real wallet, WebView, notification service or public provider participates.

From the repository root, run each step through the local job wrapper. Set `JOB` to that wrapper and `OUT` to a new evidence directory outside the repository. Set `OSQ_NODE_WORKSPACE` only if using dependencies from another local checkout. The wording script compares the rendering code and table before using it.

```sh
set -eu
CUT=apps/android/integration
NAME="rehearsal-$(git rev-parse --short=12 HEAD)"
"$JOB" "$NAME-preflight" python3 "$CUT/cut1/rehearsal.py" "$CUT/cut1/cases.json" "$CUT/cut23/cases.json"
"$JOB" "$NAME-words" node "$CUT/cut1/hedge.mjs"
"$JOB" "$NAME" ops/run-box/android-gate.sh "$PWD" "$NAME"
```

The preflight checks named local test declarations only. The wording check compares four frozen title and line sets to the TypeScript renderer. `HedgeParityTest` uses the same instruction vectors, the native signing decoder and the app's proposal summary. Keep the fixtures unchanged during verification. The SOL and BTC short examples include full and partial closes and an amount above 2⁵³.

For package isolation evidence, append `--unsigned-release` to the gate command. The gate builds and checks an unsigned package after the debug tests pass. Both APKs stay on run-box. Pin the hashes in the generated `.log.apks` metadata. This step cannot establish device or signed release readiness.

If the gate passed, collect only the selected JUnit suites from this run. To check just the first cut, supply only `cut1/cases.json` in each command.

```sh
mkdir -p "$OUT/xml"
"$JOB" "$NAME-collect" bash -eu -o pipefail -c '
  python3 "$1/cut1/rehearsal.py" "$1/cut1/cases.json" "$1/cut23/cases.json" --files |
    rsync -a --files-from=- -e "ssh -o BatchMode=yes" \
      "run-box:opensquadron-ci/$2/src/apps/android/app/build/test-results/testDebugUnitTest/" "$3/xml/"
' sh "$CUT" "$NAME" "$OUT"
"$JOB" "$NAME-journeys" python3 "$CUT/cut1/rehearsal.py" "$CUT/cut1/cases.json" "$CUT/cut23/cases.json" \
  --reports "$OUT/xml" --output "$OUT/cases.json"
```

Keep the exact source revision, run name, gate receipt, totals, duration, SHA-256 and the generated case report together. The case report only covers named methods and checks that their suites have no failures or skips. A separate control must confirm the full gate counts. A missing report leaves the corresponding case unverified.

## Behaviors to check

* The simulated transfer is 9,007,199,254,740,993 lamports. An adverse difference of one lamport blocks approval. A voter can still reject. Each completed hold sends at most one transaction.
* Approval starts a ten-minute time lock. Execution stays unavailable at 599,999 ms. At 600,000 ms an executor may check execution. A fresh simulation, matching permissions and a second wallet handoff are still required.
* Voting to cancel does not pause execution. Read a fresh proposal on both providers at or beyond the confirmed signature slot before reporting a final outcome. A single vote in a two-vote squadron leaves the transfer executable after the time lock. Another current member can finish cancellation.
* An approved vault transaction can survive a change of settings. The current lock and cancellation threshold apply. Earlier votes of continuing members remain, even if they lost voting permission. The program discards votes of departed members on the next cancellation ballot. A stale settings transaction cannot execute.
* Recover an interrupted confirmation using its existing signature. If an archive shows an old transaction failure and another provider has pruned its history, keep the submission pending until the paired account receipts have caught up to that signature. A change in account, squadron, vault, role, time lock or approved proposal during a wallet trip must stop release. Confirm a keeper fill separately from a successful execution request.

## O-09 device checklist • open until observed

Record the device, OS, exact APK revision and hash, install channel, wallet and app versions, network, timestamp in Eastern Time, expected result, observed result and evidence identifier for each step. Keep credentials, member grants, private messages and provider URLs out of evidence. A debug build, virtual viewport or unsigned APK leaves these steps open.

1. On the designated Seeker, check installation and cold launch of the authorized candidate. Verify the account shown by the wallet, app lock on return, the selected squadron, threshold and vault. Repeat after backgrounding during an incomplete hold.
2. Under the approved rehearsal plan, check that a permitted notification opens only the matching squadron and index. Denied alerts, a removed member and stale links should disclose no proposal data. Compare the native decoded title, each line, amounts, market, limit and keeper wording to web using the same provider snapshot.
3. Use the approved disposable rehearsal setup for voting, cancellation and execution. Record the proposal status and slot before and after each action. Exercise partial and terminal cancellation on one proposal, then unlock and execution on a different proposal. Verify the hold, fee, two RPC providers, signature receipt and keeper result separately. Never retry an ambiguous submission by signing again.
4. Repeat with unavailable service data, changed wallet and interrupted confirmation. Check that account switching clears the prior vote and that the receipt recovers without resubmitting. Record the remaining server, notification, wallet, hardware and provider gaps individually.
