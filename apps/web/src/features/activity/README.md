# S15 Activity, export and rent reclaim

Route `/s/:multisig/activity`. One row per executed proposal: the day and time, the title from the
wording table, the counterparty, the amount, the dollars at the time and the keeper's fill
signature. Filters by kind and by vault, a label per row kept on the device, CSV and JSON exports
that follow the filters, and a list of closed proposals whose rent can be reclaimed.

There is no S15 file in `docs/design/screens` yet. `words.ts` is the proposed "On-screen words"
section and the numeric targets are in the header of `Activity.tsx`; both move to the spec.

## Read path

Proposal rows use the hooks of `src/data/api`, including `useSquadron`, `useProposals`,
`usePriceHistory` (one read per distinct asset) and `useSettlement` (one per keeper hedge).
`model.ts` decides every figure from the contract types. Money stays an exact decimal string and
goes through `@opensquadron/risk`; a figure the data does not carry is a dash on screen and an empty
cell in the file, never a guess. Dollars are the nearest recorded price within a day and a half of the
execution; the file names the time of that price in `usd_price_at`.

`export.ts` writes the files, oldest first: `proposal, executed_at, kind, title, counterparty,
label, vault, asset, amount, usd, usd_price_at, fill_signature`. `export.test.ts` holds the CSV of
the fixture squadron to its executed proposals row for row, with a reader that does not share code
with the writer.

## Proposals with multiple actions

A row still represents one executed proposal. Expand **View actions in order** to read
terms in decoded order. For example, a SOL order with 5 USDC of collateral
and a BTC order with 7.000001 USDC remain separate. Searching for either
market finds that row. Mixed categories use `kind=other` and match the filter
for each included category. Proposal execution does not establish a fill,
settlement, fee, realized profit or net vault movement.

The regular and range reports append `action_details` when at least one
executed proposal has multiple substantive actions or a transfer list
without a verified principal total. Both CSV files carry a JSON array
encoded in one cell. In regular JSON the same column contains the same JSON
text as in CSV. In range JSON the field is an array. Other rows in those
files have a blank cell or JSON null. Files without detailed rows keep
their original columns. The separate Payments CSV is unchanged.

Each entry has a one-based string `position` in the decoded action list and
a `kind`. A position order identifies the venue, market, side and account.
`notional_usd`, `size_base` and `limit_price` are order terms. The `settle`
field describes the requested settlement mode. `collateral` is a separate
token quantity. Swaps keep `input` and `minimum_output` apart. Amounts are
decimal strings with `mint`, `asset`, `decimals` and an exact integer
`raw_amount` where representable. Missing or unverified terms use null.
Setup, budget and memo markers preserve order without including memo text.
Unknown programs can be identified by their address. The detail array
never includes raw instructions or private labels, even on a named export.

For composites, the primary amount, asset, historical dollar value, price
time and fill signature stay blank unless supported independently. The
verified transfer total rules below still apply. For a Phoenix conversion
followed by a matching collateral deposit, the stored message must confirm
the canonical sequence, vault, trader, amount and any linked order. The
same principal then appears once in the amount column. The two detail
entries have `stage` values of `conversion` and `deposit`. Adding these
would double-count the same money. This interpretation uses existing
proposal evidence without fetching any additional transaction or price.

## Choosing what to share

Downloads leave local names out by default. Amounts, public keys and on-chain
details remain visible. A payment row uses the verified destination address.
A proposal can list several destinations. Vaults use their numbers and the
optional label is empty in CSV or null in JSON.

Select **Include local labels** for private accounting. The Activity files can
then include a saved contact or member nickname, a vault name and an Activity
note. **Include labels in payments** adds notes and vault names to the
Payments CSV. **Export a range** offers those fields after the interval
is checked. No choice is saved. Review it again after a filter, label or account
change, a new check, or leaving Activity. Changing it makes no network
requests. Searching by a private label can still narrow the results even
though the search text stays on the device.

If a range fails because the squadron has changed, **Refresh squadron**
checks the group for this sheet only and keeps the selected numbers. Review
the latest proposal number and approval threshold, then choose **Check again**
to verify the interval. The refresh cannot start a full history read or enable a
download. Closing the sheet discards its group observation.

## Vault transfers

Choose **Vault transfers** to inspect one account outside the proposal list. The vault filter
also applies here. Token accounts load only on request, through `useAccountBalances` for that
vault. Each option needs its own paired account evidence. Its slot describes that observation
and cannot establish who held the account at the time of a payment.

Paste one transaction signature or choose **Latest 3**. Both paths verify the configured
providers' network and request finalized history. [Recent references](https://solana.com/developers/docs/rpc/http/getsignaturesforaddress)
can include failed calls or unrelated activity. Each one needs its own paired
[transaction read](https://solana.com/developers/docs/rpc/http/gettransaction). The inspector
keeps the prior observation separate during refresh and stops after a provider outage or limit.

A **net change** compares the account's recorded balances before and after a successful transaction.
Both providers must agree on both values, including for transactions with inner instructions or
loaded addresses. The [transaction metadata](https://solana.com/developers/docs/rpc/json-structures)
must contain aligned lamport arrays for SOL or matching rows for the token account, owner, mint,
program and decimals. A missing row, including on a first payment to a new account, leaves the change
unknown. No zero is inferred. These figures describe one account and do not establish the sender,
purpose, fee or payment status.

An **instruction amount** requires a successful transaction with explicit empty inner history, static keys,
one signing payer and one direct [SOL transfer](https://docs.rs/solana-system-interface/latest/src/solana_system_interface/instruction.rs.html)
or [checked token transfer](https://solana.com/developers/docs/tokens/basics/transfer-tokens).
The checked token mint, precision and program must match the selected account. An instruction
amount cannot establish net proceeds or fees. A vault transfer executed through an inner
instruction, including via a Squads proposal, stays unclassified.

Pasted signatures go only in POST bodies to the configured pair. Their explorer link opens
the selected account. Recent references link to individual transactions after the paired read.
Closing clears this view. It has no signing controls, automatic history scans or exports.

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
