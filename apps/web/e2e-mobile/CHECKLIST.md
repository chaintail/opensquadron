# Phone signing check: the approve flow at 390 px

Two parts. The first runs here, in headless Chrome at 390 px, on the built app with an injected
wallet-standard wallet. The second is the list a person walks on a real phone for O-07b, because a
real wallet's in-app browser and Chrome on the Seeker cannot be driven from this machine.

## Part 1: the run (no device)

    cd apps/web
    node e2e-mobile/build.mjs
    npx playwright test -c e2e-mobile/playwright.config.ts
    STRICT=1 npx playwright test -c e2e-mobile/playwright.config.ts     # no allowance for the owed controls below

`build.mjs` builds the app in development mode into `$OUT`, because the local chain and the fixture
squadron exist only in a development bundle (a release bundle holds neither). `playwright.config.ts`
serves that folder with `vite preview`. One project: 390 x 844, touch, device scale 2. Chrome is
`$CHROME` or `/usr/bin/google-chrome`. Captures go to `$SHOTS`
(default `/tmp/claude-1000/opensquadron-shots/WEB-24`).

What it checks:

| Screen | Checked at 390 px |
|---|---|
| S03 Squadrons | Row opens; no sideways scroll; every control at least 44 x 44 |
| S05 Overview | "Needs you" shown; no sideways scroll; 44 px targets (two owed, below) |
| S09 Proposals | Row 6 is marked as needing this key; no sideways scroll; 44 px targets |
| S10 Proposal detail | Title, "Simulated as vault" tag, "Accounts match" for the two endpoints, dock; 44 px targets (two owed, below) |
| S11 Sign sheet | Hold offered only after the two reads agree; sheet at most 0.52 of the screen; a touch held on "Hold to approve"; "Approved" with the 10:00 countdown; 44 px targets |
| Wallet bytes | The wallet is asked once, and not before the hold completes. The bytes it received are parsed with `@opensquadron/txcheck`: version 0, at most 1,232 bytes, fee payer is the connected key, one required signer, only ComputeBudget and one Squads instruction, that instruction is `proposal_approve` and names the connected key |
| Wallet closes | "Not sent", "The wallet closed before signing.", nothing reached the wallet; a second hold signs |
| Endpoints disagree | "Endpoints disagree. Nothing to sign." and no hold on the page |

The screen's own code runs `verifyPrepared` with an intent built from what the sheet showed before the
wallet opens (`apps/web/src/features/sign/intent.ts`); this run shows the wallet is not reached
unless that check passed and re-parses the bytes it got independently. It does not build the
intent a second time from the screen.

### Owed to other tasks (change requests)

These controls measure under 44 px and sit in files this task does not own. The run lists them as
owed, fails if one is fixed and still listed, and fails on them with `STRICT=1`.

| Task | Screen | Control | Measured | Wanted |
|---|---|---|---|---|
| WEB-04 `apps/web/src/features/overview` | S05 | "All vaults" chip | 106 x 42 (the touch area is `inset` from the padding box, so the 1 px border takes 2 px off 44) | 44 high |
| WEB-04 | S05 | "Set spend" link | 116 x 25, no enlarged touch area | 44 high |
| WEB-06 `apps/web/src/features/proposals` | S10 | "Decoded" and "Raw" toggle | 85 x 36 and 54 x 36 | 44 high |
| WEB-07 `apps/web/src/features/sign` | S11 | Lift of the finger as the hold completes | The wallet phase draws "Back" under the finger; the lift clicks it, the sheet shows "Hold to approve" again while the wallet request already opened carries on. A second hold would ask the wallet twice. The last test in `mobile.spec.ts` states the wanted behaviour and is marked as expected to fail; remove the marker when it is fixed | The lift does nothing; or "Back" is not under the finger |

## Part 2: device checklist for O-07b

Only a real wallet can prove these. Run each on both devices and write down the result against its
number. Use the rehearsal squadron, with a proposal that needs this phone's key as the second
approval, and the web host's https address.

Devices: (A) iPhone, the web app inside the wallet's own in-app browser (Phantom or Solflare).
(B) Seeker, Chrome, connecting through the Mobile Wallet Adapter to Seed Vault Wallet.

1. Open the https link of the squadron. S03 or S05 shows at phone width with no sideways scroll and no clipped text. (A, B)
2. Connect. (A) The wallet's in-app browser lists the wallet and connects without leaving the page. (B) "Connect" opens Seed Vault Wallet through the adapter, the wallet asks for authorisation, and control returns to Chrome with the key shown in the header.
3. Open S09, then the proposal. The title, amount, "Simulated as vault" tag and the two endpoints "Accounts match" line show. Every control can be hit with a thumb on the first try. (A, B)
4. Tap Approve. The sheet rises and "Hold to approve" unlocks only after the reads agree. (A, B)
5. Hold with one thumb. The fill completes, the wallet opens once. Note whether lifting the thumb the moment the wallet opens changes the sheet (see the owed WEB-07 row). (A, B)
6. In the wallet, read what it shows for the transaction and compare with the sheet: one approve, the right proposal number, the fee payer is this key. Approve in the wallet. (A, B)
7. The sheet shows "Approved", the approval count rises by one, and with a time lock the countdown shows. The signature opens in the explorer. (A, B)
8. Repeat step 5 and close the wallet without signing. The sheet shows "Not sent" and the proposal is unchanged. Hold again and sign. (A, B)
9. While the wallet is open, switch to another app and back. The page is still on its sheet, the result still arrives, and the wallet is not asked a second time. (A, B)
10. Rotate the phone and return. Nothing is lost and the sheet is not cut off. (A, B)
11. (B) The wallet signs with `signTransaction` and the app sends. Confirm that Seed Vault Wallet accepts a version 0 transaction of this size and that the wallet's own screen shows the program and the instruction. Not yet checked on the Seeker; this step settles it.
12. (A) Confirm the in-app browser keeps the wallet connection across a page reload (the app reconnects from its stored wallet name) and that "Connection settings" opens and closes.
13. After the time lock, execute from the same phone. The execute check passes, the hold signs once, and the settlement steps update in place. (A, B)
14. The second signer's approval and the execute appear on the desktop session of the other member without a manual refresh beyond the normal interval. (A, B)

Not covered by headless Chrome, so only these steps settle them: the wallet's own approval screen
and its decoding of the transaction (6, 11); the Mobile Wallet Adapter hand-off and return to Chrome
(2, 11); an in-app browser's injection of the wallet-standard wallet and its storage across reloads
(2, 12); a real thumb's lift and the system gesture handling (5); app switching and background
suspension (9); real fonts, safe-area insets and the on-screen keyboard (1, 10); a real network and
the two live endpoints (all).
