# A-04b handoff

Primary: native SmallVec/stored-message codecs, transfer proposal builders, config
execution and combined approval/execution restricted to time lock zero. A-04's
wire/vote/execute builders and A-03's generated models are present. All changes
stay inside `apps/android/chaincore/tx/create/**`.

Secondary: offline source/input preflight, bounded log wrappers, golden-vector
and refusal tests, and API/signing-boundary documentation in README.md.

Preflight and all five repository guards pass. Their logs and hashed receipts are
under `evidence/`. No npm workspace is touched. No transaction or paid API is used.

Gate 1 found a generated Address/String boundary compilation error, corrected in
the builder and test helper. Gate 2 ran 274 tests: 272 passed; the only failures
were the two SPL token multisig-authority cases selected by an overly broad test
filter. Its other transfer cases provide the direct-authority control. Production
code is unchanged since gate 2; the filter now covers the 21 supported transfer
vectors and an explicit token-multisig refusal is checked.

Final gate: `ANDROID-GATE PASS chaincore=272/272 app=OK duration=46` from
`ops/run-box/android-gate.sh /home/claude/code/opensquadron-wt/A-04b A-04b`.
The 44 owned JVM tests pass: five message vectors, eleven instruction vectors,
the remaining create-key transaction vector, 21 direct transfer vectors, and
six additional refusal/boundary tests. The preflight input hashes still match
the tested source. Acceptance is complete; no change request is needed.

`evidence/acceptance.json` SHA-256:
`604f66f32a232c36284045a60b9ba27e677faa75e83a93e4effd6c962961577f`.
It pins the complete gate log hash, owned JUnit XML hashes and case names, and
the source/input inventory. Gate attempts 1 and 2 are retained with their outcomes.

No process, shared lock, dev-mac lease or F1 pointer remains active. The run-box
gate released its process-owned shared lock on exit. No local Gradle ran.

Next executable step for downstream A-17: build the transfer locally with
`CreateBuilder`, obtain/re-read the next index from verified account bytes, then
apply the signing flow's decoding, simulation and hold-to-confirm gates. Device
signing and preservation of multisig-create partial signatures remain integration
gates outside this task. No push or remote creation is authorized.
