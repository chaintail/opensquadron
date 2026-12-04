# A-04 handoff

Primary deliverable: native approve, reject, cancel-v2 and v0 vault execute, with
zero/one/two-table and ephemeral-signer coverage, a wire encoder and compute-budget
instructions. Dependencies A-00 and F-03 are present. The code and vector tests
are ready for the existing hosted chaincore job. All changes are inside A-04's
three ownership globs. No change request, remote or push is required.

Secondary deliverable: offline source/input checks and hashed receipts under
`tx/wire/evidence`. Local source checks pass; the source preflight log SHA-256 is
`761f7b81032d529d2f46fb1f79f48fb24c99acaa7d264747c9e34528d279488c`.
`source-inputs.json` records hashes of the Kotlin files and selected immutable
vectors, not native runtime results.

All five repository guards pass with `scripts/guards/all --task A-04`.
`evidence/repository-guards.log` SHA-256 is
`8dec56aa4eff9b78d31d340a2dd23425f6c7478de829f8db8574d231a619fc96`.
The staged whitespace check passes; `evidence/diff-check.log` SHA-256 is
`e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`.

Critical path: CI must compile and run the tests before A-10 can treat byte equality
as established. No Kotlin compilation or Gradle invocation is permitted here.
There is no running background process, resource lease or live-chain operation.
No JS workspace is touched, so npm installation, tests and typecheck do not apply.

Next executable step: on the hosted CI box with Temurin 17 and Gradle 8.12.1, run
the two wrapped commands in `README.md`. Check the named dynamic tests for the
15 instruction cases, 5 builder transactions, 6 wire transactions and 14 PDAs.
Then inspect any failing case by name before making a coherent correction.
Retain JUnit XML and receipts. Byte-equality acceptance and gate G-K1 remain open
until that run passes. A clean source check is not a compilation or wallet pass.
