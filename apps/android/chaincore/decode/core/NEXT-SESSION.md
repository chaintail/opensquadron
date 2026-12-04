# A-05 handoff

Primary deliverable: Android signing instruction decoders and verified-table
stored-message decompilation. Dependencies are the generated contract models,
stored-account models, native PDA/address primitives and independent decode-core,
decode-jupiter and Squads message vectors, all present in this worktree.

Second deliverable: shared-table wording, adversarial tests and reproducible
acceptance receipts. All changes remain under this task's owned decode/core area.

Scarce resource: the CI box's shared Android gate lock. The gate wrapper waits in
the foreground and the existing gate script releases its flock on exit. It does
not use the dev-mac lease or any real-network transaction path.

Final gate: PASS, chaincore 463/463, app OK. Two gate invocations total; no red run.
A-05 suites: 235/235 JVM tests, including all 107 decode vectors, five stored
message vectors in both encodings, raw unknown fallback, malformed/tampered input,
shared wording snapshots and Memo UTF-8 BOM parity. No local compilation occurred.

Acceptance command: `python3 apps/android/chaincore/decode/core/check.py --gate`
invokes `ops/run-box/android-gate.sh /home/claude/code/opensquadron-wt/A-05 A-05`.
Receipt: `proof/acceptance.json`, SHA-256 `fd712b400e7dede1b78d98bb33c9ca60aa5cd589be1c810ee9dfc53e159aa859`.
The receipt pins input hashes, the external gate log and per-suite XML counts;
`proof/preflight.json` records static layout and data integrity checks.

No live processes or blocked dependencies remain. No out-of-scope change is
needed. Next executable step after integration: downstream signing-path review
and differential consumers use the decoder registry and shared vectors. The gate
proves JVM decoding and the debug app build, not device signing or venue execution.
No JavaScript workspace changed, so npm installation/tests/typecheck were skipped.
No remote or push is authorized by this brief.
