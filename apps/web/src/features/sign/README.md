# S11 sign flows

Design intent: one sheet, states in place. Phone sheet from the bottom at most 0.52 of an 844 px
screen in its ready state, desktop a 520 px dialog. The hold is the only filled control: 52 px tall,
full width, 1100 ms (2400 ms for reject and acknowledged warnings), fill drawn every frame. Summary at
most 2 lines at 390 px. The key line sits under the hold. Settlement is three step rows that update
in place every 2 s.

## Signing path

1. `engine.read` reads the multisig, proposal and transaction accounts from both endpoints and
   compares them byte for byte. If they disagree, the sheet shows "Endpoints disagree. Nothing to
   sign." and no hold.
2. `model.blockFor` decides whether this key can take the action now. Execute waits for the time
   lock on the chain clock. Approve and execute is offered only when the time lock is 0 and this
   approval is the last one needed.
3. `engine.prepare` builds the transaction on this device with the Squads builders. If the execute
   simulation fails, the sheet shows "Execute check failed. Nothing to sign."
4. `intent.checkBeforeWallet` runs `verifyPrepared` with an intent made only from what the sheet
   showed: the action, the route's multisig and index, the vault from the read, and the SHA-256 of
   the payload whose decode is on screen. If it refuses, the sheet shows the reason and nothing goes
   to the wallet.
5. When the hold completes, a build older than 20 s is read, built and checked again. A wallet that
   cannot sign without sending (`solana:signTransaction`) is refused. Before anything is sent, the
   bytes the wallet returns must parse canonically, carry the exact cleared message and fee payer,
   and pass RFC 8032 Ed25519 verification against the connected member key.
6. Once a verified signature exists, the sheet enters `sending` before broadcast and locks the
   action in a process-local pending store. Ambiguous broadcast errors, timeouts, or closing the
   sheet never produce "Not sent" and never allow a second wallet request until signature status
   from both endpoints decides the transaction.

## Data

The page's strip and actions use the `apps/web` data hooks. Development builds run on
`fixture/`: a local chain over the fixture squadron at its derived address, with a data source that
follows it. Release builds run `live.ts` on the two endpoints from Settings. The local modules load
only through `import.meta.env.DEV`.

An instruction no decoder words, including a venue operation the venue leaves raw, carries
`UNKNOWN_PROGRAM` and shows raw on the sheet: its program, every account with its signer and
writable bits, and all its data. Any proposal with an unknown instruction (or an unverified config
spending-limit baseline, shown as "Effect unknown") hard-blocks approve, approve-and-execute and
execute with no acknowledgement path; reject and cancel remain available.

## Stored Jupiter swaps

Before showing a Jupiter swap as a single action, the live decoder resolves the stored lookup tables
and verifies the full message against G-S1. This includes the vault signer, setup, optional SOL wrap,
route, mints, allowed pool accounts and any close back to the vault. A failed decode leaves the raw
instructions visible. Reject and cancel remain available.

A positive action simulates the stored vault message with the member as payer. The signing flow
rebuilds the proposed vote or execution before opening the wallet. On both sides of the prompt it
checks the current squadron and vault, simulates the unsigned transaction, verifies blockhash
expiry and both genesis hashes, and rechecks the active policy and market readings. Only the locally
verified signed bytes reach the broadcaster. Storage failure before the first send discards the
unsent swap signature and requires a fresh review. Sent transactions keep the normal recovery flow.

The offline tests use paired answers from one local bank and a test member. The browser checks the
approval flow with an injected wallet. Node checks also cover combined approval and execution, stored
legacy routes, both SOL directions, lookup tables, changed terms and interrupted wallet responses.
These are local protocol and UI checks. They cannot establish live pool availability or settlement.

## Acceptance

From `apps/web`:

    npx playwright test -c src/features/sign/e2e/playwright.config.ts

The checks inject a wallet-standard test wallet backed by an ephemeral Ed25519 keypair kept in Node.
They walk approve, the 600 s countdown, execute, and the filled, refunded and failed settlements,
plus endpoint disagreement, unknown-instruction hard refusal, and sign-only/Ed25519 wallet checks.
Captures go to `$SHOTS`, by default `/tmp/claude-1000/opensquadron-shots/WEB-07`.

## Cancellation and vote receipts

Only a member with Vote can add a cancellation vote. Squads keeps earlier votes from members who remain in the squadron, even if their permissions changed. It removes votes from former members on the next ballot. Execution remains possible after the lock unless the proposal has reached its cancellation threshold.

The sheet rechecks a rejection or cancellation after the wallet and again if a storage failure delays sending. It discards the response when it cannot verify the reviewed membership and votes. A confirmed signature proves a vote landed. Only the refreshed proposal account can establish that the proposal reached a terminal status.

### Batch stop votes

A human voter may reject an active batch or vote to cancel the rest of an approved batch. Each
action affects the whole proposal. A rejection can replace the same member’s earlier approval.
The sheet displays the number of executed items and the remaining vote requirement. Cancellation
cannot reverse completed items. More items can execute before enough voters cancel.

The sheet reads the multisig, proposal and batch from two independent endpoints. The voter reviews
the batch header, including its full vault and progress. The intent hashes the entire stored batch.
The prepared transaction must contain a single rejection or cancellation vote, plus only permitted
compute settings. Item approval, batch execution and arbitrary child instructions are unavailable.
A progress change during review requires a new hold. A change during wallet handoff discards the
signed response. If the vote currently needs a larger proposal account, the sheet stops. On-chain
membership changes after the final read can still affect the fee payer’s rent cost.

## Live check

`live-check.ts` runs the same path on mainnet for one proposal and stops before the wallet. Its
header lists the environment it reads. It has not been run here, because no endpoint keys are
available.

## Reviewing more than one transfer

Each instruction keeps its own destination and exact amount. A token account is
not proof of the owner's address. The signing sheet totals only transfers of the
same asset with consistent precision and a single source. Rent is separate.
It highlights repeated destinations and leaves mixed payments uncombined.

The app reads the proposal again after a wallet returns and before broadcasting
a signature kept in memory after a storage error. A change to the reviewed bytes,
the signer's eligibility or the relevant vote requires a fresh review. The
two-payment cases in the browser suite use local account bytes and a temporary
test wallet. They never send a transaction to a public cluster.

## Reviewing checked Token-2022 payments

The signing device reads the selected vault, stored instructions, token accounts
and mint from two providers. It verifies the transfer authority, raw amount,
decimals, mint and program, and shows the recipient account and its owner
separately. A new associated account is tied to its setup instruction. The
[ImmutableOwner extension](https://solana.com/developers/docs/tokens/extensions/immutable-owner)
is accepted only as the sole extension on a canonical associated account.
Existing plain token accounts may have a different address. Their owner can
change. The signer checks both account images again before wallet approval and
after the wallet returns. A change to the terms stops the transaction. An
unsupported layout keeps the raw instructions available for rejection or
cancellation.

The offline Token-2022 tests replay the compact message from the import
proposal builder on a second member’s signing engine. They use locally packed
SPL account bytes, simulated balances and a temporary wallet. No real funds or
live provider replies participate.

## Phone review

The phone review opens as a compact sheet in portrait. Expand review gives
the details more room, with warnings, amounts and individual actions in the
same scroll region. The hold control and member stay in reach as you scroll.
In landscape the whole sheet scrolls to make room for shorter screens.
