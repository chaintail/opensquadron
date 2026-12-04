# A-02 handoff

Primary: native RPC implementation and offline source/input inspection. JVM
acceptance remains UNVERIFIED because this host must not compile or run Gradle.
Secondary: HTTP tests, PDA vector tests and CI commands are prepared in this area.

Critical path: CI-box Gradle execution with the owned `rpc/ci.init.gradle.kts`
script supplies MockWebServer. A-00 must declare that test dependency or update
its workflow before the standard chaincore CI entry point can compile these tests.
The exact commands and three change requests are in README.md. F-02b models are
absent; JSON is the contract boundary until the generated models arrive.

No live process, port, shared lease, API key or remote operation exists. No
transaction was sent. Only paths under apps/android/chaincore/rpc were edited.
No device, runtime, signing or G-K1 pass is claimed. Cross-model signing-path
review and QA-03b remain integration gates.

Next executable step: run the first CI test command in README.md on the CI box,
then the coherent chaincore check. On a red runtime, diagnose that failure before
changing or packaging again. Read only the first error and its nearby log lines.
