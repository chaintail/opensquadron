# G-JS0 handoff

Primary deliverable: `proof/gates/js0.json` records the macOS JavaScriptCore route
decision for every F-03 Squads vector. Dependencies are the frozen Squads v1
corpus, the locked SDK/esbuild dependencies and the system JavaScriptCore
framework on `dev-mac`. The runtime is a headless Swift script; no shared GUI or
heavy lease is acquired.

Secondary deliverable: reproducible bundle construction, offline precheck,
failure-path regression tests, documentation and evidence hashing are complete.

Initial prechecks identified JSON-to-byte-array restoration, omitted argument
handling, minified BN constructor names and absent base64 globals. The supported
Node control isolated the adapter errors; the JavaScriptCore engine control
passed. The corrected bundle matches all 115 cases. Native evidence pins its
bundle, input and Swift runner hashes. Gate failure writes the native route.

Live processes: none after the documented acceptance command completes. Its
remote directory is removed in `finally`, and no lease or active pointer exists.
Blocked dependencies: none. No funds, RPC calls, keys or metered APIs are needed.

Next executable step for I-02: read `proof/gates/js0.json` and use its `status`
and `route` fields. Reproduce with the acceptance command in README.md when the
frozen corpus or bundled sources change. An iPhone/device signing pass remains
a separate downstream task.
