# iPhone rehearsal

Use Node 24 with the checkout's locked workspace dependencies and Python 3.12 or later. Run these commands from a clean, committed checkout. No signing credentials, RPC settings or connected phone are needed. The first command and staging run locally.

```sh
tool=apps/ios/integration/rehearse.py
short=$(git rev-parse HEAD | cut -c1-8)
out="$(mktemp -d)/rehearsal-$short"
"$tool" check
"$tool" stage "$out"
```

`check` exercises the web app's own decoder and proposal model. It checks the iPhone test inventory and API names without compiling Swift. `stage` builds a disposable tree from tracked inputs for the existing simulator gate. It inserts that web reference into one extra XCTest source in the copy and checks the registry, build scripts and target membership. No project edits, fixture edits or Release code are required. The generated `plan.json` records input hashes, the required test names and expected discovery count.

After reserving the shared iOS VM, run the repository gate against that exact staged copy with the standard job wrapper. Keep both opt-in live checks unset. The remote script holds the shared lock and removes its temporary simulator when it exits. The VM needs its normal build tools, package dependencies and simulator runtime.

```sh
unset IOS_LIVE_RPC_CHECK IOS_LIVE_CLOCK_CHECK
OSQ_IOS_APP_TESTS=1 OSQ_GATE_LOG_DIR="$out" OSQ_DEVMAC_HOST=dev-mac \
  ops/dev-mac/ios-gate.sh "$out/src" "osq-codex-rehearsal-$short" </dev/null
# Supply the one-line gate receipt and its SHA-256 from the job wrapper.
"$tool" verify "$out" "$receipt" "$sha256"
```

`verify` checks the staged bytes and the aggregate receipt against the source revision and discovery count. After a checkout change, supply `--source` followed by the full commit from the original stage. Two live endpoint checks must be skipped. The summary cannot identify individual cases. Use the result bundle on an authorized test host for case-level diagnosis.

The added tests compare the frozen vault proposal 3 title and all three warning lines, including both full addresses. That token delegation is a **read-only warning case**. Never ask anyone to approve it. A second test runs web-created compact SOL and USDC messages through both decoders and compares ordered sources, destination accounts, mints, precision, amounts, totals and setup counts. The two platforms use different headings for payment groups.

The existing SignFlow and SignResend tests exercise the payment messages with a fake wallet and paired fake endpoints. They cover held approval and execution, changes while the wallet is open, decline, invalid signatures, scope changes, interrupted return, restart, cancellation, ambiguous submission, resend and expiry. No live wallet or chain is involved. An unsigned simulator pass leaves distribution, phone handoff and on-chain approval untested. Use [the device checklist](DEVICE.md) only after a separately authorized internal release.
