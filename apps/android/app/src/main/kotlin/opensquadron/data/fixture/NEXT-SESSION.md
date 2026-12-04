# A-23a handoff

Primary deliverable: the five typed read repository interfaces and asset-backed fixture graph.
All core fixtures pass through generated contract validation; app features receive interfaces
through `DataRepositories`. No signing, network calls, server compilation or user keys enter
this graph.

Second deliverable: standalone JVM acceptance suite, source preflight, supplementary exact
read projections, and the explicit build/screen integration request in `README.md`.

Critical path: A-01 must wire the generated chaincore dependency and debug source/asset
sets; A-07 must render the successful squadron rows. These files are outside A-23a ownership.
The standard Android gate does not run this task's repository suite. The standalone build is
ready for an additional CI invocation; see `README.md` for the command.

The scarce resource is the run-box shared Android gate lock. Both this task's standard gate
and its standalone repository test job use `/var/lib/folio-gate/gate-chain.lock`; process exit
releases it. No dev-mac lease, F1 pointer, real transaction or paid API is used.

Standard gate: chaincore 228/228, app FAIL at unresolved `opensquadron.chaincore` because the
app has no chaincore dependency. See `evidence/android-gate.json`, which pins the full log
hash and first-error path. Do not rerun this unchanged gate until the build owner supplies
the dependency and source-set wiring. There is no pending local Gradle process: none ran
on this host.

Standalone JVM suite: PASS 8/8 on run-box. `evidence/repositories.json` pins the full log
hash; `evidence/repositories.log.gz` preserves that log without copying it into chat. No live
process remains and the shared lock was released when the test job exited.

Next executable step: the owners apply the requested integration changes, run the standalone
suite and the standard gate, then verify that the debug squadron feature actually renders
the row. A built APK alone does not prove a visible squadron list.
