# Squads write builders

`createSquadsWriteBuilders(rpc, rebuildPlan?)` returns the `createProposal`, `vote`,
and `execute` portion of the frozen `SquadsBuilders` interface. Import it from
`@opensquadron/squads`. It takes a device-local `Rpc`, returns unsigned
`PreparedTx` values, and never calls `send` or holds a signer. Other Squads areas
implement creation, config changes, and account closing.

Every account used for signing is obtained through `readVerified`, including
Multisig, Proposal, VaultTransaction, buffer availability, and lookup tables.
A mismatch, reused endpoint, wrong owner, wrong account type, or missing required
account stops preparation. Execution resolves the stored inner message with the
SDK against verified lookup-table bytes; no SDK network connection is used.
The caller must still render the decoded actions and unlock hold-to-confirm only
after its signing verification succeeds. The offline tests use two deterministic
local readers; they do not establish independence of any public RPC deployment.

## Proposal transport

Selection measures the complete v0 wire size, including all required signatures,
compute instructions, heap frame, memo, and optional approval. A fitting proposal
is inline. If necessary, supplied lookup tables compact both the stored message
and the outer transaction. Tables are never created by these builders. A message
that still does not fit uses the deployed Squads buffer instructions, up to
10,128 bytes of compact inner message. The first unused creator-scoped buffer
index is chosen. The buffer commits to SHA-256 of the complete message; final
creation consumes it, creates the active proposal, optionally approves it, and
returns the buffer rent to the creator as the program specifies.

Submit buffer steps in `sequence.step` order, confirming each before the next.
The first step is simulated. Later steps depend on accounts that do not exist
yet, so the frozen `Rpc` cannot simulate them during this single preparation
call. They use a conservative compute ceiling and a 256 KiB heap. Their budgets
are distinct so identical chunks with the same blockhash produce different
signatures. Finalization uses the maximum compute ceiling and a 256 KiB heap.
The tests execute all steps and finalization against the pinned program binary.
These deferred steps are not claimed to have passed an RPC simulation.

Before signing each step, recheck its blockhash validity and the current verified
index. An expired unsigned transaction can be recompiled with a fresh blockhash
and updated `lastValidBlockHeight`. Never reuse signatures after changing it.
If a sequence is abandoned, the creator can close its own buffer with the SDK's
`createTransactionBufferCloseInstruction`, using the buffer address from the
first transaction. Obtain that account through `readVerified` first. Do not
restart the entire sequence over a partially written buffer. A collision during
finalization requires a fresh proposal preparation; close the abandoned buffer.
The builders do not submit steps, reclaim funds, or retry signed transactions.

## Collisions and adapter dependencies

Preparation reads the current u64 index exactly, derives the next transaction
and proposal addresses, simulates, and verifies the index again. A competing
creator triggers at most three attempts. A simulation error is retried only when
a verified read proves the index changed; other errors and every mismatch stop.
The forced-collision tests create an actual competing Squads transaction in
LiteSVM, then execute the resulting proposal at index 2.

For plans containing ephemeral or transaction-derived venue accounts, pass a
`rebuildPlan(env: BuildEnv): Promise<InnerPlan>` callback to the factory. It runs
for every attempt with freshly derived transaction, vault, and ephemeral signer
addresses. It must rebuild dependent instruction data and venue PDAs, preserving
the vault index and ephemeral count. This keeps the frozen builder method
signatures intact. Without this callback, an ephemeral collision stops and asks
for a rebuilt plan; blindly substituting keys in opaque venue data is unsafe.
The caller must also supply a plan built from a current `BuildEnv` on its first
attempt. The callback can guarantee that by building the plan on every attempt.

## Voting and execution

Approve and reject use the SDK builders. Cancel uses `proposal_cancel_v2`,
including its system-program account for proposal reallocation. An
`andExecute` request requires an approve vote and a verified time lock of zero.
The combined transaction is simulated atomically, so it also requires the vote
to reach threshold and the member to have execute permission. Time-locked
approvals and later execution are separate preparations.

Execute contains compute budget, heap frame, the caller's fresh outer prelude,
then `vault_transaction_execute`. Squads and compute-budget instructions are
refused inside that prelude. The prelude programs and actual outer signers are
recorded in `PreparedTx`; vault and ephemeral PDA signatures are supplied only
by Squads CPI. The compute limit is the larger of 120% of simulated consumption
and the prelude's requested minimum, capped at 1,400,000. A failed or missing
compute measurement stops preparation. Heap requests must be 32 to 256 KiB in
1,024-byte increments. Execute simulation is never skipped.

## Verification

Run `npm -w @opensquadron/squads test -- --test-reporter=tap` and root
`npm run typecheck`. Tests use the pinned F-07 LiteSVM artifacts and compare vote
instruction bytes with independent F-03 vectors. They cover the full lifecycle,
real index collisions, ephemeral rebuilding, time locks, votes, transport
selection, exact balances, separate rent payer signatures, and signing stops.
The local wallet refreshes recent blockhashes because `testkit.advance` expires
LiteSVM's sole stored blockhash; this does not prove public-cluster expiry or
wallet behavior. No live submission or keyed API is part of this task.

## Dependency change request

The contracts owner should add `buffer: "6.0.3"` to the dependencies in
`packages/squads/package.json` and update its workspace entry in
`package-lock.json`. Both files are frozen and outside SQ-02 ownership, so they
are unchanged here. This version is already installed and pinned as an SDK
dependency. `bytes.ts` imports its browser implementation explicitly instead of
requiring a global Node Buffer in the web client. The compatibility cast bridges
its older declarations to the Node 24 byte types expected by the SDK; all byte
operations used here execute in the lifecycle tests.
