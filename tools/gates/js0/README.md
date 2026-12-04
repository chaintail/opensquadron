# JavaScriptCore route gate

`proof/gates/js0.json` selects the embedded JavaScriptCore route only when every
case in the five F-03 Squads v1 files passes in Apple's JavaScriptCore on the
macOS VM. It records each case, each vector file's hash and count, bundle bytes,
bundle hash, bundle load time and vector execution time. A failed acceptance run
writes `status: fail` and `route: native-swift`, including on infrastructure failure.

From the repository root, with the locked Node 24 dependencies installed:

```sh
python3 tools/gates/js0/job.py acceptance python3 tools/gates/js0/accept.py
python3 tools/gates/js0/job.py workspace-tests npm -w @opensquadron/vectors test
python3 tools/gates/js0/job.py typecheck npm run typecheck
```

For unchanged inputs, append `--reuse-native` to reuse the existing native
receipt; its bundle, inputs and runner hashes must still match.

The acceptance command runs esbuild, executes the bundle in an isolated Node VM
with no Web or Node host APIs, tests the gate's failure paths, then transfers the
same bundle and inputs to `dev-mac`. `Runner.swift` imports the system
JavaScriptCore framework and evaluates the bundle in `JSContext`. Its separate
engine control checks BigInt and typed arrays. No native codec callback is
provided. Native SHA-256 measurements must match the local bundle, inputs and
runner. An isolated task directory is removed in `finally`; this headless Swift
script uses no GUI, simulator, heavy lease or active pointer.

`dist/core.js` and `dist/inputs.json` are reproducible local outputs. The bundle
contains no golden expected outputs. The input packet is separate. Its expected
values are compared inside JavaScriptCore, using canonical JSON for decoded
fields and exact hex for bytes. Account vectors also require complete byte
consumption and an equal reserialization. PDA vectors call the SDK derivations,
check that the resulting key is off curve, and check every skipped bump. The
approve transaction and execute transactions are rebuilt from named inputs and
local account bytes, rather than serializing the oracle's expected instructions.
Execute's restricted account adapter resolves only the supplied account and
lookup tables; all other requests throw. No endpoint or transaction submission
is used.

Coverage is 21 PDAs, 30 accounts, 53 instructions, five compact/stored messages,
and six unsigned transactions: **115/115**. This includes u64 values above the
JavaScript safe integer range, custom program IDs, UTF-8 memos, buffer builders,
zero/one/two lookup tables, loaded program IDs and ephemeral signers. The SDK is
the same independently pinned oracle used by F-03: this gate measures engine
compatibility, not an independent implementation of the protocol.

The browser bundle includes Buffer, UTF-8 and base64 support because bare
JavaScriptCore does not supply those Web/Node globals. BN detection uses its
static predicate so minification cannot change decoded integer output. The
regression suite changes an expected byte, changes a PDA bump, omits a file,
repeats a file, supplies unknown files and empties cases; each must fail.

This result decides I-02's implementation route. It does not measure an iPhone,
wallet behavior, RPC verification or transaction execution. Semantic action and
venue decoder corpora are outside this F-03 gate. Dependency legal notices remain
in esbuild's generated bundle; no external source code is copied into this task.

The wrapper retains logs and hashed receipts and emits one summary line. The
committed evidence manifest pins final receipts; use `verify.py` to check their
hashes without printing their contents.
