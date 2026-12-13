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

## Stopping a batch

`prepareBatchStopVote(rpc, { multisig, index, member, vote, reviewed }, options?)`
prepares one unsigned rejection or cancellation vote. Pass a device-local signing
RPC with independent endpoints and no shared display cache. The reviewed
`VerifiedRead` must contain exactly the multisig, proposal and batch accounts in
that order. Use the receipt from the proposal itself, even when a child page is
missing. Each receipt hash covers the existence byte followed by account data.
The builder rechecks all three accounts at or above the maximum reviewed slot,
simulates the vote, then checks the accounts again before returning it.

Only current voting members can reject an active, non-stale batch. A rejection
replaces the same member's prior approval. Rejection takes effect when the
number of rejections exceeds the current voter count minus the threshold.
For an approved batch, even after a governance change, cancellation requires
the current threshold. The program retains cancellation votes from members
still on the roster. Completed items remain settled and more items can run
until cancellation reaches quorum. A vote alone does not establish the result.

`proposal_cancel_v2` can charge the voter rent to grow the proposal account.
`batchCancellationNeedsResize(proposalByteLength, currentMemberCount)` uses the
full roster. A required increase causes `BatchCancellationResizeRequired`.
The instruction cannot cap rent or condition execution on a particular batch
hash. Membership, fees and progress could still change after the last read.

The caller must bind the connected human wallet and exclude known agents.
The on-chain accounts establish voting permission alone. Before handing off
to the wallet, independently compare the current state with what was shown
and run `verifyPrepared` on the exact transaction. Bind the negative action,
multisig, index, vault index and SHA-256 of the entire untagged batch account
in the signing intent. Repeat verification before sending and read the resulting
votes and batch progress from both endpoints before reporting the outcome.
This path cannot approve or execute anything and makes no claim about the safety
or availability of the individual child transactions.

## Proposal transport

Selection measures the complete v0 wire size, including all required signatures,
compute instructions, heap frame, memo, and optional approval. A fitting proposal
is inline. If necessary, supplied lookup tables compact the stored inner message. The
outer proposal.create always uses static accounts and no lookup tables. Tables are never created by these builders. A message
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
only after a verified index collision. The rebuilt plan must equal the original
reviewed plan with the old transaction and ephemeral addresses replaced by the
new ones, including raw address bytes in instruction data. The vault is unchanged
because its index must remain unchanged. Amounts, recipients, programs, flags,
lookup tables, memo and displayed actions must otherwise match exactly.
A content change throws `PlanChanged` carrying the new plan and transaction index;
no create or approval is returned. Re-render it and refresh BuildEnv before a new
request. Without a callback, an ephemeral collision stops. On the first attempt,
the supplied plan is authoritative and its signer PDAs must match the actual
transaction index.

Only the vault and this transaction's ephemeral PDAs may sign inner instructions.
Execute refuses any SDK-resolved remaining account requiring an outer signature.
The creator must also be the rent payer. Execute requires Approved status and the
approval threshold; combined approval accounts for that member's pending vote
only with time lock zero. For a positive time lock, chain time comes from both
signing endpoints: with `readClock` (the Clock rule of `@opensquadron/solana`,
earlier of two clocks that agree within bounds), otherwise from a byte-for-byte
verified Clock read. It is compared against the verified approval timestamp; a
reading outside the rule is a `SigningReadError`. `TimeLockNotReleased.releaseTime`
is an exact Unix-second string suitable for a countdown. A plan without lookup
tables makes no lookup-table read; tables that are named must pass
`signingLookupTable` (owner, layout, address and active).

Execute preludes use the fixed `PRELUDE_PROGRAMS` exported by txcheck. Programs
outside it and references to any signer or the connected member are refused.
Empty preludes still support compute/heap settings. Direct vote calls honor an `expectedTransactionHash` property when
present, but its public type and schema remain blocked by the frozen contract.
The returned PreparedTx cannot yet declare an inner message hash. See
[CHANGE-REQUESTS.md](./CHANGE-REQUESTS.md) for the exact remaining integration work.

## Voting and execution

Approve and reject use the SDK builders. Cancel uses `proposal_cancel_v2`,
including its system-program account for proposal reallocation. An
`andExecute` request requires an approve vote and a verified time lock of zero.
The combined transaction is simulated atomically, so it also requires the vote
to reach threshold and the member to have execute permission. Time-locked
approvals and later execution are separate preparations.

Execute contains compute budget, heap frame and `vault_transaction_execute`.
Nonempty preludes must use txcheck's fixed allow-list; metadata lists exactly
the accepted programs once each.
Actual outer signers are recorded in `PreparedTx`; vault and ephemeral PDA
signatures are supplied only by Squads CPI. The compute limit is the larger of 120% of simulated consumption
the purpose-specific floor and the prelude's requested minimum, capped at 1,400,000. A failed or missing
compute measurement stops preparation. Heap requests must be 32 to 256 KiB in
1,024-byte increments. Execute simulation is never skipped. Non-execute transactions omit heap
requests. Exact priority fees are bounded by txcheck's default total-fee cap.
See [FOLLOWUPS-CORE](./FOLLOWUPS-CORE.md) for the fee policy and residual
contract requests.

## Verification

Run `npm -w @opensquadron/squads test -- --test-reporter=tap` and root
`npm run typecheck`. Tests use the pinned F-07 LiteSVM artifacts and compare vote
instruction bytes with independent F-03 vectors. They cover the full lifecycle,
real index collisions, ephemeral rebuilding, time locks, votes, transport
selection, exact balances, refusal of separate rent payers, and signing stops.
The review regression suite also passes inline, lookup and buffer results through
`verifyPrepared`, and checks that unsafe requests stop before simulation.
The local wallet refreshes recent blockhashes because `testkit.advance` expires
LiteSVM's sole stored blockhash; this does not prove public-cluster expiry or
wallet behavior. No live submission or keyed API is part of this task.

## Dependencies

The frozen manifest already declares `buffer: "6.0.3"`. `bytes.ts` imports its
browser implementation explicitly instead of requiring a global Node Buffer.
The compatibility cast bridges its older declarations to the Node 24 byte types
expected by the SDK. The manifest declares the regression suite's txcheck
devDependency and the runtime policy peer dependency.
