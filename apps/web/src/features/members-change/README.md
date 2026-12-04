# S12 changes: propose a change to members and settings

Design intent: a signer who wants to change who holds power reads one plain page. What to change sits
in the top 0.26 of the window; every control is at least 48 px high; the create button is 52 px, full
width; at 1280 px the form takes 58% and the reading 42%, at 390 px one column, never a sideways scroll
down to 320 px. Each action reads Before then After on two lines. A removal shows two counts first:
the spending limits that name the key (removed in the same proposal) and the approved proposals that
stay approved.

Reached from Members ("Propose change", change request below) at `/s/:multisig/members/change`.

## What it makes

One config proposal per change: add member, remove member, change threshold, set time lock, set rent
collector. Removing a member also carries one `RemoveSpendingLimit` per limit that still names the key,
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
   unlocks; the wallet returns the same message or nothing is sent.

## Data

Names, proposals and the slot line come from the data hooks (read path). The squadron and its limits
that the proposal is built from come from the device (signing path). Development builds read an
in-memory chain (`dev/chain.ts`) loaded only behind `import.meta.env.DEV`.

## Checks

    npm -w @opensquadron/web test                                  # node: model, borsh, engine
    npx playwright test -c apps/web/src/features/members-change/tests/playwright.config.ts

The browser suite runs on the CI machine: `ops/run-box/web-gate.sh <worktree> WEB-20b members-change`.

## Change requests

- `apps/web/src/features/members/Members.tsx`: a "Propose change" link to `/s/:multisig/members/change`
  (S12 spec: "Propose change" on this screen).
- `docs/design/screens/cut1/S12-members.md`: adopt the words of `words.ts` (the change flow lists none).
- Kit: a `create` verb for `HoldToConfirm` (this screen reuses `../send/HoldCreate.tsx` until then).
- Not checked: live mainnet behaviour of `createConfigProposal` in a browser bundle (the Buffer
  requirement is bridged by `runtime.ts`), and a hardware wallet signing a config transaction. The
  settling tests are the live check of `packages/squads/src/config` and a device pass.
