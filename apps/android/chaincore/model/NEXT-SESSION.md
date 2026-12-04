# F-02b handoff

Primary deliverable: deterministic JSON Schema to Kotlin generation and typed core
fixture loading. Implemented under the two owned globs. The secondary deliverable
is offline preflight, shared schema IR documentation for I-10, and prepared JVM
coverage. No remote operations or transactions were performed.

Inputs: F-02's 98 core schemas and four indexed fixture files; A-00's existing JVM
source roots, serialization dependency and GitHub-hosted chaincore job. No shared
VM lease, dev server, background process or scarce runtime slot is held.

Local execution evidence is in `evidence/`: generation, byte check, contracts
tests, root typecheck, source preflight, ownership and the unavailable npm alias.
Receipts contain commands, counts, log SHA-256 and durations. The final
`verification.json` pins the source/input hashes and verifies receipt hashes.
Kotlin compilation, JVM tests and GitHub Actions were not executed on this host.
Do not reinterpret source preflight or TypeScript tests as Kotlin runtime proof.

Blocked acceptance dependency: the frozen contracts manifest has no `codegen`
script. The change request and exact script are in
`packages/contracts/codegen/README.md`. The existing frozen-file guard requires
the integration steward's `contract-cr` label for the owned generator paths.

Next executable step on CI:

```sh
node packages/contracts/codegen/generate.mjs --check
gradle --no-daemon --console=plain --project-dir apps/android/chaincore check
```

After the manifest change, also run the exact acceptance command:

```sh
npm -w @opensquadron/contracts run codegen -- --check
```

The CI owner can add schema/codegen path triggers and the generation check as
documented in the change request. The current workflow already compiles all model
sources, includes the schema resource and runs the new fixture tests on this
change. No Gradle or Kotlin compiler may run on this machine.
