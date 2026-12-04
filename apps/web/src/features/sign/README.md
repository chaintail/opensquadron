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
5. When the hold completes, a build older than 20 s is read, built and checked again. The bytes the
   wallet returns must carry the same message and the payer's signature before anything is sent.

## Data

The page's strip and actions use the `apps/web` data hooks. Development builds run on
`fixture/`: a local chain over the fixture squadron at its derived address, with a data source that
follows it. Release builds run `live.ts` on the two endpoints from Settings. The local modules load
only through `import.meta.env.DEV`.

An instruction no decoder words, including a venue operation the venue leaves raw, carries
`UNKNOWN_PROGRAM` and shows raw on the sheet: its program, every account with its signer and
writable bits, and all its data. For an execute, every venue the actions belong to supplies its
prelude, including the venue whose decoder claims the program of a raw action.

## Acceptance

From `apps/web`:

    npx playwright test -c src/features/sign/e2e/playwright.config.ts

The checks inject a wallet-standard test wallet as the Controller. It holds no key. They walk
approve, the 600 s countdown, execute, and the filled, refunded and failed settlements. They also
show that endpoints that disagree keep the hold locked. Captures go to `$SHOTS`, by default
`/tmp/claude-1000/opensquadron-shots/WEB-07`.

## Live check

`live-check.ts` runs the same path on mainnet for one proposal and stops before the wallet. Its
header lists the environment it reads. It has not been run here, because no endpoint keys are
available.
