# S15 Activity, export and rent reclaim

Route `/s/:multisig/activity`. One row per executed proposal: the day and time, the title from the
wording table, the counterparty, the amount, the dollars at the time and the keeper's fill
signature. Filters by kind and by vault, a label per row kept on the device, CSV and JSON exports
that follow the filters, and a list of closed proposals whose rent can be reclaimed.

There is no S15 file in `docs/design/screens` yet. `words.ts` is the proposed "On-screen words"
section and the numeric targets are in the header of `Activity.tsx`; both move to the spec.

## Read path

Everything on the page comes through the hooks of `src/data/api`: `useSquadron`, `useProposals`,
`usePriceHistory` (one read per distinct asset) and `useSettlement` (one per keeper hedge).
`model.ts` decides every figure from the contract types. Money stays an exact decimal string and
goes through `@opensquadron/risk`; a figure the data does not carry is a dash on screen and an empty
cell in the file, never a guess. Dollars are the nearest recorded price within a day and a half of the
execution; the file names the time of that price in `usd_price_at`.

`export.ts` writes the files, oldest first: `proposal, executed_at, kind, title, counterparty,
label, vault, asset, amount, usd, usd_price_at, fill_signature`. `export.test.ts` holds the CSV of
the fixture squadron to its executed proposals row for row, with a reader that does not share code
with the writer.

## Signing path (rent reclaim)

`reclaim.ts` follows section 3.3 of the plan, on this device and over the `Rpc` contract:

1. The Multisig, Proposal and transaction accounts are read from both endpoints and compared byte
   for byte. A mismatch is "Endpoints disagree. Nothing to sign." and there is no hold.
2. The close rules of `packages/squads/src/close` are applied to what was read: executed, rejected
   and cancelled close; draft and active close once stale; an approved vault proposal does not.
   Rent goes to the multisig's rent collector, so none without one.
3. `createSquadsCloseBuilders(rpc).close` builds the transaction here.
4. `verifyPrepared` runs before the wallet opens, with an intent made from the route's multisig and
   index, the vault from the device read and the hash of the payload whose decode is on the sheet.
   Nothing in the intent comes from the prepared transaction.
5. After the hold, the wallet's bytes must carry the same message and the payer's signature before
   anything is sent. After the final rent check, verify both providers' genesis hashes and store a
   public receipt before the first broadcast. A recovered receipt is status-only and carries no wire.
6. Check the network before a recovered lookup and again before accepting terminal status. Require
   the original signature, including the nested status. A recovered success must also show closure
   on both endpoints. Remove only the exact original receipt, under the same lock as reservation.
   Failed checks and storage errors leave the signature available for another status lookup.

`ReclaimHold.tsx` is the kit's hold with its own words, until D-03 adds a reclaim verb.

## Development builds and checks

Development builds run on the local chain of the sign sheet (`fixture/local.ts`, reached from `devStack.ts` only through
`import.meta.env.DEV`), wrapped so that a close removes the accounts. `globalThis.__opensquadronActivity`
steers the data for browser checks: `delayMs`, `down`, `empty`, `noPrices`, `noCollector`.

    npm -w @opensquadron/web test
    npx playwright test -c apps/web/src/features/activity/e2e/playwright.config.ts

The browser checks cover both widths and every state; captures go to `$SHOTS`, by default
`/tmp/claude-1000/opensquadron-shots/WEB-21`.

## Change requests

- Data: `ProposalView` or a new `useActivity` hook should carry the execute signature and the
  incoming transfers, and the price at the time. Until then the only signature is the keeper's fill,
  there are no incoming rows, and the dollars come from the longest price history.
- Kit (D-03): `HoldVerb` needs a reclaim verb; a status block, a result head and a signature row are
  bridged here and in S11.
- Specs: an S15 file with the words and targets named above.
- WEB-22: the address book key and shape this screen reads are unchecked against that task.

## Reconciling payments

The regular CSV keeps one row per executed proposal. The Payments CSV lists one
row per transfer, in proposal execution order and then instruction order. It
keeps every repeated payment and any current search or vault filters. JSON also
includes a payments list whenever the selected results contain transfers.

A proposal total requires one source, one asset, matching precision and no
other balance-changing instructions. Each payment still has its exact decimal
amount and the raw integer when it can be represented exactly. SOL uses
lamports. Token transfers show the actual source and destination token accounts.
The app does not infer a wallet owner from a memo or an address book. Network
fees and account rent are separate from the amounts sent.
