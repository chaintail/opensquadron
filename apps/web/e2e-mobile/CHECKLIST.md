# Approving a proposal in a phone browser

The browser checks run the built web app with its development data source. The two device checks at the end require a separately authorized rehearsal. A browser pass cannot confirm a wallet prompt, a return from another app or a vote on chain.

## Run locally

Use Node 24 and the repository’s installed dependencies. If needed, prepare them with `npm ci` from the repository root and install the Playwright browsers with `npx playwright install chromium webkit`. Then run the following from the root.

```sh
work=$(mktemp -d)
export OUT="$work/dist" SHOTS="$work/checks" PORT=5224
node apps/web/e2e-mobile/build.mjs
./node_modules/.bin/playwright test -c apps/web/e2e-mobile/playwright.config.ts --workers=1
```

Use a new empty `OUT` for each build. Reuse it when only the tests change. The Playwright config starts and stops Vite preview on localhost. Set a different `PORT` if necessary. `SHOTS` selects the test output directory. The checks do not request screenshots.

| Project | Phone viewport in CSS pixels | Input |
| --- | --- | --- |
| `phone-390` | 390 × 844 | Chromium touch taps and a held CDP touch |
| `phone-360` | 360 × 800 | Chromium touch taps and a held CDP touch |
| `webkit-390` | 390 × 844 | Playwright WebKit touch taps and a held Space key |

Append `--project=phone-390` to run just the 390 px Chromium checks. Set `CHROME` only to use a specific local Chromium executable. Playwright WebKit emulates a mobile viewport. Safari on iPhone needs a separate device check.

## What the checks establish

- **S03 to S09** cover adding the multisig derived from the fixture’s create key by address, opening its row, following the overview’s proposals link and tapping proposal 6. The static directory entry has a different address. Adding the derived account keeps the same temporary member and squadron from the first tap through signing.
- **S10 detail** checks the title, simulation label, endpoint comparison and approval control. The recorded market has no verified current price. The test must see the warning and explicitly acknowledge it before opening the sheet. The local sign stack independently replays a current mark matching the reviewed order. Both are synthetic. A person facing an unverified price should independently verify the terms or stop.
- **S11 review** checks proposal number, summary, signing key, projected votes and hold placement. At rest the sheet occupies at most 52% of the screen. Expand the details to review the exact size and limit, then return to compact mode. Across the flow, a touch target under 44 × 44 CSS pixels or horizontal document overflow fails the check.
- **Input** includes a trusted short tap that must leave the wallet closed. Chromium then receives a held touch through the Chrome DevTools Protocol. Lifting at the original coordinates while the wallet reply is suspended must leave the prompt open. WebKit tests the equivalent hold with Space. A separate tap on **Back** must leave the review unapproved even if the wallet returns a valid signature afterward.
- **Transaction checks** decode the unsigned v0 bytes before allowing the isolated signer to respond. They verify packet size, payer, sole required signer, empty signature slot, exact compute limit, zero priority price and one Squads `proposal_approve` instruction for the reviewed multisig, voter and proposal PDA. They then compare the signed message, verify its Ed25519 signature, match the receipt and require two approvals with a running timelock and no execution control.
- **Recovery** starts with a refused wallet request. The test requires a clear **Not sent** result, no signature and an explicit retry with another complete hold. Both requests must identify the same proposal. Separately, inconsistent account bytes must leave the sheet blocked without a hold or wallet call.

Each test uses an isolated context, a temporary key held in Node and a local Wallet Standard test double. Only the preview origin can serve files. Two intercepted genesis checks and an in-memory Squads chain exercise network and account gates independently. No public RPC, wallet application or explorer is opened. A release bundle omits the local signing fixture.

## Device checklist for O-07b

**Pending on both devices.** Use only an authorized rehearsal environment and independent reviewer-approved test accounts. Never use a live treasury. Arrange an eligible vote for each device. The same member cannot approve the same proposal twice. Record the build, phone, OS, wallet and browser versions, and each result or reason for stopping. Keep wallet recovery material, authorization tokens and private RPC URLs out of evidence.

| Device | Check before opening the proposal |
| --- | --- |
| iPhone | Open the approved HTTPS origin inside a wallet’s in-app browser. Check whether its Wallet Standard entry appears and whether a reload reconnects the intended member. |
| Seeker | Open the same origin in Chrome. Check Mobile Wallet Adapter discovery, wallet selection, Seed Vault Wallet authorization and the return to the same tab. |

Repeat these checks on each device.

1. Decline connection permission first. The app must stay disconnected with no wallet action available for that account. Return to **Connect** and choose the intended wallet again. Check the exact member, network, providers and squadron. Verify that connection settings open and close.
2. Open the squadron and proposal through the overview and list. Check thumb targets, keyboard dismissal, rotation, safe areas and scroll reach. Verify the amount, program, proposal number, vault, simulation age and agreement of the two independent endpoints. Stop on mismatched accounts or unfamiliar terms.
3. Open the approval sheet. Use **Expand review** to inspect every action, warning and signer, then **Compact review** to return. Tap briefly and confirm no wallet request. Hold until one prompt appears. Lift in place and cancel the prompt without signing. Verify **Not sent**, the unchanged vote count and useful retry guidance.
4. Switch to another app and resume before retrying. Confirm the same account, proposal, wallet prompt count and review details before continuing. If the review has changed, start over. If the page shows **Check status** or a pending signature, check the proposal and signature first. Never repeat a vote while confirmation is uncertain.
5. For the authorized vote, review again and hold once. Compare the wallet’s decoding with the selected proposal, fee payer and single approval. Verify v0 signing and that the app retains submission control. Return to the original tab. Check one new approval, its explorer receipt and the timelock when the threshold is reached. Confirm the other member’s view updates.
6. Record wallet handoff, background return and any lost or repeated prompt separately. The rehearsal owner records both confirmed approval signatures in `proof/mobile-web.json`. Execution is a separate action. If separately authorized, verify its own fresh checks, execution signature, settlement and cross-device refresh after the timelock.
