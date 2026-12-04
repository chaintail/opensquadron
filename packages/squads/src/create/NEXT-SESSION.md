# SQ-06 handoff

Primary deliverable: device-local `createSquadron` builder, with the ephemeral
create signature, autonomous configuration, 900-second default time lock,
vault-0 collector, and current ProgramConfig fee and treasury. Dependency SQ-02
is present. No shared lease, server, port, external API or network transaction
is needed.

Secondary deliverable: usage documentation and hashed offline acceptance
receipts in this directory's `proof/` folder.

The first acceptance run stopped at a TypeScript parse error caused by a newline
before `satisfies`. The unchanged testkit control passed 8/8; correcting that
syntax produced 47/47 creation checks. The preserved parse and typecheck red
logs are diagnosis evidence, not outstanding failures.

Final checks: 47/47 focused creation checks, 1/1 browser-target bundle check,
224/224 Squads workspace tests, root typecheck and all repository guards passed.
Commands, counts and verified log hashes are pinned in `proof/verification.json`.
No background chain job or lease exists. The task brief forbids adding a remote
or pushing; the deliverable is the local SQ-06 commit.

The browser-target VM uses standard web base64 and crypto APIs and test-only
bundle injection for the SDK's Buffer and process dependencies. The unconfigured
SDK failed at `util`'s process reference; the unchanged native control passed
47/47. A second VM failure was isolated to the harness omitting the browser's
`atob` API, then corrected. A separate bundle CLI invocation initially used
Node to launch the native esbuild executable; direct invocation passed. Their
red receipts remain diagnostic history, not current test results.

Next executable step for the web owner: configure SDK-compatible shims in the
actual web bundle and run the wallet round trip described in
`CHANGE-REQUESTS.md`. That change is outside SQ-06 ownership. No SQ-06 code or
contract work remains.

Vector limitation: its create public key has no private key in the corpus, and
all its signature slots are zero. Exact unsigned wire equality and real partial
signature execution are separate assertions. Actual wallet-device acceptance is
the existing G-A1(d) gate, outside this task. No contract changes are needed.
