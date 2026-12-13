# Approvals, time locks and cancellation

**Trying to stop a payment?** Open **Proposals**, check the squadron, vault and proposal number, and refresh the details. Use **Reject** while the proposal is active or **Vote to cancel** once it is approved. Tell the other voters which proposal to review. Check that the proposal reaches **Rejected** or **Cancelled** on chain. Signing in your wallet does not guarantee that a vote landed or that enough people voted.

## What can I do right now?

| Current state | What to check | What a member can do |
| --- | --- | --- |
| **Active** | Each action, destination, amount, mint and fee | Vote to approve or reject if eligible. |
| **Approved, still locked** | Unlock time and existing votes to cancel | Vote to cancel. Each partial vote leaves the timer running. |
| **Approved, unlocked** | Whether the proposal is still pending on chain | Vote to cancel or, with execution permission, execute. Either result can arrive first. |
| **Executed** | The resulting transactions in Activity | Review what changed. Cancellation cannot reverse a completed transaction. |
| **Rejected or cancelled** | Status and proposal number | Prepare a new proposal if the team still wants to act. |

The connected wallet needs **Vote** to vote and **Execute** to execute. In **Members**, check those permissions separately. A watch address lets you inspect the squadron without authorizing any action. See the Squads v4 rules for [voting](https://github.com/Squads-Protocol/v4/blob/main/programs/squads_multisig_program/src/instructions/proposal_vote.rs) and [execution](https://github.com/Squads-Protocol/v4/blob/main/programs/squads_multisig_program/src/instructions/vault_transaction_execute.rs).

### How many votes stop it?

Suppose a squadron has five voters and needs two approvals. Four rejections would leave only one possible approval, so the fourth rejection stops an active proposal. Once approved, two cancellation votes are enough. One cancellation vote still leaves the approved transaction executable when the lock expires.

Squads calculates the [rejection count](https://github.com/Squads-Protocol/v4/blob/main/programs/squads_multisig_program/src/state/multisig.rs) from the number of voters minus the threshold plus one. For [cancellation](https://github.com/Squads-Protocol/v4/blob/main/programs/squads_multisig_program/src/state/proposal.rs), it uses the approval threshold. If membership or the threshold changes, reopen the proposal to check the current counts.

## Can a swap skip the wait?

Squads v4 applies one time lock to the multisig. Vault transfers, swaps and app requests use the same [execution check](https://github.com/Squads-Protocol/v4/blob/main/programs/squads_multisig_program/src/instructions/vault_transaction_execute.rs). A second vault under that multisig shares the delay. Choosing an approved route or labelling a request as a hedge cannot shorten it.

The wait begins when the approval vote reaches the threshold. The chain clock determines when a member with **Execute** can act. Unlocking alone sends nothing. A swap keeps its original terms while it waits. If the quote or limits no longer make sense, review cancellation and prepare a fresh proposal.

A [spending limit](https://github.com/Squads-Protocol/v4/blob/main/programs/squads_multisig_program/src/instructions/spending_limit_use.rs) gives specific keys direct transfer authority within its rules. An empty destination list allows any destination. Review this authority separately in **Members**. A limit does not authorize arbitrary swaps or app calls.

## Before you change the wait

1. Review approved vault proposals first. Removing a member or changing a setting can leave an earlier vault approval executable. If one needs to stop, confirm its cancellation on chain before proceeding.
2. Open **Members → Propose change** and choose the time lock. Check the current and proposed wait. A [member-managed configuration change](https://github.com/Squads-Protocol/v4/blob/main/programs/squads_multisig_program/src/instructions/config_transaction_execute.rs) must itself clear the current delay. If **Members** lists a separate configuration authority, the [ordinary member change path](https://github.com/Squads-Protocol/v4/blob/main/programs/squads_multisig_program/src/instructions/config_transaction_create.rs) is unavailable.
3. Once the change executes, refresh outstanding approvals. A shorter delay can make an earlier approval executable immediately. A longer delay can push its unlock time later. An approved settings change marked stale cannot execute.

For example, imagine a two-hour delay. A payment was approved 45 minutes ago when a previously approved change takes effect. If that change shortens the delay to 30 minutes, the payment has already waited long enough. Someone with **Execute** can act as soon as the new setting applies.

The [time lock test](../../packages/testkit/test/time-lock-change.test.ts) covers both shorter and longer delays on an already approved payment.

## Can one squadron vote in another?

A squadron can give the **vault address** of another squadron the **Vote** permission. The vault casts one vote. Its individual members gain no personal voting rights in the other squadron.

In the [local Squads program test](../../packages/testkit/test/nested-vote.test.ts), a treasury needs two approvals for a payment. One person votes directly. A committee has the second vote through its vault.

1. Two committee members approve a proposal to cast that vote. Their committee waits one minute before executing it.
2. The treasury records the committee vault’s vote. This reaches the payment threshold and starts the treasury’s own two-minute wait.
3. An executor still has to carry out the treasury payment after the wait. Executing the committee vote sends no payment.

This example demonstrates the protocol in a simulator. OpenSquadron does not yet provide a dedicated flow to cast this kind of vote. Avoid arrangements where either group needs the other to reach its own threshold.

## When the result is unclear

If the wallet closes or the connection drops after you sign, check the original proposal and its Activity record before doing anything again. If providers disagree or the status is unavailable, restore the connection in **Settings** and refresh. A missing response cannot tell you whether your action landed.
