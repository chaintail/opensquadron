# SOL-01 handoff

Primary deliverable: the RPC client unblocks DEC-03 and signing-path consumers.
Secondary deliverable: offline coverage, public ProgramConfig smoke and pinned
validation receipts. No VM, lease, server, paid API or funded key is required.

Implementation is complete. The final package acceptance reports 49 tests with
zero failures, including altered-byte verification and no-submit validation of
confirmation options. Final root typecheck, browser bundle and read-only public
ProgramConfig smoke are recorded under proof/. Run
`node packages/solana/scripts/verify-receipts.mjs` to compare source, dependency,
log and output hashes. The verification receipt is proof/verified.json.

No background process or shared lease is owned by this task. The branch is
`task/SOL-01`; no remote or push is authorized by the task brief. There is no
funded transaction submission or signing capability in the acceptance harness.

Integration dependencies: the contracts owner adds the frozen root manifest's
`smoke:rpc` entry and shared helper method contracts, as detailed in README.md.
The direct command `node packages/solana/scripts/smoke-rpc.ts` already implements
the read-only smoke. Signing-path independent review belongs to the merge-stage
reviewers named in PLAN section 8.3. Local evidence claims no independent review.
Next executable step after this local commit: owner integration of those
contract requests and the named signing-path review.
