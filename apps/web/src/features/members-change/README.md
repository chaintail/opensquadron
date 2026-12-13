# Propose a change to members and settings

The client compares the current rule with the proposal before asking the wallet to sign.
Open Members, then Propose change at `/s/:multisig/members/change`. The link under
“Can I skip the wait or cancel?” selects `?edit=timelock` directly.

The kind picker starts in the top quarter of the window. Controls are at least 48 pixels high,
the full-width create button is 52 pixels high, and the desktop form uses 58% of the space.
At phone width, the two columns stack and stay within the screen down to 320 pixels.

## Reading the preview

For a vault proposal, Squads evaluates the current time lock against the timestamp of
approval. The earlier wait still applies to the settings change itself, so an item already
approved when that change is proposed can finish waiting before the new rule takes effect.
Approvals during the change's own wait can unlock sooner. A longer wait can delay an
unexecuted item again. The preview links directly to the recorded proposal and its
cancellation details.

The change page uses `proposals/timing.ts` to check recorded times and count cancellation
votes from current members. Missing history limits the comparison to the known items.
Expired or inconsistent settings suppress the schedule. Only approved vault proposals are
timed here. Settings proposals and batches follow separate review rules. On the signing
sheet, the summary comes from the validated actions and pre-change state. No projection
feeds the builder or execution checks.

## What it makes

A proposal adds or removes a member or changes the threshold, time lock or rent collector. Removing a member also carries one `RemoveSpendingLimit` per limit that still names the key,
as `createSquadsConfigBuilders` does; the screen lists them first and the intent hashes them.

## Signing path (PLAN 3.3)

1. `engine.readState` reads the Multisig from both endpoints and every spending limit from the same two
   endpoints, one reader each; any difference is `EndpointMismatchError`, a Stop with no way past it.
2. The person sees the actions and their before and after, worded by `decode` (`describeConfigActions`).
3. `engine.prepareCreate` reads again; if the cleanup it needs is not the list shown, nothing is built.
   The builder makes the transaction on this device.
4. `verifyPrepared` runs with an intent made from what was shown: the route's multisig, the next index
   from the fresh read, `config.create` or `config.createAndApprove`, and the SHA-256 of the Borsh
   `Vec<ConfigAction>` of the shown actions (`borsh.ts`). Nothing in the intent comes from the prepared
   transaction.
5. The actions are decoded again from the checked bytes and must equal the shown list. Then the hold
   unlocks. The reply must carry the original message and the connected payer’s valid Ed25519 signature.
6. Before broadcast, the app rechecks live permissions and fees, confirms both RPC networks and
   reserves a public receipt for the selected network, squadron and creator. Only the signature,
   proposal index and last valid block height survive a reload. Other configuration screens share
   this receipt. Open Propose change in Members to recover an interrupted request.
7. A status check never opens the wallet or resubmits bytes. Both providers must match the
   selected network before the lookup and again before a terminal result clears that exact receipt.
   A provider change, lost storage or uncertain confirmation keeps the change pending.

## Data

Names, proposals and the slot line come from the data hooks (read path). The squadron and its limits
that the proposal is built from come from the device (signing path). Development builds read an
in-memory chain (`dev/chain.ts`) loaded only behind `import.meta.env.DEV`.

## Checks

    node --test apps/web/src/features/members-change/*.test.ts
    npx playwright test -c apps/web/src/features/members-change/tests/playwright.config.ts --workers=1

The browser suite runs on the CI machine: `ops/run-box/web-gate.sh <worktree> WEB-20b members-change`.

## Change requests

- `docs/design/screens/cut1/S12-members.md`: adopt the words of `words.ts` (the change flow lists none).
- Kit: a `create` verb for `HoldToConfirm` (this screen reuses `../send/HoldCreate.tsx` until then).
- Not checked: live mainnet behaviour of `createConfigProposal` in a browser bundle (the Buffer
  requirement is bridged by `runtime.ts`), and a hardware wallet signing a config transaction. The
  settling tests are the live check of `packages/squads/src/config` and a device pass.
