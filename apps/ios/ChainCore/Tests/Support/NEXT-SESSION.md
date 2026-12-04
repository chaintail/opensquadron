# I-00 handoff

Primary deliverable: dependency-free ChainCore package, six area harnesses,
typed vector loader and macOS XCTest runner. Implemented within I-00's globs.

Secondary deliverable: offline source preflight and retained hashed receipts.
The preflight passes for the layout, all 17 vector JSON files (13 data sets,
250 cases), five core fixture JSON files, Bash syntax and ShellCheck.

Critical dependency: a macOS VM checkout with Swift tools 5.9+ and Python 3.
The VM's identity and toolchain are not available to this task. Nothing was
compiled here and no runtime acceptance is claimed. No VM or shared lease
was acquired; no job, lock or background process remains active.

Next executable steps on that VM, from the repository root:

```sh
python3 apps/ios/ChainCore/Tests/Support/check.py preflight
apps/ios/ci/test.sh
```

The script runs `swift test`; the initial unfiltered suite should discover
11 XCTest methods, including five loader tests. Its one-line result names
the log and hashed JSON receipt. Retain those as the acceptance instrument.
On a red runtime, diagnose the first error with a frozen driver/control
before another build. Source checks do not settle Swift compilation.

No changes requested outside owned files. No JavaScript workspace was
touched, so the brief's npm steps are inapplicable. No transaction was sent,
no paid API was called and no toolchain was installed. Future native or
embedded core work reads G-JS0; this scaffold makes no gate claim.
