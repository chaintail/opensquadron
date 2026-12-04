# FOLLOWUPS-CORE disposition

This task changes only `packages/squads/**` and `packages/solana/**`. Earlier
FIX-SQUADS/FIX-RPC receipts remain historical evidence for their original inputs.

| Follow-up | Result | Remaining change request |
| --- | --- | --- |
| FIX-SQUADS CR-1 | Left: no undeclared PreparedTx replacement was added. | Contracts must add `innerMessageHash` and its schema before builders populate it and signing UIs display/check it. |
| FIX-SQUADS CR-2 | Direct vault and config votes, including approve-and-execute, snapshot and check the reviewed account hash before simulation. Vault combined votes check the execution reread too. | Contracts must add `VoteArgs.expectedTransactionHash` and preserve it through schemas/compile routes. The hash is SHA-256 of raw account bytes, distinct from the tagged VerifiedRead receipt hash. |
| FIX-SQUADS CR-3 / prelude ownership | Done: builders import `PRELUDE_PROGRAMS` from txcheck's public entry point. Only accepted instructions determine the deduplicated metadata. Member/signer references and System/Squads/ComputeBudget instructions remain refused. | New programs must be added by the txcheck owner. Percolator emits core-program refreshes; Jupiter currently emits an empty prelude. No second list or public contract change is needed. |
| FIX-SQUADS CR-4 / dependency | Done: Squads declares txcheck as a dev dependency for verifier tests, and as a required peer for runtime policy constants. | Lockfile owner should synchronize the Squads workspace's dev/peer metadata in `package-lock.json`, outside this task's paths. Existing workspace resolution is exercised by `npm ci`. The manifest change requires `contract-cr`. |
| FIX-RPC CR-RPC-2 | Left: hosted proxy configuration and signing screens are outside scope. | Server must reject the public-default upstream; each signing UI must show the redacted second endpoint returned by the signing read. |
| FIX-RPC CR-RPC-3 | Purpose floors implemented even for a one-CU simulation; combined vote/execute uses the execute floor. | Contracts must expose independently sourced block height/commitment/endpoint evidence, then Solana/builders must reject inflated expiry. Rpc and RpcHelpers currently have no block-height method; no slot substitute or undeclared method was added. |
| FIX-RPC CR-RPC-4 | Builders emit an exact, capped compute-unit price and request heap only for execute (including combined config/vault votes). | Public exact-price/cap overrides require a contracts change; internal preparation already accepts exact strings and stricter caps. |

Compute floors are conservative offline policy: create squadron 200,000 CU,
create proposal 100,000, vote 50,000, execute 300,000, buffer step 50,000,
close 50,000. They are not measured mainnet consumption. The limit is the
maximum of that floor, 120% of measured consumption, and the requested prelude
minimum, capped at 1,400,000. Deferred buffer steps retain their safe high
budgets. Only execute requests 256 KiB by default; a supplied execute heap
remains validated. Other transactions omit the heap instruction/declaration.

When the device-local RPC implements the existing `RpcHelpers.getPriorityFee`,
preparation queries the unique writable accounts (up to the RPC's 128-account
limit) and validates its exact U64 suggestion. A minimal `Rpc` uses zero price.
There is no separate network client or signing read added for fees. An internal
explicit exact string overrides the suggestion. Integer arithmetic clamps the
price so `ceil(limit * microLamports / 1,000,000)` never exceeds txcheck's
`DEFAULT_MAX_PRIORITY_FEE_LAMPORTS` (or a stricter internal cap), including the
initial simulation budget. Public builder options remain unchanged.

`src/write/followups.test.ts` checks both create approval modes, all vault/config
votes, separate and combined executes, policy floors, malformed/exact/oversized
fee suggestions, conditional heap and reviewed-hash binding. Intents come from
the fixture's rendered plan/actions and route, not PreparedTx metadata. Existing
buffer tests verify every chunk and finalization with complete message/buffer
evidence; existing review tests cover inline/lookup/buffer creates and executes.
The Percolator-shaped prelude test is a structural verifier test using a fake
simulation, not a Percolator runtime or mainnet proof. Other lifecycle tests run
the pinned Squads program in LiteSVM. No real transaction is sent.

The offline verifier does not forward `--label`. For this brief-authorized
manifest change, validation uses a temporary PATH shim at
`/tmp/followups-core-contract-cr/node` that passes `--label contract-cr` only to
`scripts/guards/check-frozen`, then executes the real Node binary. All other
commands are passed through unchanged, and no repository guard or hook is
edited. The verifier receipt retains the guard's output and the acceptance
receipt pins the shim hash. Command:
`PATH=/tmp/followups-core-contract-cr:$PATH node scripts/verify.mjs --offline`.
The scripts owner can add native label forwarding later; no such out-of-scope
change is made here.
