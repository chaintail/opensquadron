# GT-01 handoff

Primary deliverable: direct-SDK gate transaction construction and curl replay.
Secondary deliverable: consumer instructions, error checks and pinned receipts.
Both are complete. Only `tools/gate-server/**` is changed. No remote or push is
authorized.

Completed: Node 24 dependency installation; direct SDK builders; public read-only
RPC adapter; legacy approval; zero/one/two-table v0 execution; outer-only table
compression; ordered pairs; generated create-key partial signing; unsigned and
partially signed create replay; nine focused tests; six HTTP fixture cases and
eight malformed requests; six F-03 canonical vector cases plus the derived pair;
listener cleanup. See evidence/validation.json and evidence/acceptance.json.

Exact-byte acceptance passed with
`PORT=38971 node tools/gate-server/verify.mjs --vectors ../F-03/packages/vectors/out/squads/tx.json`.
The vectors were read from F-03's sibling worktree without changing them, pinned
to SHA-256 d9abcd3fdd32c0ccac7e7a25b20fa08dd2fc8c09edddcee4dcdfb894f07ee5a0.
The current branch does not own the vectors and has not copied them. Once F-03
lands, the verifier's default repository path works. The task graph lists F-01
alone as the dependency; replay acceptance also needs the F-03 artifact.

No background process, shared lease, network transaction, funds movement, paid
API call or device run remains active. HTTP verification closes its own listener.
Live public RPC access and device signing remain unchecked; G-A1/G-I0 settle
wallet compatibility, and the rehearsal gates settle on-chain acceptance.
No VM or CI lock blocks this lane. No implementation change request remains.
