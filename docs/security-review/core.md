# Core signing path review

## Scope and method

The review covered the signing path of the web app and the shared TypeScript core: `packages/solana`, `packages/squads`, `packages/txcheck`, `packages/decode`, `packages/venue-jupiter`, and the web screens that build or sign a transaction (`apps/web/src/features/sign`, `send`, `hedge`, `positions`, `proposals`, `apps/web/src/data/live`, `apps/web/src/app/settings.ts`). Review baseline: `main` at `0a60c5e`. Locations below are relative to the repository root.

Method:

1. An independent reviewer read the code and wrote one failing regression test per finding: 21 defect tests in 4 files (`squads-solana-defects.review.test.ts`, `positions-close-defects.review.test.ts`, `sign-proposals-defects.review.test.ts`, `send-hedge-jupiter-defects.review.test.ts`) and 3 passing tests of paths found sound (`sound.review.test.ts`). Several of them run on the in-process chain harness (LiteSVM) or on the pinned mainnet Jupiter recording. They are kept outside the repository; for each finding the fix round names a repository test, listed below.
2. A fix round answered all 16 findings. It reported `npm run typecheck` exit 0, root `npm test` 1631 pass and 0 fail, `node scripts/verify.mjs --offline` 10/10, and the sign browser suite 28/28 (phone and desktop). These figures are the fix round's, not reproduced here.
3. A second independent reviewer re-reviewed the fixes at `49a04f5` against `main` at `11f2cc2` (79 changed files). It ran the adapted original tests (24 of 24 pass, including the 3 sound tests), the 15 changed repository test files (154 of 154 pass) and the existing Solana RPC and `txcheck` regression tests (115 of 115 pass). It gave a verdict per finding and raised 4 new findings, R1 to R4, each with a failing probe (0 of 4 passed before the fix).
4. A second fix round fixed R1 to R4; it closes at `7cec062`. No reviewer re-reviewed that round.
5. For this report each fix was traced to the code on this branch. Every repository path below exists, and each fix named below was found in the file named.

The web signing path had two later reviews after this one; they are summarised in [web-sign-followup.md](web-sign-followup.md) and not repeated here.

## Findings

| Id | Severity | Title | Status |
|---|---|---|---|
| BLOCKER-1 | Block | An empty lookup-table list makes a verified read of zero accounts, which throws | Fixed |
| BLOCKER-2 | Block | Position close skips the transaction check and the wallet output check | Fixed |
| BLOCKER-3 | Block | The Clock sysvar is compared byte for byte across two endpoints | Fixed |
| BLOCKER-4 | Block | The sign sheet hides actions, warnings and the impact of config proposals | Fixed (residuals R2 and R4 fixed in the second fix round) |
| HIGH-1 | High | Send shows one recipient and builds the transfer for another | Fixed |
| HIGH-2 | High | Lookup tables read for signing are not validated | Fixed |
| HIGH-3 | High | A refreshed read opens the wallet without showing what changed | Fixed |
| HIGH-4 | High | The sign decoder has no token context; token names and exact amounts are lost | Fixed |
| HIGH-5 | High | Hedge notional has more than 6 decimal places and the venue refuses it | Fixed |
| HIGH-6 | High | The Jupiter quote rounds the limit price outside the band the builder accepts | Fixed |
| MEDIUM-1 | Medium | Proposal detail Raw view decodes the stored message with the wrong encoding | Fixed |
| MEDIUM-2 | Medium | Execute is never enabled on a live approved proposal | Fixed (regression R3 fixed in the second fix round) |
| MEDIUM-3 | Medium | Refusals hidden in hedge, endpoint mismatch misreported in send, a prepare race, blockhash expiry ignored | Fixed |
| MEDIUM-4 | Medium | Execute gets no spending-limit readers for config proposals and no venue prelude | Fixed (residual R1 fixed in the second fix round) |
| LOW-1 | Low | A long Jupiter request is decoded without checking its collateral mint | Fixed |
| LOW-2 | Low | Settings accepts endpoint pairs the signing read later refuses | Fixed |
| R1 | Medium | The prelude selector misses Percolator matcher actions decoded as unknown | Fixed, not re-reviewed |
| R2 | High | Unknown actions returned by a venue decoder carry no `UNKNOWN_PROGRAM` flag | Fixed, not re-reviewed |
| R3 | Medium | The execute check never runs again after a transient locked or failed result | Fixed, not re-reviewed |
| R4 | Medium | The sign sheet omits the accounts of an unknown instruction | Fixed, not re-reviewed |

20 findings: 4 Block, 7 High, 7 Medium, 2 Low. The first review raised 16; the re-review raised R1 to R4.

## BLOCKER-1: an empty lookup-table list makes a verified read of zero accounts

**Concrete case.** `SolanaRpc.readVerified([])` throws `Verification requires accounts`. The Squads write builders called `lookupTables(rpc, addresses)` for create, execute-instruction and execute even when the plan had no lookup tables, so every live SOL or SPL transfer proposal, Jupiter hedge proposal, Jupiter close proposal and vault execute without lookup tables threw before reaching the transaction check or the wallet. The sign screen avoided it only through a local workaround that answered empty reads. The package tests missed it because their test double for `readVerified` accepted an empty list. Regression: BLOCKER-1 in `squads-solana-defects.review.test.ts`.

**Fix.** `lookupTables` in `packages/squads/src/write/wire.ts` returns `[]` before any read when the list is empty; the workaround is gone from `apps/web/src/features/sign/live.ts`. Tests: `packages/squads/src/write/signing-reads.test.ts` (the two BLOCKER-1 tests), `packages/decode/src/simulate/simulate.test.ts` (a memo-only proposal simulates without an empty verified read).

**Re-review.** Fixed correctly. Creation and execution without lookup tables pass with the real two-endpoint client, and simulation skips no non-empty comparison.

## BLOCKER-2: position close skips the transaction check and the wallet output check

**Concrete case.** The close path (`apps/web/src/features/positions/livePort.ts`, `close.ts`, `Positions.tsx`):

1. never called `verifyPrepared`; it compared only builder metadata (`prepared.feePayer`) with the creator;
2. took the next transaction index and the Jupiter request counter from the cached squadron, not from a verified read: when another proposal landed in between, the proposal was created at index 2 carrying a plan built for counter 1, and nothing refused it;
3. never checked the wallet's returned message or payer signature: a wallet adapter that replaced the message with a System transfer of the member's SOL to another account had it broadcast and confirmed;
4. caught every error, so an endpoint mismatch or a check refusal showed as a generic failure instead of a Stop.

Regression: BLOCKER-2a and BLOCKER-2b in `positions-close-defects.review.test.ts`. On LiteSVM the stale-index close was created and approved, and the wallet-replaced 1 SOL transfer executed.

**Fix.** `apps/web/src/features/positions/livePort.ts` reads the multisig with `rpc.readVerified`, runs `verifyPrepared` against an intent made from the draft on screen, checks `sameMessage` and `payerSigned` on the wallet output before sending, and confirms with the prepared `lastValidBlockHeight`. `apps/web/src/features/positions/Positions.tsx` shows a Stop for endpoint disagreement and for refusals. Tests: `apps/web/src/features/positions/close.test.ts` (index from both endpoints, moved index refused, replaced message refused, unsigned answer refused, endpoint disagreement stops) and `apps/web/src/features/positions/check/positions.check.ts`.

**Re-review.** Fixed correctly. The adapted stale-index and wallet-replacement tests pass; endpoint and verification failures are shown.

## BLOCKER-3: the Clock sysvar is compared byte for byte across two endpoints

**Concrete case.** For an approved proposal on a squadron with a time lock above 0, the execute builder read `SYSVAR_CLOCK_PUBKEY` through the byte-for-byte verified read. The Clock changes every slot, so two honest endpoints 1 slot apart return different bytes; the read threw `Signing read mismatch`, which the sign screen shows as "Endpoints disagree. Nothing to sign.", a Stop that cannot be acknowledged. Every time-locked squadron was affected. Regression: BLOCKER-3 in `squads-solana-defects.review.test.ts`.

**Fix.** `readClock` in `packages/solana/src/client.ts` (rule in `packages/solana/src/clock.ts`) reads the Clock from both pinned endpoints, validates both, bounds the slot and time difference and returns the earlier clock. `chainTime` in `packages/squads/src/write/wire.ts` uses it, and `packages/squads/src/write/builders.ts` takes the time-lock decision from `chainTime`. Every other account still goes through the byte-for-byte read. Tests: `packages/squads/src/write/signing-reads.test.ts` (three BLOCKER-3 tests), `apps/web/src/features/sign/engine.test.ts` (a Clock gap past the rule is a mismatch).

**Re-review.** Fixed correctly. Released and unreleased locks, an honest 1-slot skew, and invalid or disagreeing Clocks are covered; ordinary verified reads still compare bytes.

## BLOCKER-4: the sign sheet hides actions, warnings and the impact of config proposals

**Concrete case.**

1. The sign sheet rendered only the summary and amount of one main action. A proposal with a 0.001 SOL transfer followed by a 500 SOL transfer to another account showed "Send 0.001 SOL to ..." and nothing of the 500 SOL. A System `createAccount`, which moves lamports out of the vault, was treated as set-up and skipped.
2. The sheet asked for "I read the warning above" without rendering any warning text.
3. Live config proposals were not decoded (`actions: []`), so an `AddMember` proposed by an Initiate-only member showed no detail and no `AGENT_CONFIG_PROPOSAL` flag; config wording dropped every line after the title; and the sign engine decoded config proposals against an empty spending-limit list, so `RemoveMember` omitted orphaned spending limits and `RemoveSpendingLimit` reported "is not a spending limit".

Regression: BLOCKER-4a, 4b and 4c in `sign-proposals-defects.review.test.ts`.

**Fix.** `apps/web/src/features/sign/SignSheet.tsx` renders every decoded action with all its lines, and every flag in a warnings block; `apps/web/src/features/sign/model.ts` no longer treats a System account create as set-up. `apps/web/src/data/live/provider.ts` decodes the `ConfigTransaction` read from both endpoints with `decodeConfigTransaction` against the squadron including its spending limits. `apps/web/src/features/sign/engine.ts` loads spending limits from both endpoints with `loadSpendingLimitsVerified` before decoding a config proposal. Tests: `apps/web/src/features/sign/model.test.ts`, `apps/web/src/data/live/provider.test.ts`, `apps/web/src/features/sign/engine.test.ts` (two BLOCKER-4c tests), `apps/web/src/features/sign/e2e/sign.spec.ts`.

**Re-review.** Fixed partly. Every action's lines and every supplied flag now render, account creation counts as an action, and config decoding with verified spending limits works. Left: unknown instructions still lacked their raw accounts on the sign sheet (R4), and an unknown action returned by a venue decoder could arrive without its flag (R2). Both were fixed in the second fix round; see R2 and R4.

## HIGH-1: send shows one recipient and builds the transfer for another

**Concrete case.** The simulation state was reset in an effect after render. Enter recipient Alice and let the simulation finish, change the recipient to Bob and press Create before the effect runs: the sheet froze Bob as input and Alice's plan. The proposal was built from Alice's plan, the carried-transfer check compared against the plan's destination (Alice), and the sheet showed "Send 10 SOL to Bob" while the proposal paid Alice. Regression: HIGH-1 in `send-hedge-jupiter-defects.review.test.ts`.

**Fix.** `apps/web/src/features/send/useSimulation.ts` tags each result with the exact input it was made for. `apps/web/src/features/send/engine.ts` refuses a plan made for a different input and derives the vault and destination from the input on screen (`vaultPda(input.multisig, input.vaultIndex)`, `input.recipient`, or the recipient's associated token account). Test: `apps/web/src/features/send/engine.test.ts`.

**Re-review.** Fixed correctly, for SOL recipients and for token recipient token accounts.

## HIGH-2: lookup tables read for signing are not validated

**Concrete case.** The sign engine read a vault transaction's lookup tables and deserialised them without checking owner, executable flag, active state, address or that both endpoints were distinct. A vault transaction that names an account owned by another program, holding lookup-table bytes that resolve to harmless accounts, was decoded as a harmless action and could be approved. Regression: HIGH-2 in `sign-proposals-defects.review.test.ts`.

**Fix.** `apps/web/src/features/sign/engine.ts` reads the tables from the same endpoint pair as the proposal (refusing another pair) and validates each with `signingLookupTable` from `@opensquadron/solana` (address, owner, executable, layout, active). The Squads builders use the same helper (`packages/squads/src/write/wire.ts`). Tests: `apps/web/src/features/sign/engine.test.ts` (two HIGH-2 tests), `packages/squads/src/write/signing-reads.test.ts`, `packages/agent/src/tools/draft.test.ts`.

**Re-review.** Fixed correctly. The corrected forged-owner test and the new negative tests pass.

## HIGH-3: a refreshed read opens the wallet without showing what changed

**Concrete case.** When the hold finished more than 20 s after the sheet was ready, confirm ran a fresh read and opened the wallet on it without comparing it with what the person saw. A new action or a new flag needing acknowledgement (for example `AGENT_CONFIG_PROPOSAL`) reached the wallet unseen and unacknowledged. Regression: HIGH-3 in `sign-proposals-defects.review.test.ts`.

**Fix.** `sameShown` in `apps/web/src/features/sign/model.ts` compares payload and transaction account bytes, decoded actions, flags and proposal state. `apps/web/src/features/sign/flow.ts` returns to the ready state without opening the wallet when anything shown changed, and the sheet resets the acknowledgement and the hold. Tests: `apps/web/src/features/sign/model.test.ts`, `apps/web/src/features/sign/e2e/sign.spec.ts`.

**Re-review.** Fixed correctly. The adapted real-hook test passes.

## HIGH-4: the sign decoder has no token context; token names and exact amounts are lost

**Concrete case.**

1. The sign decoder called `decodeInstructions` with no token context, so every SPL `Transfer` decoded as unknown with `UNKNOWN_PROGRAM`, and `TransferChecked` decimals were not compared with the mint.
2. Live token reads left the symbol empty and the screens printed `symbol ?? ""`, for example "100.00 " with no token named.
3. The amount row truncated toward zero at 4 places: 1.00009 SOL showed as "1.0000 SOL" while the summary said 1.00009.

Regression: HIGH-4a and HIGH-4b in `sign-proposals-defects.review.test.ts`.

**Fix.** `apps/web/src/features/sign/live.ts` resolves token-account and mint metadata through `tokenMetadata` (`apps/web/src/data/live/metadata.ts`) from verified reads before decoding. `apps/web/src/features/sign/model.ts` shows exact amounts and the mint where the symbol is absent. Tests: `apps/web/src/features/sign/engine.test.ts` (unchecked SPL transfer decodes with the mint read from both endpoints), `apps/web/src/features/sign/model.test.ts` (amounts are exact and always name the token).

**Re-review.** Fixed correctly, including a control that a wrong embedded decimal count decodes as unknown with `UNKNOWN_PROGRAM`.

## HIGH-5: hedge notional has more than 6 decimal places and the venue refuses it

**Concrete case.** Mainnet Jupiter price feeds have 8 decimal places. `computePlan` multiplied a 2-place size by the 8-place mark without rounding, and both `jupiter.quote()` and `jupiter.buildOpen()` refuse more than 6 places. On the repository's pinned mainnet recording the hedge quote threw at once. Regression: HIGH-5a in `send-hedge-jupiter-defects.review.test.ts`.

**Fix.** `apps/web/src/features/hedge/plan.ts` rounds the notional half-even to `LIMITS.notionalPlaces` (6). Test: `apps/web/src/features/hedge/plan.test.ts`.

**Re-review.** Fixed correctly; collateral also stays within 6 places.

## HIGH-6: the Jupiter quote rounds the limit price outside the band the builder accepts

**Concrete case.** `reader.quote` rounded the limit price outward past the slippage band; `buildOpen` checks the band strictly inward. Whenever the product was not divisible by 10,000 (199 of 200 micro-dollar prices at 50 bps), `buildOpen` threw `Limit price outside quoted band` on the quote just returned. Shown on the pinned mainnet recording. Regression: HIGH-5b in `send-hedge-jupiter-defects.review.test.ts`.

**Fix.** `packages/venue-jupiter/src/read/reader.ts` rounds the limit inward: down for longs, up for shorts. Test: `packages/venue-jupiter/src/write/write.test.ts` (every quote on the pinned snapshot builds).

**Re-review.** Fixed correctly. The quote-to-builder matrix covers 3 markets, both sides, 5 slippages and 3 notionals.

## MEDIUM-1: proposal detail Raw view decodes the stored message with the wrong encoding

**Concrete case.** The read path stores the inner message in the compact encoding; the detail Raw view decoded it with the default encoding, threw, swallowed the error and showed nothing for every live vault proposal. Regression: MEDIUM-1 in `sign-proposals-defects.review.test.ts`.

**Fix.** `rawInstructions` in `apps/web/src/features/proposals/model.ts` parses with `"compact"` and keeps lookup-table accounts as table and entry; `apps/web/src/features/proposals/Detail.tsx` uses it. Test: `apps/web/src/features/proposals/model.test.ts`.

**Re-review.** Fixed correctly.

## MEDIUM-2: Execute is never enabled on a live approved proposal

**Concrete case.** The dock enables Execute only on a confirmed execute check, and the live provider never ran one, so every approved, unlocked live proposal showed Execute disabled. Regression: MEDIUM-2 in `sign-proposals-defects.review.test.ts`.

**Fix.** `apps/web/src/features/proposals/executeCheck.ts` runs the device-side execute check, and `useExecuteCheck` in `apps/web/src/features/proposals/hooks.ts` feeds it to the dock. Test: `apps/web/src/features/proposals/executeCheck.test.ts`.

**Re-review.** Fixed in a way that introduced a new defect: a transient locked or failed result was kept with nothing to run the check again (R3). R3 was fixed in the second fix round.

## MEDIUM-3: refusals hidden in hedge, endpoint mismatch misreported in send, a prepare race, blockhash expiry ignored

**Concrete case.**

1. The hedge planner showed only "The proposal was not created." for a check refusal, a mismatch, a send failure or an error, hiding the reason.
2. Send recognised only `EndpointMismatchError`; a `SigningReadError` from the Squads builder was shown as "Vault 0 did not load." instead of "Endpoints disagree. Nothing to sign."
3. The hedge `prepare` had no generation counter, so an older slow preparation could overwrite a newer one.
4. `submitHedgeProposal` polled a fixed number of times instead of confirming against the blockhash expiry.

Regression: MEDIUM-3a and MEDIUM-3b in `send-hedge-jupiter-defects.review.test.ts`.

**Fix.** `apps/web/src/features/hedge/HedgePlanner.tsx` renders the refusal message and guards `prepare` with a `generation` ref; `apps/web/src/features/send/engine.ts` treats `SigningReadError` as an endpoint mismatch; `apps/web/src/features/hedge/engine/build.ts` confirms with `confirmSent` and the prepared `lastValidBlockHeight`. Tests: `apps/web/src/features/hedge/e2e/hedge.spec.ts`, `apps/web/src/features/hedge/plan.test.ts`, `apps/web/src/features/send/engine.test.ts`. Item 3 has no browser test: the fix round states the sheet cannot be dismissed while it builds (`dismissible={!busy}`), so no path through the screen reaches the race.

**Re-review.** Fixed correctly.

## MEDIUM-4: execute gets no spending-limit readers for config proposals and no venue prelude

**Concrete case.** The sign engine built config execution without the two spending-limit discovery readers, so executing any approved `RemoveMember` failed with `Member removal requires two pinned spending limit discovery readers`. Vault execution never received a venue prelude, so a proposal that needs one (Percolator) could not be executed from the sign screen. Regression: MEDIUM-4 in `sign-proposals-defects.review.test.ts`.

**Fix.** `apps/web/src/features/sign/engine.ts` passes both endpoints' readers to `createSquadsConfigBuilders` and asks `prelude` for an outer prelude on vault execution; `livePrelude` in `apps/web/src/features/sign/live.ts` supplies it. Test: `apps/web/src/features/sign/engine.test.ts` (approved `RemoveMember` builds with both endpoints' readers).

**Re-review.** Fixed partly: config execution passes; the prelude selector missed Percolator matcher actions (R1). R1 was fixed in the second fix round.

## LOW-1: a long Jupiter request is decoded without checking its collateral mint

**Concrete case.** The decoder checked the mint only for shorts. A SOL long request with USDC as input mint and 1,000,000,000 base units decoded as 1 SOL of collateral: a 1000x unit error, wrong symbol, no flag. Low because the pinned Jupiter Perps program refuses such a request on LiteSVM (`Custom(6015)`), so it cannot execute. Regression: LOW-1 in `send-hedge-jupiter-defects.review.test.ts`.

**Fix.** `packages/venue-jupiter/src/write/decode.ts` requires the custody mint from `CUSTODY_MINTS` (`packages/venue-jupiter/src/write/wire.ts`) for longs and USDC for shorts; the builders refuse a custody whose mint differs from the pin. Test: `packages/venue-jupiter/src/write/write.test.ts` (two LOW-1 tests).

**Re-review.** Fixed correctly.

## LOW-2: Settings accepts endpoint pairs the signing read later refuses

**Concrete case.** Settings compared `URL.host` only, so two subdomains of one provider or two ports of one host were accepted; the signing read then refused them, and the send simulation reduced the refusal to "Not simulated". Regression: LOW-2 in `squads-solana-defects.review.test.ts`.

**Fix.** `endpointPair` in `apps/web/src/app/settings.ts` calls `checkEndpointPair` from `packages/solana/src/domains.ts`, the rule the signing read applies. Test: `apps/web/src/app/endpoints.test.ts`.

**Re-review.** Fixed correctly. Same-provider subdomains, different ports of one host, insecure remote URLs and invalid registrable domains are refused.

## R1: the prelude selector misses Percolator matcher actions decoded as unknown

**Concrete case.** Raised by the re-review. The selector found venues only through an action's `venue` field; Percolator matcher instructions decode as `unknown` with no `venue`. For the pinned Percolator rig the venue itself returned a BTC LP refresh and a 400,000-unit prelude, while the selector returned none. A failing execute simulation still stops signing, so this is an availability defect, not a bypass.

**Fix.** `venuesOf` in `apps/web/src/features/sign/live.ts` also assigns an unknown action to the venue whose decoder claims its program. Test: `apps/web/src/features/sign/engine.test.ts` (an execute asks the venue that owns a raw venue action for its prelude). The fix round reports that the reviewer's R1 probe passes.

**Re-review.** Not re-reviewed.

## R2: unknown actions returned by a venue decoder carry no `UNKNOWN_PROGRAM` flag

**Concrete case.** Raised by the re-review. A venue decoder's result was pushed without flags, even when its kind was `unknown`. The same Percolator matcher bytes got `UNKNOWN_PROGRAM` from the general registry and no flag from the sign decoder, so the danger acknowledgement was not required.

**Fix.** `decodeWithVenues` in `apps/web/src/data/live/venueDecode.ts` gives a venue's unknown action the same `UNKNOWN_PROGRAM` danger flag as the general registry; both `apps/web/src/features/sign/live.ts` and `apps/web/src/data/live/provider.ts` use it. Tests: `apps/web/src/data/live/venueDecode.test.ts`, `apps/web/src/features/sign/engine.test.ts`. A later change made any unknown instruction block approve and execute outright rather than ask for an acknowledgement; see [web-sign-followup.md](web-sign-followup.md), AND-01.

**Re-review.** Not re-reviewed.

## R3: the execute check never runs again after a transient locked or failed result

**Concrete case.** Raised by the re-review. The check's effect key had no retry trigger. After a first result of `locked`, advancing chain time and refetching the same approved proposal did not run the check again, and Execute stayed disabled; transient RPC errors had the same gap.

**Fix.** `recheckIn` in `apps/web/src/features/proposals/executeCheck.ts` schedules a recheck for an unconfirmed result (5 s for a lock not yet released, 15 s for a failed read or endpoint disagreement, at most 12 rechecks); `useExecuteCheck` in `apps/web/src/features/proposals/hooks.ts` runs it and clears the timer on key change. Execute opens only on a confirmed check. Test: `apps/web/src/features/proposals/executeCheck.test.ts`. The fix round states the reviewer's R3 probe cannot pass as written (it requires a single preparation and a confirmed result from the same snapshot); a corrected copy that waits for the scheduled recheck passes.

**Re-review.** Not re-reviewed.

## R4: the sign sheet omits the accounts of an unknown instruction

**Concrete case.** Raised by the re-review. For an unknown action the sheet showed the program, an account count and shortened data, but no account keys and no signer or writable bits, so a writable target could not be inspected on the final sheet.

**Fix.** `RawAction` in `apps/web/src/features/sign/SignSheet.tsx` shows, for every unknown action, the program, each account as a full key with its signer and writable bits, and the complete instruction data; styles in `apps/web/src/features/sign/parts.tsx`. Test: `apps/web/src/features/sign/e2e/sign.spec.ts` (an instruction no decoder words shows raw).

**Re-review.** Not re-reviewed.

## Checked and found sound

From the first review, confirmed with `sound.review.test.ts` where noted:

- `packages/txcheck`: `verifyPrepared` binds every transaction to the caller's intent (multisig, action, vault index, transaction index, payload hash, transaction account), restricts the execute prelude to a fixed program list, resolves lookup tables, checks writable accounts and compute budget, and fails closed on malformed bytes (sound test).
- `packages/solana`: `readVerified` requires HTTPS except loopback, separate registrable domains, `confirmed` or `finalized` commitment, at most 100 accounts, no failover between the pinned endpoints and a slot gap of at most 150.
- `packages/squads` write, config, create and close builders: index collision guard, signer checks, prelude program checks, rent payer and compute arithmetic hold.
- `apps/web/src/features/sign/intent.ts`: the intent comes from the route and the verified read, never from the prepared transaction; the wallet output is checked before sending (sound test).
- `apps/web/src/features/send/engine.ts` when input and plan match, and `apps/web/src/features/hedge/engine/build.ts` within 6 decimal places and an in-band limit (sound test for send).
- `packages/decode/src/core`: unregistered programs and malformed instructions fail closed to `unknown` with `UNKNOWN_PROGRAM`; simulation propagates endpoint mismatches (sound test).

## What remains open

- No finding is open. 16 findings were judged fixed by the re-review or closed by the second fix round, and the fixes of R1 to R4 are in the code at the paths above.
- The second fix round (R1 to R4) has not been re-reviewed by an independent reviewer. Its evidence is the repository tests named above and the fix round's report that the reviewer's probes pass (R3 with a corrected copy).
- The re-review did not check browser layout at desktop or 390 px, live RPC behaviour, real wallet or device sessions, or mainnet execution.
- The fix round recorded 2 failing 390 px layout checks in the proposals browser suite (the app header is taller at 390 px than the title targets of two screens allow), with identical values before its changes. They are outside this review and were not re-run for this report.

## Residual check

An independent check of the seven items the re-review had left unverified (BLOCKER-4, MEDIUM-4, MEDIUM-2, R1, R2, R3, R4) found five closed with named tests and two medium items, MEDIUM-2 and R3, which are one fault. The check read the code and the tests it names; it did not run them.

- **BLOCKER-4: closed.** `apps/web/src/features/sign/SignSheet.tsx` (`RawAction`, the R4 fix, and the action list and warnings), `apps/web/src/features/sign/engine.ts`, `apps/web/src/data/live/provider.ts`. Tests: `the summary counts every action… (BLOCKER-4a)`, `a live config proposal is decoded… (BLOCKER-4b)`, `a config proposal is worded with the spending limits… (BLOCKER-4c)`, and the sign browser test `an unknown instruction hard-blocks approve with every action and warning visible…`.
- **MEDIUM-4: closed.** `apps/web/src/features/sign/engine.ts`, `apps/web/src/features/sign/live.ts`. Tests: `an approved RemoveMember builds its execute with both endpoints' readers (MEDIUM-4)`, `an execute asks the venue that owns a raw venue action for its prelude (fix review R1)`.
- **R1: closed.** Same files. Test: `an execute asks the venue that owns a raw venue action for its prelude (fix review R1)`.
- **R2: closed.** `apps/web/src/data/live/venueDecode.ts`, `apps/web/src/features/sign/model.ts`. Tests: `a venue instruction the venue leaves raw carries UNKNOWN_PROGRAM…`, `a venue instruction the venue words as unknown is flagged UNKNOWN_PROGRAM and hard-blocks… (R2)`.
- **R4: closed.** The check gives it no row of its own; its fix, `RawAction` in `apps/web/src/features/sign/SignSheet.tsx`, is among the lines it cites for BLOCKER-4.
- **MEDIUM-2 and R3: open, Medium, one fault.** The check that decides whether Execute is offered (`apps/web/src/features/proposals/executeCheck.ts`, `MAX_RECHECKS` and `recheckIn`; `apps/web/src/features/proposals/hooks.ts`, `useExecuteCheck`; used by `apps/web/src/features/proposals/Dock.tsx`) ran again at most 12 times: 12 × 15 s after an endpoint failure, 12 × 5 s while the chain Clock was still short of the release. An endpoint failure or a lock that lasted longer left nothing to run the check again, so Execute stayed disabled until the page was reloaded.

## Fix

- `recheckIn` in `apps/web/src/features/proposals/executeCheck.ts` keeps the 12 fast rechecks and then returns `SLOW_RECHECK_MS` (60 s) for an unconfirmed check instead of stopping: one check a minute per open proposal, a quarter of the fast failure rate, so a broken endpoint is still not hammered. A confirmed or contradicted check still stands.
- `watchExecuteCheck` in the same file runs the schedule: one check in flight at a time, none while the page is hidden, one at once when the page is visible or the browser is online again; stopping it clears its timer and listeners, and no answer is shown after it. `useExecuteCheck` in `apps/web/src/features/proposals/hooks.ts` runs it for as long as the dock is mounted; a new endpoint pair is a new check key, so it checks at once. The decision stays fail closed: Execute opens only on a fresh confirmed check, which needs both endpoints to agree.
- Tests in `apps/web/src/features/proposals/executeCheck.watch.test.ts`, on fake timers with real answers from the local chain: `an endpoint that fails past the fast rechecks and then recovers opens Execute without a reload`, `a lock that outlasts the fast rechecks opens Execute once it lifts, without a reload`, `after the fast rechecks a failing check runs once a minute`, `a wake while a check is in flight starts no second one; it runs once that one answers`, `a hidden page sends no request, and becoming visible or online checks once at once`, `closing the dock leaves no timer or listener and sends nothing after`, `closing the dock with a check in flight shows nothing after and starts nothing`. The existing test `a check that is still locked or failed runs again… (fix review R3)` in `executeCheck.test.ts` now expects the slow rate after the fast rechecks.

This last fix is verified by its regression tests and has not been re-reviewed independently.

The line below counts the findings of this report still open after the residual fix, by severity.

COUNTS block=0 high=0 medium=0 low=0
