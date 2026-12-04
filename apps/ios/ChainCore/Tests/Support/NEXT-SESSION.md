# I-00 handoff

Primary deliverable: dependency-free ChainCore package, six area harnesses,
typed vector loader and macOS XCTest runner. Implemented within I-00's globs.

Secondary deliverable: offline source preflight and retained hashed receipts.
The preflight passes for the layout, all 17 vector JSON files (13 data sets,
250 cases), five core fixture JSON files, Bash syntax and ShellCheck.

Runtime: the iOS gate (`ops/dev-mac/ios-gate.sh`) compiles and runs the suite
on the Mac build machine (macOS 26.6.2, Swift 6.2.1, Xcode 26.1.1). The first
compiled run passed 11 of 11 XCTest methods, the five loader tests included,
with no source change: `IOS-GATE PASS chaincore=11/11 app=SKIP`.

Next owners add `Sources/<Area>` and `Sources/<Area>/Tests` and run the gate on
their worktree; on a red run, read `gate.first-error` in the run folder first.

No changes requested outside owned files. No JavaScript workspace was
touched, so the brief's npm steps are inapplicable. No transaction was sent,
no paid API was called and no toolchain was installed. Future native or
embedded core work reads G-JS0; this scaffold makes no gate claim.
