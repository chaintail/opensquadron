# S11 Sign sheet

Apps: web desktop, web 390, Android. Builders: WEB-06 (web), A-09 and A-10 (Android, Seed Vault through Mobile Wallet Adapter). Reference: `reference.html`, screen S11 (three states).

## Design intent

1. The signer confirms one signature: approve, reject, cancel or execute one proposal, with the key and device named.
2. First: the verb and the proposal in one line; then the hold button under the thumb.
3. The primary action is the hold; nothing else in the sheet is filled.
4. Never sign on a tap, never stack a dialog on top of the hold, and never show a keeper position as open before the keeper fills it.
5. It should feel like a checklist read-back before take-off: short, certain, with a mechanism you can feel building under the finger.

## Numeric targets

| Element | Property | Desktop 1280 × 800 | Web 390 × 844 | Android 360 × 800 dp | Tolerance | Token role |
|---|---|---|---|---|---|---|
| Sheet | anchor | centred dialog, width `layout.readingMax` | bottom edge, full width | bottom edge, full width | 0 | `radius.lg`, `elevation.lift` |
| Sheet | height at the ready state | content height | ≤ 0.52 of window height | ≤ 0.56 | 0.01 | |
| Hold button | centre, fraction of window height | dialog bottom less `space.5` | ≥ 0.80 | ≥ 0.80 | 0.01 | `layout.controlHeight` |
| Hold button | width | dialog width less `space.5` × 2 | window width less `layout.gutter` × 2 | same | 2 | |
| Hold duration | normal | `motion.holdToConfirmMs` | same | same | 0 | |
| Hold duration | after an acknowledgement and for reject | `motion.holdToConfirmLongMs` | same | same | 0 | |
| Press feedback | first visible fill | ≤ 16 ms after press-down | same | same | none | |
| Summary line | lines | 1 at desktop; 2 at 390 and 320 | 2 | 2 | none | `type.heading` |
| Signature line | lines | 1 with short form; full on tap | 1 | 1 | none | `type.mono` |
| Settlement steps | rows | 3 | 3 | 3 | none | |
| Scrim | opacity of the page behind | `color.surface.base` scrim | same | system scrim | none | |

## Must not change

- Hold-to-confirm and the acknowledgement gate exactly as README defines them.
- The settlement chip texts of README.
- S10 stays visible behind the sheet (scrim, not a new screen), so the signer never loses the proposal.

## Layout structure

One sheet, five states in place (the sheet never closes and reopens between them):

1. **Ready**
   - Grab handle (phones), title placard by verb ("Approve", "Reject", "Cancel", "Execute") and the index "#3" in `type.mono`; close button on the trailing edge.
   - Summary line: the proposal title ("Open a short SOL-PERP position on Jupiter Perps").
   - Two key rows (kv): "Amount" "1.00 SOL short", "From" "Vault 0".
   - Tags: the proposal's simulation tags; for execute, "Execute check passed".
   - Acknowledgement gate when the proposal needs it.
   - Hold button: "Hold to approve" (filled ink, fill `color.you.base`), "Hold to reject" (filled stop), "Hold to cancel" (outline stop), "Hold to execute" (filled pass).
   - Key line: device icon, "Seed Vault", "key 5Fq2…Wd8K" (Android and Seeker browser) or wallet name and key (desktop).
2. **Wallet**: after the hold completes. The hold button turns into a status block "Confirm in Seed Vault" (or "Confirm in Solflare") with a fingerprint or wallet icon; a text button "Back" returns to Ready if the wallet is dismissed. On Android the Seed Vault takes the screen; on return the sheet is already in the next state.
3. **Sending**: status block "Sending" with the phase-locked progress dots; the signature short form appears as soon as the wallet returns it.
4. **Result**: icon in pass colour, "Approved", the signature row (short form, copy, "Explorer"), and for an approval the formation glyph with the new count ("2 of 2"). Button "Done" (outline). For a failure: icon in stop colour, the error in one line, "Try again" (filled) and "Done".
5. **Settlement** (execute on a keeper venue only): three step rows under the result:
   - "Request sent" with the execute signature;
   - "Waiting for keeper" with the request account and the time left before it expires ("expires in 0:44");
   - "Filled" with the fill signature, or "Refund pending" then "Refunded" with the refund signature and the reason.
   - "Failed" with "Try execute again" when `retryable`.

Desktop: a centred dialog; Escape closes it in Ready and Result, never during Wallet or Sending.

## Type roles

| Text | Role | Lines allowed | Figures | Notes |
|---|---|---|---|---|
| Verb placard and index | `type.placard`, index `type.mono` | 1 | | |
| Summary line | `type.heading` | 2 | tabular | |
| Key rows | `type.body` | 1 | tabular | value right-aligned |
| Hold label | `type.label` | 1 | | changes to "Keep holding" |
| Key line | `type.monoSmall` | 1 | | |
| Status block | `type.label` | 1 | | |
| Result word | `type.title` | 1 | | |
| Signature | `type.mono` | 1 | | short form, copy |
| Step rows | `type.label`, detail `type.caption` | 1 and 1 | tabular | |
| Countdown in step | `type.monoSmall` | 1 | tabular | |

## Data

- `ProposalView` (title through the wording table, `simulation`, `executeCheck`, `flags`, `executableAt`).
- `PreparedTx` with its `PreparedTxPurpose` for the verb.
- Signature status (`SignatureStatus`) for Sending to Result.
- `Settlement` for the step rows (`pending.expiresAt`, `filled.fillSig`, `refunded.reason`, `refunded.refundSig`, `failed.retryable`).

## States to render

Ready (approve, reject, execute), Ready with the acknowledgement gate unchecked and checked, holding at about half fill, Wallet, Sending, Result approved, Result failed, Settlement waiting, Settlement filled, Settlement refunded, Settlement failed. Desktop dialog and phone sheet for Ready and Settlement waiting; night for Ready and Result. Font scale 2.0 at 390 and Android 360.

## Motion

| Change | Animation | Duration | Easing role | Reason |
|---|---|---|---|---|
| Sheet open | opacity leads 40 ms, then rise from the bottom edge (phones); scale from 0.96 (desktop) | `motion.sheetMs` | `motion.ease.out` | spatial continuity |
| Sheet close | fall 12 px and fade | `motion.exitMs` | `motion.ease.out` | exits shorter than enters |
| Hold fill | linear fill from the leading edge | `motion.holdToConfirmMs` | linear | the press builds visibly |
| Hold release early | fill returns from its current width | `motion.fastMs` | `motion.ease.out` | interruptible |
| Hold complete | colour to pass, one haptic tick | `motion.fastMs` | `motion.ease.out` | feedback |
| State to state inside the sheet | content cross-fade, sheet height animates separately and later | opacity `motion.normalMs`, height `motion.sheetMs` | `motion.ease.out` | never two properties on one duration |
| Sending dots | phase-locked loop on a shared clock | loop | linear | several dots read as one system |
| Step row turns filled | tick appears, row text changes in place | `motion.normalMs` | `motion.ease.out` | state change |

Drag down on the grab handle dismisses the sheet in Ready and Result (velocity carried into the close).

## On-screen words

- "Approve", "Reject", "Cancel", "Execute", "#3", "Amount", "From", "Vault 0", "1.00 SOL short".
- Hold: "Hold to approve", "Hold to approve anyway", "Hold to reject", "Hold to cancel", "Hold to execute", "Keep holding", "Opening wallet".
- Gate: "I read the warning above".
- Key line: "Seed Vault", "Solflare", "key 5Fq2…Wd8K".
- Wallet: "Confirm in Seed Vault", "Confirm in Solflare", "Back".
- Sending: "Sending".
- Result: "Approved", "Rejected", "Cancelled", "Executed", "Explorer", "Copy", "Done", "Not sent", "The wallet closed before signing.", "Try again".
- Settlement: "Request sent", "Waiting for keeper", "expires in 0:44", "Filled", "Refund pending", "Refunded", "Failed", "Try execute again", "Collateral back in Vault 0".

## Test ids

`s11`, `s11-summary`, `s11-ack`, `s11-hold`, `s11-wallet`, `s11-sending`, `s11-result`, `s11-signature`, `s11-copy`, `s11-explorer`, `s11-done`, `s11-retry`, `s11-step-request`, `s11-step-keeper`, `s11-step-fill`, `s11-settlement`.

## Renders

`S11-1280-day-ready.png`, `S11-1280-night-ready.png`, `S11-390-day-ready.png`, `S11-390-night-ready.png`, `S11-a360-day-ready.png`, `S11-390-day-ack.png`, `S11-390-day-holding.png`, `S11-390-day-wallet.png`, `S11-390-day-sending.png`, `S11-390-day-result.png`, `S11-390-day-failed.png`, `S11-390-day-keeper-wait.png`, `S11-1280-day-keeper-wait.png`, `S11-390-day-filled.png`, `S11-390-day-refunded.png`, `S11-a360-day-scale200.png`, `S11-390-day-scale200.png`, `S11-pairs.png` (against `ref-S11-1280-day.png` and `ref-S11-390-day.png`).

## Open decisions

1. **Hold duration for execute.** Options: the normal hold; the long hold. Recommendation: the normal hold; the execute check already gates the button, and execute after approval is a routine step.

## Reviewer handoff

Pass "Numeric targets", "Must not change", "Type roles" and "Renders" of this file unchanged.
